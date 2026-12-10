'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the independent network guard before business modules');
let baseline, testBaseline, createDoorJournal;
test.before(async () => {
  guard.assertLoadTimeClean();
  assert.equal(guard.selfTest().ok, true);
  assert.equal((await guard.verifyNamedBindings()).ok, true);
  baseline = guard.snapshot();
  ({ createDoorJournal } = await import(pathToFileURL(path.resolve(__dirname, '../tools/door-command-worker/journal.mjs')).href));
  guard.assertNoViolations(baseline, 'journal module import');
});
test.beforeEach(() => { testBaseline = guard.snapshot(); });
test.afterEach(() => guard.assertNoViolations(testBaseline, 'door journal individual synthetic case'));
test.after(() => guard.assertNoViolations(baseline, 'door journal synthetic files only; no cleanup'));
const job = extra => ({ commandId: 'synthetic-command', deviceId: 'synthetic-device', relayKey: 'synthetic-relay',
  doorNo: 1, expectedModel: 'DS-K1T671BM', bindingRevision: 3, action: 'ordinary-open', expiresAt: 100005000, ...extra });
const context = extra => ({ claimId: 'synthetic-claim', revision: 4, ...extra });
const accepted = extra => ({ outcome: 'COMMAND_ACCEPTED', httpStatus: 200, deviceStatusCode: 1, cleanupStatus: 'OK', ...extra });
function fixture(overrides = {}) {
  const parent = process.env.DOOR_JOURNAL_FIXTURE_ROOT || os.tmpdir();
  const directory = path.join(parent, `smart-pm-door-journal-${randomUUID()}`);
  fs.mkdirSync(directory, { recursive: false });
  // Windows cannot fsync directory handles through Node's native fs API.
  // Positive cases explicitly simulate ONLY directory handles/durability, while
  // all journal files use real filesystem IO. This is not Linux crash proof.
  const directoryHandles = new Map(); let nextHandle = -100;
  const adapter = {
    openSync(name, flags, mode) {
      if (name === directory || name === path.dirname(directory)) {
        const fd = nextHandle--; directoryHandles.set(fd, name); return fd;
      }
      return fs.openSync(name, flags, mode);
    },
    fstatSync(fd, options) { return directoryHandles.has(fd) ? fs.lstatSync(directoryHandles.get(fd), options) : fs.fstatSync(fd, options); },
    fsyncSync(fd) { if (!directoryHandles.has(fd)) fs.fsyncSync(fd); },
    closeSync(fd) { if (directoryHandles.has(fd)) directoryHandles.delete(fd); else fs.closeSync(fd); },
  };
  const injected = Object.assign(Object.create(fs), adapter);
  for (const [key, implementation] of Object.entries(overrides)) {
    const directoryAware = injected[key].bind(injected);
    injected[key] = (...args) => key !== 'openSync' && directoryHandles.has(args[0])
      ? directoryAware(...args) : implementation(...args);
  }
  const journal = createDoorJournal({ directory, fs: injected });
  return { directory, journal, injected, file: kind => path.join(directory, `synthetic-command.${kind}.json`) };
}
function noSendAfterClaim(f, value = job(), claimContext = context()) {
  let sends = 0;
  try { if (f.journal.claim(value, claimContext).status === 'CLAIMED') sends++; } catch {}
  assert.equal(sends, 0);
}

test('new exclusive claim durably records SEND_STARTED before its sole send permission', () => {
  const events = [];
  const f = fixture({ writeFileSync(fd, bytes) { events.push('write'); fs.writeFileSync(fd, bytes); },
    fsyncSync(fd) { events.push('fsync'); fs.fsyncSync(fd); }, closeSync(fd) { events.push('close'); fs.closeSync(fd); } });
  const claimed = f.journal.claim(job(), context());
  assert.equal(claimed.status, 'CLAIMED'); assert.deepEqual(events, ['write', 'fsync', 'close']);
  assert.equal(JSON.parse(fs.readFileSync(f.file('claim'), 'utf8')).state, 'SEND_STARTED');
  assert.equal(f.journal.claim(job(), context()).status, 'UNKNOWN');
  assert.equal(f.journal.read(job()).result.outcome, 'UNKNOWN_NO_RETRY');
});

test('separate journal instances cannot send the same command twice', () => {
  const f = fixture(); const second = createDoorJournal({ directory: f.directory });
  assert.equal(f.journal.claim(job(), context()).status, 'CLAIMED');
  noSendAfterClaim({ journal: second });
  assert.equal(second.pending()[0].result.outcome, 'UNKNOWN_NO_RETRY');
});

test('restart retains an unfinished claim as unknown instead of expiring or deleting it', () => {
  const f = fixture(); f.journal.claim(job(), context());
  const reopened = createDoorJournal({ directory: f.directory });
  const queued = reopened.pending(); assert.equal(queued.length, 1);
  assert.equal(queued[0].status, 'UNKNOWN'); assert.deepEqual(queued[0].context, context());
  noSendAfterClaim({ journal: reopened }); assert.equal(fs.existsSync(f.file('claim')), true);
});

test('result is persisted for restart reporting and is not permission to repeat the send', () => {
  const f = fixture(); f.journal.claim(job(), context());
  const result = f.journal.complete(job(), accepted());
  assert.equal(result.status, 'RESULT'); assert.equal(result.result.physicalStateVerified, false); assert.equal(result.result.retryAllowed, false);
  const reopened = createDoorJournal({ directory: f.directory });
  assert.deepEqual(reopened.pending()[0].result, result.result); noSendAfterClaim({ journal: reopened });
  assert.deepEqual(reopened.complete(job(), accepted()).result, result.result);
});

test('reported marker retains all original bytes and makes later reporting idempotent', () => {
  const f = fixture(); f.journal.claim(job(), context()); f.journal.complete(job(), accepted());
  const before = fs.readFileSync(f.file('claim')); const beforeResult = fs.readFileSync(f.file('result'));
  f.journal.markReported(job()); f.journal.markReported(job());
  assert.equal(f.journal.pending().length, 0); assert.deepEqual(fs.readFileSync(f.file('claim')), before);
  assert.deepEqual(fs.readFileSync(f.file('result')), beforeResult); noSendAfterClaim(f);
});

test('an unfinished unknown can be marked reported without pretending it was accepted', () => {
  const f = fixture(); f.journal.claim(job(), context());
  const marker = f.journal.markReported(job()); assert.equal(marker.result.outcome, 'UNKNOWN_NO_RETRY');
  assert.equal(f.journal.pending().length, 0); noSendAfterClaim(f);
  assert.throws(() => f.journal.complete(job(), accepted()), /JOURNAL_ALREADY_REPORTED/);
});

test('all eight command fields are exact-bound when reading a durable result', () => {
  const changes = { commandId: 'other-command', deviceId: 'other-device', relayKey: 'other-relay', doorNo: 2,
    expectedModel: 'OTHER', bindingRevision: 4, action: 'always-open', expiresAt: 100005001 };
  for (const [key, value] of Object.entries(changes)) {
    const f = fixture(); f.journal.claim(job(), context()); f.journal.complete(job(), accepted());
    if (key === 'commandId') {
      assert.equal(f.journal.read(job({ [key]: value })).status, 'NOT_FOUND');
      const raw = JSON.parse(fs.readFileSync(f.file('claim'), 'utf8')); raw.job.commandId = value;
      fs.writeFileSync(f.file('claim'), JSON.stringify(raw));
      assert.throws(() => f.journal.read(job()), /JOURNAL_BINDING_MISMATCH/);
    } else assert.throws(() => f.journal.read(job({ [key]: value })), /JOURNAL_(BINDING_MISMATCH|INVALID_COMMAND)/);
  }
});

test('claim context cannot change across replay or result records', () => {
  for (const changed of [context({ claimId: 'different-claim' }), context({ revision: 5 })]) {
    const f = fixture(); f.journal.claim(job(), context());
    assert.throws(() => f.journal.claim(job(), changed), /JOURNAL_CONTEXT_MISMATCH/); noSendAfterClaim(f, job(), changed);
  }
  const f = fixture(); f.journal.claim(job(), context()); f.journal.complete(job(), accepted());
  const raw = JSON.parse(fs.readFileSync(f.file('result'), 'utf8')); raw.context.revision++;
  fs.writeFileSync(f.file('result'), JSON.stringify(raw));
  assert.throws(() => f.journal.read(job()), /JOURNAL_BINDING_MISMATCH/);
});

test('invalid jobs, additional fields, accessors and unsafe identifiers create no claim', () => {
  const getterJob = job(); Object.defineProperty(getterJob, 'deviceId', { enumerable: true, get() { throw Error('SYNTHETIC_PRIVATE'); } });
  for (const input of [job({ commandId: '../escape' }), job({ commandId: 'CON/escape' }), job({ doorNo: '1' }),
    job({ bindingRevision: 'invalid revision' }), job({ expiresAt: Infinity }), job({ action: 'always-open' }), job({ password: 'SYNTHETIC_PRIVATE' }), getterJob]) {
    const f = fixture(); assert.throws(() => f.journal.claim(input, context()), /JOURNAL_INVALID/);
    assert.equal(fs.readdirSync(f.directory).length, 0);
  }
});

test('invalid context is not persisted and cannot create send permission', () => {
  for (const value of [undefined, context({ claimId: '../bad' }), context({ revision: '4' }), context({ token: 'SYNTHETIC_PRIVATE' })]) {
    const f = fixture(); assert.throws(() => f.journal.claim(job(), value), /JOURNAL_INVALID/); assert.equal(fs.readdirSync(f.directory).length, 0);
  }
});

test('fsync failure before dispatch leaves a permanent no-retry claim and gives zero send permission', () => {
  const f = fixture({ fsyncSync() { throw Error('SYNTHETIC_PRIVATE_FSYNC'); } }); noSendAfterClaim(f);
  assert.equal(fs.existsSync(f.file('claim')), true);
  const reopened = createDoorJournal({ directory: f.directory, fs: f.injected }); noSendAfterClaim({ journal: reopened });
  assert.equal(reopened.read(job()).status, 'UNKNOWN');
});

test('partial write failure remains on disk and never permits replay after restart', () => {
  const f = fixture({ writeFileSync(fd) { fs.writeSync(fd, '{'); throw Error('SYNTHETIC_PRIVATE_WRITE'); } }); noSendAfterClaim(f);
  assert.equal(fs.readFileSync(f.file('claim'), 'utf8'), '{');
  assert.throws(() => createDoorJournal({ directory: f.directory }), /JOURNAL_UNREADABLE_RECORD/); noSendAfterClaim(f);
});

test('close failure before claim return still prevents a second send', () => {
  let first = true;
  const f = fixture({ closeSync(fd) { fs.closeSync(fd); if (first) { first = false; throw Error('SYNTHETIC_PRIVATE_CLOSE'); } } });
  noSendAfterClaim(f); const reopened = createDoorJournal({ directory: f.directory }); noSendAfterClaim({ journal: reopened });
});

test('directory fsync failure after durable file write gives no send permission', () => {
  const f = fixture();
  const original = f.injected.fsyncSync;
  f.injected.fsyncSync = fd => { if (fd < 0) throw Error('SYNTHETIC_DIRECTORY_SYNC'); original(fd); };
  noSendAfterClaim(f); assert.equal(fs.existsSync(f.file('claim')), true);
  const reopened = createDoorJournal({ directory: f.directory, fs: f.injected }); noSendAfterClaim({ journal: reopened });
});

test('native directory durability is required; unsupported hosts fail closed with zero sends', () => {
  const parent = process.env.DOOR_JOURNAL_FIXTURE_ROOT || os.tmpdir();
  const directory = path.join(parent, `smart-pm-door-journal-native-${randomUUID()}`);
  let journal, unsupported = false, sends = 0;
  try {
    journal = createDoorJournal({ directory });
    if (journal.claim(job(), context()).status === 'CLAIMED') sends++;
  } catch (error) {
    assert.match(error.message, /JOURNAL_(DIRECTORY_SYNC_FAILED|WRITE_FAILED)/); unsupported = true;
  }
  if (unsupported) assert.equal(sends, 0);
  else {
    assert.equal(process.platform === 'linux' || process.platform === 'darwin', true);
    assert.equal(sends, 1);
    assert.equal(journal.claim(job(), context()).status, 'UNKNOWN');
  }
});

test('result durability failure preserves no-retry state and never exposes sensitive failure reasons', () => {
  const f = fixture(); f.journal.claim(job(), context());
  f.injected.fsyncSync = () => { throw Error('SYNTHETIC_PRIVATE_RESULT'); };
  assert.throws(() => f.journal.complete(job(), accepted()), error => error.message === 'JOURNAL_WRITE_FAILED');
  noSendAfterClaim(f); assert.equal(fs.existsSync(f.file('claim')), true);
});

test('unknown, corrupt, empty, oversized and invalid UTF-8 journal records block all later claims', () => {
  for (const bytes of [Buffer.from('not-json'), Buffer.alloc(0), Buffer.alloc(8193, 65), Buffer.from([0xe4, 0xb8])]) {
    const f = fixture(); f.journal.claim(job(), context()); fs.writeFileSync(f.file('claim'), bytes);
    assert.throws(() => f.journal.pending(), /JOURNAL_UNREADABLE_RECORD/); noSendAfterClaim(f, job({ commandId: 'another' }));
  }
  const f = fixture(); fs.writeFileSync(path.join(f.directory, 'unknown.txt'), 'synthetic');
  assert.throws(() => f.journal.pending(), /JOURNAL_UNKNOWN_ENTRY/); noSendAfterClaim(f);
});

test('orphaned results and reported markers cannot be used as valid journal history', () => {
  for (const kind of ['result', 'reported']) {
    const f = fixture(); fs.writeFileSync(f.file(kind), '{}');
    assert.throws(() => f.journal.read(job()), /JOURNAL_ORPHAN_RECORD/);
    assert.throws(() => f.journal.pending(), /JOURNAL_ORPHAN_RECORD/); noSendAfterClaim(f);
  }
});

test('wrong states, versions and extra persisted fields are rejected rather than treated as success', () => {
  for (const mutation of [raw => { raw.version = 2; }, raw => { raw.state = 'CLAIMED'; }, raw => { raw.extra = 'SYNTHETIC_PRIVATE'; }]) {
    const f = fixture(); f.journal.claim(job(), context()); const raw = JSON.parse(fs.readFileSync(f.file('claim'), 'utf8'));
    mutation(raw); fs.writeFileSync(f.file('claim'), JSON.stringify(raw));
    assert.throws(() => f.journal.read(job()), /JOURNAL_(INVALID_RECORD|BINDING_MISMATCH)/); noSendAfterClaim(f);
  }
});

test('all cloud-safe outcome enums retain false physical verification and false retry permission', () => {
  for (const outcome of ['COMMAND_ACCEPTED', 'DEVICE_REJECTED', 'UNKNOWN_NO_RETRY', 'REPLAY_REJECTED', 'INVALID_COMMAND']) {
    const f = fixture(); f.journal.claim(job(), context());
    const result = f.journal.complete(job(), { outcome }).result;
    assert.deepEqual(result, { outcome, physicalStateVerified: false, retryAllowed: false });
  }
});

test('unknown outcome, raw error, credentials or forged physical success never enter a result file', () => {
  for (const input of [accepted({ outcome: 'OPENED' }), accepted({ raw: 'SYNTHETIC_PRIVATE' }), accepted({ password: 'SYNTHETIC_PRIVATE' }),
    accepted({ physicalStateVerified: true }), accepted({ retryAllowed: true }), accepted({ httpStatus: '200' }), accepted({ deviceStatusCode: -1 })]) {
    const f = fixture(); f.journal.claim(job(), context());
    assert.throws(() => f.journal.complete(job(), input), /JOURNAL_INVALID/); assert.equal(fs.existsSync(f.file('result')), false);
  }
});

test('a conflicting completed result is not overwritten by later reporting or retry', () => {
  const f = fixture(); f.journal.claim(job(), context()); f.journal.complete(job(), accepted());
  const before = fs.readFileSync(f.file('result'));
  assert.throws(() => f.journal.complete(job(), { outcome: 'DEVICE_REJECTED' }), /JOURNAL_RESULT_CONFLICT/);
  assert.deepEqual(fs.readFileSync(f.file('result')), before); noSendAfterClaim(f);
});

test('complete and markReported require an existing claim and do not invent a command', () => {
  const f = fixture(); assert.throws(() => f.journal.complete(job(), accepted()), /JOURNAL_CLAIM_REQUIRED/);
  assert.throws(() => f.journal.markReported(job()), /JOURNAL_CLAIM_REQUIRED/); assert.equal(fs.readdirSync(f.directory).length, 0);
});

test('pending includes only outstanding commands with their own bound contexts', () => {
  const f = fixture(); const second = job({ commandId: 'synthetic-command-2', deviceId: 'other-device' });
  f.journal.claim(job(), context()); f.journal.claim(second, context({ claimId: 'synthetic-claim-2' }));
  f.journal.complete(job(), accepted());
  assert.equal(f.journal.pending().length, 2); f.journal.markReported(job());
  const remaining = f.journal.pending(); assert.equal(remaining.length, 1);
  assert.deepEqual(remaining[0].job, second); assert.equal(remaining[0].context.claimId, 'synthetic-claim-2');
  assert.equal(remaining[0].result.outcome, 'UNKNOWN_NO_RETRY');
});

test('existing result and marker schemas cannot omit binding fields', () => {
  for (const kind of ['result', 'reported']) {
    const f = fixture(); f.journal.claim(job(), context()); f.journal.complete(job(), accepted()); f.journal.markReported(job());
    const raw = JSON.parse(fs.readFileSync(f.file(kind), 'utf8')); delete raw.job.relayKey;
    fs.writeFileSync(f.file(kind), JSON.stringify(raw)); assert.throws(() => f.journal.read(job()), /JOURNAL_INVALID_RECORD/); noSendAfterClaim(f);
  }
});

test('a symlink-shaped claim is rejected before its file can be opened', () => {
  const f = fixture(); f.journal.claim(job(), context()); const lstat = f.injected.lstatSync.bind(f.injected);
  f.injected.lstatSync = (name, options) => {
    const stat = lstat(name, options);
    if (name !== f.file('claim')) return stat;
    const symlink = Object.create(stat); symlink.isSymbolicLink = () => true; return symlink;
  };
  let fileOpens = 0; const open = f.injected.openSync.bind(f.injected);
  f.injected.openSync = (...args) => { if (args[0] === f.file('claim')) fileOpens++; return open(...args); };
  assert.throws(() => f.journal.read(job()), /JOURNAL_UNREADABLE_RECORD/); assert.equal(fileOpens, 0); noSendAfterClaim(f);
});

test('a replaced directory identity blocks claims without modifying old files', () => {
  const f = fixture(); const lstat = f.injected.lstatSync.bind(f.injected);
  f.injected.lstatSync = (name, options) => {
    const stat = lstat(name, options); if (name !== f.directory) return stat;
    assert.equal(typeof stat.ino, 'bigint');
    const changed = Object.create(stat); Object.defineProperty(changed, 'ino', { value: stat.ino + 1n }); return changed;
  };
  assert.throws(() => f.journal.claim(job(), context()), /JOURNAL_DIRECTORY_CHANGED/);
  assert.equal(fs.readdirSync(f.directory).length, 0);
});

test('directory identifiers differing by one above the safe integer range are rejected exactly', () => {
  const original = 2n ** 53n;
  assert.equal(Number(original), Number(original + 1n), 'the regression must cover IDs rounded to the same Number');
  for (const key of ['dev', 'ino']) {
    let current = original;
    const f = fixture({ lstatSync(name, options) {
      assert.equal(options.bigint, true);
      const stat = fs.lstatSync(name, options);
      if (!stat.isDirectory()) return stat;
      const changed = Object.create(stat); Object.defineProperty(changed, key, { value: current }); return changed;
    } });
    current = original + 1n;
    assert.throws(() => f.journal.claim(job(), context()), /JOURNAL_DIRECTORY_CHANGED/);
    assert.equal(fs.readdirSync(f.directory).length, 0);
  }
});

test('an opened file with a large identifier differing by one is rejected without changing history', () => {
  const f = fixture(); f.journal.claim(job(), context());
  const before = fs.readFileSync(f.file('claim'));
  const lstat = f.injected.lstatSync.bind(f.injected), fstat = f.injected.fstatSync.bind(f.injected);
  const original = 2n ** 53n;
  assert.equal(Number(original), Number(original + 1n));
  f.injected.lstatSync = (name, options) => {
    const stat = lstat(name, options); if (name !== f.file('claim')) return stat;
    const changed = Object.create(stat); Object.defineProperty(changed, 'ino', { value: original }); return changed;
  };
  f.injected.fstatSync = (fd, options) => {
    const stat = fstat(fd, options); if (!stat.isFile()) return stat;
    const changed = Object.create(stat); Object.defineProperty(changed, 'ino', { value: original + 1n }); return changed;
  };
  assert.throws(() => f.journal.read(job()), /JOURNAL_UNREADABLE_RECORD/);
  assert.deepEqual(fs.readFileSync(f.file('claim')), before); noSendAfterClaim(f);
});

test('string binding revisions retain their exact type and never match numeric revisions', () => {
  const f = fixture(); const stringJob = job({ bindingRevision: '3' });
  assert.equal(f.journal.claim(stringJob, context()).status, 'CLAIMED');
  assert.equal(f.journal.read(stringJob).job.bindingRevision, '3');
  assert.throws(() => f.journal.read(job({ bindingRevision: 3 })), /JOURNAL_BINDING_MISMATCH/);
  assert.equal(f.journal.complete(stringJob, accepted()).job.bindingRevision, '3');
  const reopened = createDoorJournal({ directory: f.directory });
  assert.equal(reopened.pending()[0].job.bindingRevision, '3'); noSendAfterClaim({ journal: reopened }, stringJob);
});
