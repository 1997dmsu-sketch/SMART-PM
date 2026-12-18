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

let baseline, caseBaseline, supervisor, runtime;
test.before(async () => {
  guard.assertLoadTimeClean();
  assert.equal(guard.selfTest().ok, true);
  assert.equal((await guard.verifyNamedBindings()).ok, true);
  baseline = guard.snapshot();
  supervisor = await import(pathToFileURL(path.resolve(__dirname, '../tools/door-command-worker/primary-supervisor.mjs')).href);
  runtime = await import(pathToFileURL(path.resolve(__dirname, '../tools/door-command-worker/worker-runtime.mjs')).href);
  guard.assertNoViolations(baseline, 'primary-supervisor + worker-runtime module import');
});
test.beforeEach(() => { caseBaseline = guard.snapshot(); });
test.afterEach(() => guard.assertNoViolations(caseBaseline, 'primary-supervisor individual synthetic case'));
test.after(() => guard.assertNoViolations(baseline, 'primary-supervisor synthetic offline only; no cleanup'));

const AUTH = 'EXECUTE_ONE_ISSUED_COMMAND';
const binding = () => ({ deviceId: 'synthetic-gate', relayKey: 'synthetic-relay', doorNo: 1,
  expectedModel: 'SYNTHETIC-HK-MODEL', bindingRevision: 'synthetic-r1' });
const lockArgs = (overrides = {}) => ({ lockPath: path.join(os.tmpdir(), `smart-pm-door-supervisor-${randomUUID()}.lock`),
  pid: process.pid, instanceId: `synthetic-instance-${randomUUID().slice(0, 8)}`, now: () => 1000000, ...overrides });

// A minimal in-memory filesystem for the injected-fs branches (symlink, unreadable
// payload, metadata, EEXIST). Real fs is used separately for the positive path.
function fakeLockFs({ files = new Map(), symlinks = new Set(), on = {} } = {}) {
  let nextFd = 100; const open = new Map();
  const O = { O_WRONLY: 1, O_CREAT: 2, O_EXCL: 4, O_RDONLY: 8, O_NOFOLLOW: 16, O_DIRECTORY: 32 };
  const meta = name => {
    if (symlinks.has(name)) return { dev: 2n, ino: 2n, nlink: 1n, size: 0n, isFile: () => false, isSymbolicLink: () => true, isDirectory: () => false };
    const buf = files.get(name);
    if (buf === undefined) { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; }
    return { dev: 1n, ino: 1n, nlink: 1n, size: BigInt(buf.length), isFile: () => true, isSymbolicLink: () => false, isDirectory: () => false };
  };
  return {
    constants: O,
    lstatSync: (name, opts) => (on.lstatSync ? on.lstatSync(name, opts) : meta(name)),
    fstatSync: (fd, opts) => (on.fstatSync ? on.fstatSync(fd, opts) : meta(open.get(fd))),
    openSync: (name, flags, mode) => {
      if (on.openSync) return on.openSync(name, flags, mode);
      if (flags & O.O_EXCL) {
        if (files.has(name) || symlinks.has(name)) { const error = new Error('EEXIST'); error.code = 'EEXIST'; throw error; }
      }
      files.set(name, Buffer.alloc(0));
      const fd = nextFd++; open.set(fd, name); return fd;
    },
    writeFileSync: (fd, bytes) => { files.set(open.get(fd), Buffer.from(bytes)); },
    fsyncSync: () => {},
    closeSync: (fd) => { open.delete(fd); },
    readFileSync: (name) => { const buf = files.get(name); if (!buf) { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; } return buf; },
    unlinkSync: (name) => { files.delete(name); },
  };
}

function memoryJournal(seed = []) {
  const entries = new Map(seed.map(entry => [entry.job.commandId, structuredClone(entry)]));
  const events = [];
  return { entries, events,
    pending() { events.push('pending'); return [...entries.values()].filter(entry => !entry.reported).map(entry => structuredClone(entry)); },
    claim() { events.push('journal.claim'); throw new Error('SYNTHETIC_JOURNAL_CLAIM_FORBIDDEN'); },
    complete(command, result) { events.push('complete'); const entry = entries.get(command.commandId); entry.status = 'RESULT'; entry.result = structuredClone(result); },
    markReported(command) { events.push('markReported'); entries.get(command.commandId).reported = true; },
  };
}
const job = extra => ({ commandId: 'synthetic-command', ...binding(), action: 'ordinary-open', expiresAt: 1030000, ...extra });
const pendingUnknown = (commandId = 'synthetic-command') => ({ job: job({ commandId }), context: { claimId: `synthetic-claim-${commandId}`, revision: 2 }, status: 'UNKNOWN' });
const pendingResult = (result = {}, commandId = 'synthetic-command') => ({ job: job({ commandId }), context: { claimId: `synthetic-claim-${commandId}`, revision: 2 }, status: 'RESULT', result });
const accepted = () => ({ outcome: 'COMMAND_ACCEPTED', httpStatus: 200, deviceStatusCode: 1, subStatusCode: 'ok', physicalStateVerified: false, retryAllowed: false });

function memoryCloud(state) {
  return { state,
    async report(payload) { state.calls.push(['report', payload]); return { commandId: payload.commandId, status: payload.outcome, revision: payload.revision + 1, physicalStateVerified: false, retryAllowed: false }; },
    async claim() { state.calls.push(['claim']); throw new Error('SYNTHETIC_CLOUD_CLAIM_FORBIDDEN'); },
    async begin() { state.calls.push(['begin']); throw new Error('SYNTHETIC_CLOUD_BEGIN_FORBIDDEN'); },
  };
}
function correctRecoveryRunOnce() {
  return async ({ cloud, journal }) => {
    const entry = journal.pending()[0];
    const result = entry.status === 'RESULT' ? entry.result : { outcome: 'UNKNOWN_NO_RETRY', physicalStateVerified: false, retryAllowed: false };
    const payload = { commandId: entry.job.commandId, claimId: entry.context.claimId, revision: entry.context.revision, outcome: result.outcome };
    if (result.httpStatus !== undefined) payload.httpStatus = result.httpStatus;
    if (result.deviceStatusCode !== undefined) payload.deviceStatusCode = result.deviceStatusCode;
    if (result.subStatusCode !== undefined) payload.subStatusCode = result.subStatusCode;
    let reportStatus;
    try { await cloud.report(payload); await journal.markReported(entry.job); reportStatus = 'ACKNOWLEDGED'; }
    catch { reportStatus = 'PENDING'; }
    return { recovery: true, exitCode: 0, outcome: result.outcome, code: reportStatus === 'ACKNOWLEDGED' ? 'REPORTED' : 'REPORT_UNCONFIRMED',
      commandId: entry.job.commandId, journalStatus: 'OK', reportStatus, physicalStateVerified: false, retryAllowed: false };
  };
}

// --- multi-instance protection (item 4) -------------------------------------
test('an exclusive lock is acquired, identity-checked and released on the real filesystem', () => {
  const args = lockArgs();
  const acquired = supervisor.openSupervisorLock(args);
  assert.equal(acquired.outcome, 'LOCK_ACQUIRED');
  assert.equal(fs.existsSync(args.lockPath), true);
  const bytes = JSON.parse(fs.readFileSync(args.lockPath, 'utf8'));
  assert.equal(bytes.version, 1); assert.equal(bytes.instanceId, args.instanceId); assert.equal(bytes.pid, process.pid);
  assert.equal(supervisor.releaseSupervisorLock(acquired.handle).outcome, 'LOCK_RELEASED');
  assert.equal(fs.existsSync(args.lockPath), false);
});

test('a second instance is blocked and the held lock is never removed or repaired', () => {
  const args = lockArgs();
  const first = supervisor.openSupervisorLock(args);
  assert.equal(first.outcome, 'LOCK_ACQUIRED');
  const second = supervisor.openSupervisorLock(args);
  assert.equal(second.outcome, 'MULTI_INSTANCE_ACTIVE');
  assert.equal(second.owner.instanceId, args.instanceId);
  assert.equal(fs.existsSync(args.lockPath), true, 'a held lock file must remain untouched');
  // The original holder can still release; the second never gained authority.
  assert.equal(supervisor.releaseSupervisorLock(first.handle).outcome, 'LOCK_RELEASED');
  assert.equal(fs.existsSync(args.lockPath), false);
});

test('a stale lock is reported as stale but still fails closed without auto-removal', () => {
  const args = lockArgs({ pidAlive: () => false });
  const first = supervisor.openSupervisorLock(args);
  assert.equal(first.outcome, 'LOCK_ACQUIRED');
  const second = supervisor.openSupervisorLock(args);
  assert.equal(second.outcome, 'MULTI_INSTANCE_STALE_LOCK');
  assert.equal(second.owner.pid, process.pid);
  assert.equal(fs.existsSync(args.lockPath), true, 'a stale lock is not silently broken');
  supervisor.releaseSupervisorLock(first.handle);
});

test('release refuses to unlink a replaced or size-changed lock file', () => {
  const args = lockArgs();
  const acquired = supervisor.openSupervisorLock(args);
  assert.equal(acquired.outcome, 'LOCK_ACQUIRED');
  fs.writeFileSync(args.lockPath, '{"version":1,"instanceId":"other","pid":1,"createdAt":0,"startedAt":0}\n');
  assert.throws(() => supervisor.releaseSupervisorLock(acquired.handle), { code: 'SUPERVISOR_LOCK_CHANGED' });
  assert.equal(fs.existsSync(args.lockPath), true, 'a replaced lock is not unlinked by this handle');
  fs.rmSync(args.lockPath, { force: true });
});

test('invalid lock inputs fail closed with a configuration code', () => {
  assert.throws(() => supervisor.openSupervisorLock({ lockPath: 'relative.lock', pid: 1, instanceId: 'x', now: () => 0 }), { code: 'SUPERVISOR_CONFIGURATION' });
  assert.throws(() => supervisor.openSupervisorLock({ lockPath: path.join(os.tmpdir(), 'x.lock'), pid: 0, instanceId: 'x', now: () => 0 }), { code: 'SUPERVISOR_CONFIGURATION' });
  assert.throws(() => supervisor.openSupervisorLock({ lockPath: path.join(os.tmpdir(), 'x.lock'), pid: 1, instanceId: 'not valid!', now: () => 0 }), { code: 'SUPERVISOR_CONFIGURATION' });
});

test('a symlink at the lock path is rejected before it can be opened', () => {
  const lockPath = '/absolute/synthetic.lock';
  const fake = fakeLockFs({ symlinks: new Set([lockPath]) });
  assert.throws(() => supervisor.openSupervisorLock({ lockPath, fs: fake, path: { isAbsolute: () => true, resolve: p => p }, pid: 1, instanceId: 'synthetic-instance', now: () => 0 }), { code: 'SUPERVISOR_LOCK_UNAVAILABLE' });
});

// --- device-free self-check and reconciliation (items 7, 5, 2) ---------------
test('an empty journal self-check reports IDLE with no dispatch authority', () => {
  const journal = memoryJournal();
  const result = supervisor.assessRuntimeStatus({ journal, now: () => 1000000 });
  assert.equal(result.status, 'IDLE');
  assert.equal(result.pending, 0);
  assert.equal(result.dispatchAuthorized, false); assert.equal(result.retryAllowed, false); assert.equal(result.physicalStateVerified, false);
});

test('pending RESULT and UNKNOWN entries report RECOVERY_NEEDED with exact counts', () => {
  const journal = memoryJournal([pendingResult(accepted(), 'synthetic-result'), pendingUnknown('synthetic-unknown')]);
  const result = supervisor.assessRuntimeStatus({ journal, now: () => 1000000 });
  assert.equal(result.status, 'RECOVERY_NEEDED');
  assert.deepEqual(result.counts, { pending: 2, result: 1, unknown: 1 });
  assert.equal(result.dispatchAuthorized, false);
});

test('an unreadable or non-array journal fails closed with a distinct code, never a guess', () => {
  assert.equal(supervisor.assessRuntimeStatus({ journal: { pending() { throw new Error('SYNTHETIC_DISK'); } }, now: () => 1 }).code, 'SUPERVISOR_JOURNAL_UNREADABLE');
  assert.equal(supervisor.assessRuntimeStatus({ journal: { pending() { return 'not-an-array'; } }, now: () => 1 }).code, 'SUPERVISOR_JOURNAL_UNREADABLE');
  assert.equal(supervisor.assessRuntimeStatus({ journal: { pending() { return [{ status: 'EXECUTING', job: job(), context: { claimId: 'c', revision: 1 } }]; } }, now: () => 1 }).code, 'SUPERVISOR_JOURNAL_INVALID');
});

test('consumption reconciliation marks every pending entry consumed-once and never replayable', () => {
  const result = supervisor.reconcileConsumption([pendingResult(accepted(), 'c-result'), pendingUnknown('c-unknown')]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows.map(row => ({ consumed: row.consumed, replayable: row.replayable, resultKnown: row.resultKnown })),
    [{ consumed: true, replayable: false, resultKnown: true }, { consumed: true, replayable: false, resultKnown: false }]);
  const reported = pendingResult(accepted()); reported.reported = true;
  const bad = supervisor.reconcileConsumption([reported]);
  assert.equal(bad.ok, false); assert.ok(bad.violations.some(v => v.startsWith('REPORTED_STILL_PENDING')));
});

// --- report-only recovery (items 3, 6, 8) ------------------------------------
test('recovery requires an acquired lock', async () => {
  await assert.rejects(supervisor.recoverRuntime({ lock: { outcome: 'MULTI_INSTANCE_ACTIVE' }, journal: memoryJournal(),
    cloud: memoryCloud({ calls: [] }), runOnce: async () => {}, authorization: AUTH, now: () => 1 }), { code: 'SUPERVISOR_LOCK_REQUIRED' });
});

test('recovery with no pending work is IDLE and never invokes the worker', async () => {
  const args = lockArgs(); const acquired = supervisor.openSupervisorLock(args);
  let called = 0;
  const result = await supervisor.recoverRuntime({ lock: acquired, binding: binding(), journal: memoryJournal(),
    cloud: memoryCloud({ calls: [] }), runOnce: async () => { called++; }, authorization: AUTH, now: () => 1000000 });
  assert.equal(result.status, 'IDLE'); assert.equal(result.dispatchAttempts, 0); assert.equal(called, 0);
  supervisor.releaseSupervisorLock(acquired.handle);
});

test('an UNKNOWN pending entry is reported as UNKNOWN_NO_RETRY with zero dispatch', async () => {
  const args = lockArgs(); const acquired = supervisor.openSupervisorLock(args);
  const journal = memoryJournal([pendingUnknown()]); const cloud = memoryCloud({ calls: [] });
  const result = await supervisor.recoverRuntime({ lock: acquired, binding: binding(), journal, cloud,
    runOnce: correctRecoveryRunOnce(), authorization: AUTH, now: () => 1000000 });
  assert.equal(result.recovery, true); assert.equal(result.outcome, 'UNKNOWN_NO_RETRY');
  assert.equal(result.status, 'REPORTED'); assert.equal(result.dispatchAttempts, 0);
  assert.deepEqual(cloud.state.calls.map(call => call[0]), ['report']);
  assert.equal(journal.entries.get('synthetic-command').reported, true);
  supervisor.releaseSupervisorLock(acquired.handle);
});

test('a stored accepted result is reported without another device send', async () => {
  const args = lockArgs(); const acquired = supervisor.openSupervisorLock(args);
  const journal = memoryJournal([pendingResult(accepted())]); const cloud = memoryCloud({ calls: [] });
  const result = await supervisor.recoverRuntime({ lock: acquired, binding: binding(), journal, cloud,
    runOnce: correctRecoveryRunOnce(), authorization: AUTH, now: () => 1000000 });
  assert.equal(result.status, 'REPORTED_ACCEPTED'); assert.equal(result.outcome, 'COMMAND_ACCEPTED');
  assert.equal(result.dispatchAttempts, 0);
  assert.deepEqual(cloud.state.calls.map(call => call[0]), ['report']);
  assert.equal(cloud.state.calls[0][1].subStatusCode, 'ok');
  supervisor.releaseSupervisorLock(acquired.handle);
});

test('a failed report stays REPORT_PENDING and is never turned into another send', async () => {
  const args = lockArgs(); const acquired = supervisor.openSupervisorLock(args);
  const journal = memoryJournal([pendingResult(accepted())]); const cloud = memoryCloud({ calls: [] });
  cloud.report = async payload => { cloud.state.calls.push(['report', payload]); throw new Error('SYNTHETIC_REPORT_UNAVAILABLE'); };
  const result = await supervisor.recoverRuntime({ lock: acquired, binding: binding(), journal, cloud,
    runOnce: correctRecoveryRunOnce(), authorization: AUTH, now: () => 1000000 });
  assert.equal(result.status, 'REPORT_PENDING'); assert.equal(result.reportStatus, 'PENDING');
  assert.equal(result.dispatchAttempts, 0); assert.equal(result.outcome, 'COMMAND_ACCEPTED');
  assert.equal(journal.entries.get('synthetic-command').reported, undefined, 'an unconfirmed report is not marked delivered');
  assert.deepEqual(cloud.state.calls.map(call => call[0]), ['report']);
  supervisor.releaseSupervisorLock(acquired.handle);
});

test('a buggy worker that tries to claim or begin during recovery is blocked by the guard', async () => {
  const args = lockArgs(); const acquired = supervisor.openSupervisorLock(args);
  const journal = memoryJournal([pendingUnknown()]); const cloud = memoryCloud({ calls: [] });
  const buggy = async ({ cloud }) => { try { await cloud.claim(); } catch {} return { recovery: true, outcome: 'UNKNOWN_NO_RETRY', reportStatus: 'PENDING' }; };
  const result = await supervisor.recoverRuntime({ lock: acquired, binding: binding(), journal, cloud,
    runOnce: buggy, authorization: AUTH, now: () => 1000000 });
  assert.equal(result.status, 'BLOCKED'); assert.equal(result.code, 'SUPERVISOR_RECOVERY_DISPATCH_ATTEMPTED');
  assert.ok(result.dispatchAttempts >= 1);
  assert.deepEqual(cloud.state.calls, [], 'the guarded cloud.claim is never the real relay claim');
  supervisor.releaseSupervisorLock(acquired.handle);
});

test('a worker returning a non-recovery result is blocked and cannot dispatch', async () => {
  const args = lockArgs(); const acquired = supervisor.openSupervisorLock(args);
  const journal = memoryJournal([pendingUnknown()]); const cloud = memoryCloud({ calls: [] });
  const result = await supervisor.recoverRuntime({ lock: acquired, binding: binding(), journal, cloud,
    runOnce: async () => ({ recovery: false, outcome: 'IDLE' }), authorization: AUTH, now: () => 1000000 });
  assert.equal(result.status, 'BLOCKED'); assert.equal(result.code, 'SUPERVISOR_RECOVERY_DISPATCH_ATTEMPTED');
  supervisor.releaseSupervisorLock(acquired.handle);
});

// --- supervised one-pass orchestrator ----------------------------------------
test('runSupervisedRecoveryOnce acquires, recovers and releases its own lock', async () => {
  const args = lockArgs();
  const journal = memoryJournal([pendingResult(accepted())]); const cloud = memoryCloud({ calls: [] });
  const result = await supervisor.runSupervisedRecoveryOnce({ ...args, binding: binding(), journal, cloud,
    runOnce: correctRecoveryRunOnce(), authorization: AUTH, now: () => 1000000 });
  assert.equal(result.status, 'REPORTED_ACCEPTED'); assert.equal(result.dispatchAttempts, 0);
  assert.equal(fs.existsSync(args.lockPath), false, 'the orchestrator releases its lock');
});

test('runSupervisedRecoveryOnce refuses to run under another live instance', async () => {
  const args = lockArgs(); const held = supervisor.openSupervisorLock(args);
  const journal = memoryJournal([pendingResult(accepted())]); const cloud = memoryCloud({ calls: [] });
  const result = await supervisor.runSupervisedRecoveryOnce({ ...args, pidAlive: () => true, binding: binding(), journal, cloud,
    runOnce: correctRecoveryRunOnce(), authorization: AUTH, now: () => 1000000 });
  assert.equal(result.status, 'BLOCKED'); assert.equal(result.code, 'SUPERVISOR_MULTI_INSTANCE_ACTIVE');
  assert.deepEqual(cloud.state.calls, []);
  supervisor.releaseSupervisorLock(held.handle);
});

// --- conservative closed-loop classification ---------------------------------
const recoveryResult = extra => ({ recovery: true, commandId: 'synthetic-command', code: 'REPORTED',
  reportStatus: 'ACKNOWLEDGED', journalStatus: 'OK', outcome: 'COMMAND_ACCEPTED', ...extra });

test('cloud ACK with markReported failure is REPORT_MARK_UNCONFIRMED, never a closed loop', async () => {
  const args = lockArgs(); const acquired = supervisor.openSupervisorLock(args);
  const journal = memoryJournal([pendingResult(accepted())]); const cloud = memoryCloud({ calls: [] });
  const result = await supervisor.recoverRuntime({ lock: acquired, binding: binding(), journal, cloud,
    runOnce: async () => recoveryResult({ code: 'REPORT_MARK_UNCONFIRMED', journalStatus: 'FAILED' }),
    authorization: AUTH, now: () => 1000000 });
  assert.equal(result.status, 'REPORT_MARK_UNCONFIRMED');
  assert.equal(result.reportStatus, 'ACKNOWLEDGED'); assert.equal(result.journalStatus, 'FAILED');
  supervisor.releaseSupervisorLock(acquired.handle);
});

test('result-journal failure is JOURNAL_RESULT_UNCONFIRMED, never a closed loop', async () => {
  const args = lockArgs(); const acquired = supervisor.openSupervisorLock(args);
  const journal = memoryJournal([pendingResult(accepted())]); const cloud = memoryCloud({ calls: [] });
  const result = await supervisor.recoverRuntime({ lock: acquired, binding: binding(), journal, cloud,
    runOnce: async () => recoveryResult({ code: 'JOURNAL_RESULT_UNCONFIRMED', journalStatus: 'FAILED' }),
    authorization: AUTH, now: () => 1000000 });
  assert.equal(result.status, 'JOURNAL_RESULT_UNCONFIRMED');
  assert.equal(result.reportStatus, 'ACKNOWLEDGED'); assert.equal(result.journalStatus, 'FAILED');
  supervisor.releaseSupervisorLock(acquired.handle);
});

test('COMMAND_ACCEPTED without HTTP2xx + deviceStatusCode 1 + subStatusCode ok is never REPORTED_ACCEPTED', async () => {
  const inconsistent = [
    { outcome: 'COMMAND_ACCEPTED', httpStatus: 403, deviceStatusCode: 1, subStatusCode: 'ok' },
    { outcome: 'COMMAND_ACCEPTED', httpStatus: 200, deviceStatusCode: 3, subStatusCode: 'ok' },
    { outcome: 'COMMAND_ACCEPTED', httpStatus: 200, deviceStatusCode: 1, subStatusCode: 'riskPassword' },
    { outcome: 'COMMAND_ACCEPTED', httpStatus: 200, deviceStatusCode: 1 },
  ];
  for (const stored of inconsistent) {
    const args = lockArgs(); const acquired = supervisor.openSupervisorLock(args);
    const journal = memoryJournal([pendingResult(stored)]); const cloud = memoryCloud({ calls: [] });
    const result = await supervisor.recoverRuntime({ lock: acquired, binding: binding(), journal, cloud,
      runOnce: async () => recoveryResult({ outcome: 'COMMAND_ACCEPTED' }),
      authorization: AUTH, now: () => 1000000 });
    assert.equal(result.status, 'REPORTED_RESULT_UNCONFIRMED', JSON.stringify(stored));
    assert.notEqual(result.status, 'REPORTED_ACCEPTED');
    supervisor.releaseSupervisorLock(acquired.handle);
  }
});

test('a recovery result for a different command is blocked', async () => {
  const args = lockArgs(); const acquired = supervisor.openSupervisorLock(args);
  const journal = memoryJournal([pendingResult(accepted())]); const cloud = memoryCloud({ calls: [] });
  const result = await supervisor.recoverRuntime({ lock: acquired, binding: binding(), journal, cloud,
    runOnce: async () => recoveryResult({ commandId: 'other-command' }),
    authorization: AUTH, now: () => 1000000 });
  assert.equal(result.status, 'BLOCKED'); assert.equal(result.code, 'SUPERVISOR_RECOVERY_COMMAND_MISMATCH');
  assert.equal(result.commandId, 'other-command'); assert.equal(result.expectedCommandId, 'synthetic-command');
  supervisor.releaseSupervisorLock(acquired.handle);
});

test('duplicate pending entries fail closed as journal-invalid', () => {
  const journal = { pending: () => [pendingResult(accepted(), 'dup-cmd'), pendingResult(accepted(), 'dup-cmd')] };
  const assessment = supervisor.assessRuntimeStatus({ journal, now: () => 1 });
  assert.equal(assessment.status, 'BLOCKED'); assert.equal(assessment.code, 'SUPERVISOR_JOURNAL_INVALID');
});

test('a failed lock release is surfaced and never reported as a clean hand-over', async () => {
  const args = lockArgs(); const held = supervisor.openSupervisorLock(args); supervisor.releaseSupervisorLock(held.handle);
  const failingFs = Object.assign(Object.create(fs), { unlinkSync() { throw new Error('SYNTHETIC_UNLINK'); } });
  const journal = memoryJournal([pendingResult(accepted())]); const cloud = memoryCloud({ calls: [] });
  const result = await supervisor.runSupervisedRecoveryOnce({ ...args, fs: failingFs, binding: binding(), journal, cloud,
    runOnce: correctRecoveryRunOnce(), authorization: AUTH, now: () => 1000000 });
  assert.equal(result.status, 'REPORTED_ACCEPTED');
  assert.equal(result.lockReleaseStatus, 'FAILED'); assert.equal(result.lockReleased, false);
  assert.equal(fs.existsSync(args.lockPath), true, 'the lock stays held after a failed release');
  fs.rmSync(args.lockPath, { force: true });
});

// --- joint test against the real runDoorWorkerOnce export --------------------
function realContractJournal(seed = []) {
  const entries = new Map(seed.map(entry => [entry.job.commandId, structuredClone(entry)]));
  const events = [];
  return { entries, events,
    pending() { events.push('pending'); return [...entries.values()].filter(entry => !entry.reported).map(entry => structuredClone(entry)); },
    claim() { events.push('claim'); throw new Error('SYNTHETIC_JOURNAL_CLAIM_FORBIDDEN'); },
    complete(command, result) { events.push('complete'); const entry = entries.get(command.commandId); if (entry.status === 'UNKNOWN') { entry.status = 'RESULT'; entry.result = structuredClone(result); } return { status: 'RESULT', result }; },
    markReported(command) { events.push('markReported'); entries.get(command.commandId).reported = true; return structuredClone(entries.get(command.commandId)); },
  };
}
function realContractCloud(state) {
  return { state,
    async claim() { state.calls.push(['claim']); throw new Error('SYNTHETIC_CLOUD_CLAIM_FORBIDDEN'); },
    async begin() { state.calls.push(['begin']); throw new Error('SYNTHETIC_CLOUD_BEGIN_FORBIDDEN'); },
    async report(payload) { state.calls.push(['report', payload]); return { commandId: payload.commandId, status: payload.outcome, revision: payload.revision + 1, physicalStateVerified: false, retryAllowed: false }; },
  };
}
function twoReadJournal(first, second) {
  const reads = [structuredClone(first), structuredClone(second)];
  let index = 0;
  const events = [];
  return { events,
    pending() { events.push('pending'); const entry = reads[Math.min(index, reads.length - 1)]; index += 1; return [structuredClone(entry)]; },
    claim() { events.push('claim'); throw new Error('SYNTHETIC_JOURNAL_CLAIM_FORBIDDEN'); },
    complete() { events.push('complete'); },
    markReported() { events.push('markReported'); },
  };
}
const jointOptions = (journal, cloud) => ({ binding: binding(), journal, cloud, runOnce: runtime.runDoorWorkerOnce, authorization: AUTH, now: () => 1000000, operationTimeoutMs: 100 });

test('real runDoorWorkerOnce reports a stored accepted result without any dispatch', async () => {
  const args = lockArgs(); const acquired = supervisor.openSupervisorLock(args);
  const journal = realContractJournal([pendingResult(accepted())]); const cloud = realContractCloud({ calls: [] });
  const result = await supervisor.recoverRuntime({ lock: acquired, ...jointOptions(journal, cloud) });
  assert.equal(result.status, 'REPORTED_ACCEPTED'); assert.equal(result.outcome, 'COMMAND_ACCEPTED');
  assert.equal(result.dispatchAttempts, 0);
  assert.deepEqual(cloud.state.calls.map(call => call[0]), ['report']);
  assert.equal(cloud.state.calls[0][1].subStatusCode, 'ok');
  assert.equal(journal.entries.get('synthetic-command').reported, true);
  supervisor.releaseSupervisorLock(acquired.handle);
});

test('real runDoorWorkerOnce reports an UNKNOWN as UNKNOWN_NO_RETRY, never upgraded', async () => {
  const args = lockArgs(); const acquired = supervisor.openSupervisorLock(args);
  const journal = realContractJournal([pendingUnknown()]); const cloud = realContractCloud({ calls: [] });
  const result = await supervisor.recoverRuntime({ lock: acquired, ...jointOptions(journal, cloud) });
  assert.equal(result.status, 'REPORTED'); assert.equal(result.outcome, 'UNKNOWN_NO_RETRY');
  assert.equal(result.dispatchAttempts, 0);
  assert.deepEqual(cloud.state.calls.map(call => call[0]), ['report']);
  assert.equal(journal.entries.get('synthetic-command').status, 'RESULT', 'unknown was durably completed before report');
  supervisor.releaseSupervisorLock(acquired.handle);
});

test('real runDoorWorkerOnce with markReported failure is REPORT_MARK_UNCONFIRMED', async () => {
  const args = lockArgs(); const acquired = supervisor.openSupervisorLock(args);
  const journal = realContractJournal([pendingResult(accepted())]); const cloud = realContractCloud({ calls: [] });
  journal.markReported = () => { journal.events.push('markReported-fail'); throw new Error('SYNTHETIC_MARK_FAIL'); };
  const result = await supervisor.recoverRuntime({ lock: acquired, ...jointOptions(journal, cloud) });
  assert.equal(result.status, 'REPORT_MARK_UNCONFIRMED');
  assert.equal(result.reportStatus, 'ACKNOWLEDGED'); assert.equal(result.journalStatus, 'FAILED');
  assert.deepEqual(cloud.state.calls.map(call => call[0]), ['report']);
  supervisor.releaseSupervisorLock(acquired.handle);
});

test('real runDoorWorkerOnce with result-journal failure is JOURNAL_RESULT_UNCONFIRMED', async () => {
  const args = lockArgs(); const acquired = supervisor.openSupervisorLock(args);
  const journal = realContractJournal([pendingUnknown()]); const cloud = realContractCloud({ calls: [] });
  journal.complete = () => { journal.events.push('complete-fail'); throw new Error('SYNTHETIC_COMPLETE_FAIL'); };
  const result = await supervisor.recoverRuntime({ lock: acquired, ...jointOptions(journal, cloud) });
  assert.equal(result.status, 'JOURNAL_RESULT_UNCONFIRMED');
  assert.equal(result.reportStatus, 'ACKNOWLEDGED'); assert.equal(result.journalStatus, 'FAILED');
  assert.deepEqual(cloud.state.calls.map(call => call[0]), ['report']);
  supervisor.releaseSupervisorLock(acquired.handle);
});

test('real runDoorWorkerOnce rejects a contradictory accepted receipt before any report or marker', async () => {
  const args = lockArgs(); const acquired = supervisor.openSupervisorLock(args);
  const stored = { outcome: 'COMMAND_ACCEPTED', httpStatus: 403, deviceStatusCode: 1, subStatusCode: 'ok', physicalStateVerified: false, retryAllowed: false };
  const journal = realContractJournal([pendingResult(stored)]); const cloud = realContractCloud({ calls: [] });
  const result = await supervisor.recoverRuntime({ lock: acquired, ...jointOptions(journal, cloud) });
  assert.equal(result.status, 'REPORT_REJECTED');
  assert.equal(result.code, 'SUPERVISOR_RECOVERY_REPORT_REJECTED');
  assert.equal(result.reportRejected, 1); assert.equal(result.reportForwarded, 0);
  assert.equal(result.dispatchAttempts, 0);
  assert.equal(Object.hasOwn(result, 'outcome'), false, 'must not claim acceptance');
  assert.equal(result.storedOutcome, 'COMMAND_ACCEPTED');
  assert.deepEqual(cloud.state.calls, [], 'zero actual cloud report');
  assert.equal(journal.events.includes('markReported'), false, 'zero local markReported');
  assert.equal(journal.entries.get('synthetic-command').reported, undefined);
  supervisor.releaseSupervisorLock(acquired.handle);
});

test('real runDoorWorkerOnce cannot upgrade an UNKNOWN when pending diverges between reads', async () => {
  const args = lockArgs(); const acquired = supervisor.openSupervisorLock(args);
  const journal = twoReadJournal(pendingUnknown(), pendingResult(accepted()));
  const cloud = realContractCloud({ calls: [] });
  const result = await supervisor.recoverRuntime({ lock: acquired, binding: binding(), journal, cloud,
    runOnce: runtime.runDoorWorkerOnce, authorization: AUTH, now: () => 1000000, operationTimeoutMs: 100 });
  assert.equal(result.status, 'REPORT_REJECTED');
  assert.equal(result.code, 'SUPERVISOR_RECOVERY_REPORT_REJECTED');
  assert.equal(result.reportForwarded, 0); assert.equal(result.dispatchAttempts, 0);
  assert.equal(result.storedOutcome, 'UNKNOWN_NO_RETRY');
  assert.deepEqual(cloud.state.calls, [], 'zero actual cloud report on a divergent second read');
  assert.equal(journal.events.includes('markReported'), false);
  supervisor.releaseSupervisorLock(acquired.handle);
});
