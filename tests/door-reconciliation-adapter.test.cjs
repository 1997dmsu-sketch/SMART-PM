'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { createHash } = require('node:crypto');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload independent network guard'); guard.assertLoadTimeClean();
assert.equal(guard.selfTest().ok, true); const networkBaseline = guard.snapshot();
let core, createCloudBaseReconciliationStore;
test.before(async () => {
  core = await import(pathToFileURL(path.resolve(__dirname, '../tools/door-reconciliation/reconciliation.mjs')).href);
  ({ createCloudBaseReconciliationStore } = await import(pathToFileURL(path.resolve(__dirname, '../tools/door-reconciliation/cloudbase-adapter.mjs')).href));
  guard.assertNoViolations(networkBaseline, 'inert native transaction adapter import');
});
test.after(() => guard.assertNoViolations(networkBaseline, 'native SDK simulated entirely in memory'));
const clone = value => structuredClone(value);
const address = (collection, id) => `${collection}\0${id}`;

function fakeNativeSDK(seed, controls = {}) {
  let state = new Map(Object.entries(seed).flatMap(([collection, rows]) => rows.map(row => [address(collection, row._id), clone(row)])));
  const versions = new Map([...state.keys()].map(k => [k, 1]));
  const stats = { attempts: 0, commits: 0, ordinaryCollectionCalls: 0, events: [], committedWrites: [] };
  const database = {
    collection() { stats.ordinaryCollectionCalls++; throw Error('Ordinary database API must never be used'); },
    async runTransaction(work) {
      for (let attempt = 0; attempt < 4; attempt++) {
        stats.attempts++; const nativeAttempt = stats.attempts;
        const draft = clone(state); const reads = new Map(); const writes = []; let writing = false;
        const transaction = { collection(collection) { return { doc(id) {
          const k = address(collection, id);
          return {
            async get() {
              if (writing) throw Error('SYNTHETIC_NATIVE_READ_AFTER_WRITE');
              stats.events.push({ type: 'get', collection, id, attempt: nativeAttempt });
              reads.set(k, versions.get(k) || 0);
              if (controls.getOverride) {
                const override = await controls.getOverride({ collection, id, draft, attempt: nativeAttempt });
                if (override && override.used) return override.value;
              }
              if (controls.readError) throw controls.readError;
              return { data: clone(draft.get(k) || null), requestId: 'synthetic-native-request' };
            },
            // Mirrors the actual @cloudbase/node-sdk 3.18.7 native source:
            // serialize the argument itself. No wx-style {data} unwrapping.
            async set(data) {
              writing = true; stats.events.push({ type: 'set', collection, id, data: clone(data), attempt: nativeAttempt });
              if (controls.failWrite === 'set') throw Error('SYNTHETIC_NATIVE_SET_PRIVATE_DETAIL');
              const existed = draft.has(k);
              const serialized = JSON.parse(JSON.stringify(data));
              draft.set(k, { ...serialized, _id: id }); writes.push({ type: 'set', collection, id });
              if (Object.hasOwn(controls, 'setAck')) return typeof controls.setAck === 'function' ? controls.setAck({ collection, id }) : controls.setAck;
              return { updated: existed ? 1 : 0, upserted: [{ _id: existed ? undefined : id }], requestId: 'synthetic-native-set-request' };
            },
            async remove() {
              writing = true; stats.events.push({ type: 'remove', collection, id, attempt: nativeAttempt });
              if (controls.failWrite === 'remove') throw Error('SYNTHETIC_NATIVE_REMOVE_PRIVATE_DETAIL');
              const existed = draft.delete(k); writes.push({ type: 'remove', collection, id });
              if (Object.hasOwn(controls, 'removeAck')) return controls.removeAck;
              return { deleted: existed ? 1 : 0, requestId: 'synthetic-native-remove-request' };
            },
          };
        } }; } };
        const answer = await work(transaction);
        if (controls.beforeCommit) await controls.beforeCommit({ attempt: nativeAttempt,
          mutate(collection, id, update) { const k = address(collection, id); state.set(k, update(clone(state.get(k)))); versions.set(k, (versions.get(k) || 0) + 1); } });
        if ([...reads].some(([k, version]) => (versions.get(k) || 0) !== version)) continue;
        if (controls.failCommit) throw Error('SYNTHETIC_NATIVE_COMMIT_PRIVATE_DETAIL');
        // Only transaction writes commit, leaving unrelated concurrent rows alone.
        for (const write of writes) {
          const k = address(write.collection, write.id);
          if (draft.has(k)) state.set(k, clone(draft.get(k))); else state.delete(k);
          versions.set(k, (versions.get(k) || 0) + 1);
        }
        stats.commits++; stats.committedWrites.push(...writes); return answer;
      }
      throw Error('SYNTHETIC_NATIVE_CONFLICT_RETRY_EXHAUSTED');
    },
  };
  return { database, stats, dump: () => [...state].map(([k, v]) => [k, clone(v)]),
    read: (collection, id) => clone(state.get(address(collection, id)) || null) };
}

function fixture(controls = {}) {
  const target = core.EXPECTED_TARGET; const C = core.RECONCILIATION_COLLECTIONS;
  const ids = core.auditedReleaseIds(target.commandId, 4, 3);
  const markerId = core.activeMarkerId(target.deviceId);
  const device = { _id: 'synthetic-device-document', deviceId: target.deviceId, relayKey: target.relayKey,
    doorNo: 1, expectedModel: target.expectedModel, bindingRevision: 1 };
  const command = { _id: target.commandId, kind: 'command', ...target, action: 'ordinary-open',
    deviceDocId: device._id, createdAt: 1797130994683, status: 'UNKNOWN_NO_RETRY',
    receipt: { outcome: 'UNKNOWN_NO_RETRY', httpStatus: 403 }, openid: 'SYNTHETIC_PRIVATE_RESIDENT' };
  const marker = { _id: markerId, kind: 'active', deviceId: target.deviceId, commandId: target.commandId };
  const native = fakeNativeSDK({ [C.commands]: [command, marker], [C.devices]: [device] }, controls);
  const checks = [];
  const assertQuiescent = async event => {
    checks.push(event); return controls.quiescent ? controls.quiescent(event, checks.length) : true;
  };
  const store = createCloudBaseReconciliationStore({ db: native.database, expectedDeviceDocId: device._id, assertQuiescent });
  async function readAll(tx) {
    const a = await tx.get(C.reconciliations, ids.reconciliationId);
    const r = await tx.get(C.releases, ids.releaseId);
    const c = await tx.get(C.commands, target.commandId);
    const d = await tx.get(C.devices, device._id);
    const m = await tx.get(C.commands, markerId);
    return { a, r, c, d, m };
  }
  async function writeAll(tx) {
    await tx.create(C.reconciliations, ids.reconciliationId, audit(C.reconciliations, ids.reconciliationId));
    await tx.create(C.releases, ids.releaseId, audit(C.releases, ids.releaseId));
    await tx.remove(C.commands, markerId);
  }
  function audit(collection, id) { return { _id: id, schemaVersion: 1,
    kind: collection === C.reconciliations ? 'door-command-reconciliation' : 'door-command-active-release',
    commandId: target.commandId, deviceId: target.deviceId, synthetic: true }; }
  return { target, C, ids, markerId, device, command, marker, native, store, checks, readAll, writeAll, audit };
}

test('native transaction only: object-shaped existing rows, observed data:null missing rows, all reads before writes, _id stripped', async () => {
  const f = fixture(); const result = await f.store.transaction(async tx => {
    const rows = await f.readAll(tx); assert.equal(rows.a, null); assert.equal(rows.r, null);
    assert.deepEqual(rows.c, f.command); assert.deepEqual(rows.d, f.device); assert.deepEqual(rows.m, f.marker);
    await f.writeAll(tx); return 'synthetic-result';
  });
  assert.equal(result, 'synthetic-result'); assert.equal(f.native.stats.ordinaryCollectionCalls, 0);
  assert.equal(f.native.stats.commits, 1); assert.equal(f.native.stats.events.filter(e => e.type === 'get').length, 5);
  assert.deepEqual(f.native.stats.events.map(e => e.type), ['get', 'get', 'get', 'get', 'get', 'set', 'set', 'remove']);
  for (const write of f.native.stats.events.filter(e => e.type === 'set')) {
    assert.equal(Object.hasOwn(write.data, '_id'), false);
    assert.equal(Object.hasOwn(write.data, 'data'), false, 'the adapter must not wrap raw native data');
    assert.equal(write.data.schemaVersion, 1);
  }
  assert.equal(f.native.read(f.C.commands, f.markerId), null);
  assert.deepEqual(f.native.read(f.C.commands, f.target.commandId), f.command);
  assert.deepEqual(f.checks.map(e => e.phase), ['BEFORE_TRANSACTION_WORK', 'BEFORE_TRANSACTION_COMMIT']);
  assert.equal(f.checks[0].scope.service, 'smart-pm-door-worker.service');
});

for (const code of ['DOCUMENT_NOT_EXISTS', 'DATABASE_DOCUMENT_NOT_EXIST', 'DOCUMENT_NOT_FOUND']) {
  test(`explicit known missing code ${code} returns null`, async () => {
    const f = fixture({ readError: Object.assign(Error('synthetic document failure'), { code }) });
    assert.equal(await f.store.transaction(tx => tx.get(f.C.releases, f.ids.releaseId)), null);
    assert.equal(f.native.stats.committedWrites.length, 0);
  });
}

for (const error of [
  Object.assign(Error('document not found'), { code: 'PERMISSION_DENIED' }),
  Object.assign(Error('document not found'), { code: 'NOT_FOUND' }),
  Object.assign(Error('collection does not exist'), { code: 'DATABASE_COLLECTION_NOT_EXIST' }),
  Object.assign(Error('synthetic network error'), { status: 404 }),
  Object.assign(Error('synthetic contradictory error'), { code: 'DOCUMENT_NOT_FOUND', errCode: 'TIMEOUT' }),
]) {
  test(`non-missing read exception is safely rejected (${error.code || error.status})`, async () => {
    const f = fixture({ readError: error });
    await assert.rejects(f.store.transaction(tx => tx.get(f.C.releases, f.ids.releaseId)), e => e.code === 'CLOUDBASE_DOCUMENT_READ_FAILED'
      && !e.message.includes(error.message));
    assert.equal(f.native.stats.commits, 0);
  });
}

for (const [label, value] of [
  ['missing data', {}], ['undefined data', { data: undefined }], ['empty array', { data: [] }],
  ['ordinary database single-row array', { data: [{ _id: 'wrong' }] }],
  ['false data', { data: false }], ['empty document object', { data: {} }],
  ['wrong document ID', { data: { _id: 'wrong' } }],
  ['returned failure code alongside null data', { code: 'PERMISSION_DENIED', data: null }],
  ['unknown zero code alongside null data', { code: 0, data: null }],
]) {
  test(`native get rejects invalid success result: ${label}`, async () => {
    const f = fixture({ getOverride: () => ({ used: true, value }) });
    await assert.rejects(f.store.transaction(tx => tx.get(f.C.commands, f.target.commandId)));
    assert.equal(f.native.stats.commits, 0); assert.equal(f.native.stats.committedWrites.length, 0);
  });
}

for (const [collection, id] of [['unknown_collection', 'unknown'], ['door_commands', 'request_not_allowed'], ['devices', 'another-device-document']]) {
  test(`scope prevents reads outside exact point allowlist (${collection}/${id})`, async () => {
    const f = fixture(); await assert.rejects(f.store.transaction(tx => tx.get(collection, id)), /TRANSACTION_SCOPE_DENIED/);
    assert.deepEqual(f.native.stats.events, []);
  });
}

test('create requires a previously read null and cannot overwrite existing audit documents', async () => {
  const f = fixture();
  await assert.rejects(f.store.transaction(tx => tx.create(f.C.releases, f.ids.releaseId, { _id: f.ids.releaseId })), /TRANSACTION_CREATE_NOT_READ/);
  await f.store.transaction(async tx => { await f.readAll(tx); await f.writeAll(tx); });
  const before = f.native.dump();
  await assert.rejects(f.store.transaction(async tx => {
    assert.ok(await tx.get(f.C.releases, f.ids.releaseId));
    await tx.create(f.C.releases, f.ids.releaseId, { _id: f.ids.releaseId, replacement: true });
  }), /TRANSACTION_CREATE_EXISTS/);
  assert.deepEqual(f.native.dump(), before);
});

test('raw command/device writes and all non-marker deletes are denied', async () => {
  const f = fixture(); const before = f.native.dump();
  for (const op of [
    tx => tx.create(f.C.commands, f.target.commandId, f.command),
    tx => tx.create(f.C.devices, f.device._id, f.device),
    tx => tx.remove(f.C.commands, f.target.commandId),
    tx => tx.remove(f.C.devices, f.device._id),
    tx => tx.remove(f.C.releases, f.ids.releaseId),
  ]) await assert.rejects(f.store.transaction(op));
  assert.deepEqual(f.native.dump(), before); assert.equal(f.native.stats.committedWrites.length, 0);
});

test('cached pre-write reads permit two creates without any native read after first write', async () => {
  const f = fixture(); await f.store.transaction(async tx => { await f.readAll(tx); await f.writeAll(tx); });
  const firstWrite = f.native.stats.events.findIndex(e => e.type === 'set');
  assert.equal(f.native.stats.events.slice(firstWrite).some(e => e.type === 'get'), false);
});

test('public get after a write aborts and rolls back, even when the document is cached', async () => {
  const f = fixture(); const before = f.native.dump();
  await assert.rejects(f.store.transaction(async tx => {
    await f.readAll(tx); await tx.create(f.C.reconciliations, f.ids.reconciliationId, f.audit(f.C.reconciliations, f.ids.reconciliationId));
    await tx.get(f.C.commands, f.target.commandId);
  }), /TRANSACTION_READ_AFTER_WRITE/);
  assert.deepEqual(f.native.dump(), before);
});

test('native read conflict retries the complete callback, refreshing reads and quiescence each time', async () => {
  const observed = [];
  const f = fixture({ beforeCommit({ attempt, mutate }) {
    if (attempt === 1) mutate('door_commands', core.EXPECTED_TARGET.commandId, row => ({ ...row, revision: 5 }));
  } });
  await f.store.transaction(async tx => { const rows = await f.readAll(tx); observed.push(rows.c.revision); await f.writeAll(tx); });
  assert.deepEqual(observed, [4, 5]); assert.equal(f.native.stats.attempts, 2); assert.equal(f.native.stats.commits, 1);
  assert.deepEqual(f.checks.map(e => e.phase), ['BEFORE_TRANSACTION_WORK', 'BEFORE_TRANSACTION_COMMIT', 'BEFORE_TRANSACTION_WORK', 'BEFORE_TRANSACTION_COMMIT']);
  assert.equal(f.native.stats.committedWrites.length, 3);
});

for (const failWrite of ['set', 'remove']) {
  test(`native ${failWrite} failure rolls back all prior transaction writes`, async () => {
    const f = fixture({ failWrite }); const before = f.native.dump();
    await assert.rejects(f.store.transaction(async tx => { await f.readAll(tx); await f.writeAll(tx); }), /CLOUDBASE_TRANSACTION_OPERATION_FAILED/);
    assert.deepEqual(f.native.dump(), before); assert.equal(f.native.stats.committedWrites.length, 0);
  });
}

test('native commit failure has a fixed safe error and no committed effects', async () => {
  const f = fixture({ failCommit: true }); const before = f.native.dump();
  await assert.rejects(f.store.transaction(async tx => { await f.readAll(tx); await f.writeAll(tx); }), /CLOUDBASE_NATIVE_TRANSACTION_FAILED/);
  assert.deepEqual(f.native.dump(), before);
});

for (const [label, makeAck] of [
  ['permission code returned without throwing', () => ({ code: 'PERMISSION_DENIED', message: 'synthetic private detail' })],
  ['unknown numeric zero code', id => ({ updated: 0, upserted: [{ _id: id }], requestId: 'synthetic', code: 0 })],
  ['unknown errCode field', id => ({ updated: 0, upserted: [{ _id: id }], requestId: 'synthetic', errCode: 0 })],
  ['nonenumerable error code', id => Object.defineProperty({ updated: 0, upserted: [{ _id: id }], requestId: 'synthetic' }, 'code', { value: 'PERMISSION_DENIED' })],
  ['updated existing document', id => ({ updated: 1, upserted: [{ _id: id }], requestId: 'synthetic' })],
  ['string updated count', id => ({ updated: '0', upserted: [{ _id: id }], requestId: 'synthetic' })],
  ['missing upsert list', () => ({ updated: 0, requestId: 'synthetic' })],
  ['empty upsert list', () => ({ updated: 0, upserted: [], requestId: 'synthetic' })],
  ['wrong upsert ID', () => ({ updated: 0, upserted: [{ _id: 'wrong-document' }], requestId: 'synthetic' })],
  ['multiple upsert IDs', id => ({ updated: 0, upserted: [{ _id: id }, { _id: id }], requestId: 'synthetic' })],
  ['missing request ID', id => ({ updated: 0, upserted: [{ _id: id }] })],
  ['wrapped response', id => ({ data: { updated: 0, upserted: [{ _id: id }], requestId: 'synthetic' } })],
  ['null acknowledgement', () => null],
  ['undefined acknowledgement', () => undefined],
]) {
  test(`raw native set acknowledgement fails closed: ${label}`, async () => {
    const f = fixture({ setAck: ({ id }) => makeAck(id) }); const before = f.native.dump();
    await assert.rejects(f.store.transaction(async tx => { await f.readAll(tx); await f.writeAll(tx); }));
    assert.deepEqual(f.native.dump(), before); assert.equal(f.native.stats.commits, 0);
    assert.equal(f.native.stats.events.some(e => e.type === 'remove'), false, 'a failed audit acknowledgement must prevent marker deletion');
  });
}

test('a returned error from the second audit set rolls back the first audit and never removes the marker', async () => {
  const f = fixture({ setAck: ({ id }) => id.startsWith('release_') ? { code: 'PERMISSION_DENIED' }
    : { updated: 0, upserted: [{ _id: id }], requestId: 'synthetic-native-set-request' } });
  const before = f.native.dump();
  await assert.rejects(f.store.transaction(async tx => { await f.readAll(tx); await f.writeAll(tx); }));
  assert.deepEqual(f.native.dump(), before); assert.equal(f.native.stats.events.filter(e => e.type === 'set').length, 2);
  assert.equal(f.native.stats.events.some(e => e.type === 'remove'), false);
});

for (const [label, removeAck] of [
  ['permission code returned without throwing', { code: 'PERMISSION_DENIED', message: 'synthetic private detail' }],
  ['unknown zero code', { deleted: 1, requestId: 'synthetic', code: 0 }],
  ['zero deleted', { deleted: 0, requestId: 'synthetic' }],
  ['multiple deleted', { deleted: 2, requestId: 'synthetic' }],
  ['string deleted count', { deleted: '1', requestId: 'synthetic' }],
  ['missing deleted count', { requestId: 'synthetic' }],
  ['missing request ID', { deleted: 1 }],
  ['unknown response field', { deleted: 1, requestId: 'synthetic', unknownResult: true }],
  ['null acknowledgement', null],
  ['undefined acknowledgement', undefined],
]) {
  test(`raw native remove acknowledgement fails closed: ${label}`, async () => {
    const f = fixture({ removeAck }); const before = f.native.dump();
    await assert.rejects(f.store.transaction(async tx => { await f.readAll(tx); await f.writeAll(tx); }));
    assert.deepEqual(f.native.dump(), before); assert.equal(f.native.stats.commits, 0);
  });
}

test('quiescence must explicitly return true before any reads', async () => {
  const f = fixture({ quiescent: () => undefined });
  await assert.rejects(f.store.transaction(f.readAll), /QUIESCENCE_NOT_CONFIRMED/);
  assert.deepEqual(f.native.stats.events, []); assert.equal(f.native.stats.commits, 0);
});

test('final quiescence failure rolls back audits and deletion before native commit', async () => {
  const f = fixture({ quiescent: (_event, n) => n === 1 }); const before = f.native.dump();
  await assert.rejects(f.store.transaction(async tx => { await f.readAll(tx); await f.writeAll(tx); }), /QUIESCENCE_NOT_CONFIRMED/);
  assert.deepEqual(f.native.dump(), before); assert.equal(f.native.stats.events.filter(e => e.type !== 'get').length, 3);
});

test('quiescence exceptions never expose injected process/credential detail', async () => {
  const f = fixture({ quiescent: () => { throw Error('SYNTHETIC_PRIVATE_PROCESS_DETAIL'); } });
  await assert.rejects(f.store.transaction(f.readAll), e => e.code === 'QUIESCENCE_CHECK_FAILED' && !e.message.includes('PRIVATE'));
  assert.equal(f.native.stats.commits, 0);
});

test('caught point errors still poison the transaction and force rollback', async () => {
  const f = fixture(); const before = f.native.dump();
  await assert.rejects(f.store.transaction(async tx => {
    await f.readAll(tx);
    try { await tx.remove(f.C.commands, f.target.commandId); } catch {}
    return 'caller attempted to ignore scope error';
  }), /TRANSACTION_REMOVE_SCOPE_DENIED/);
  assert.deepEqual(f.native.dump(), before);
});

test('marker cannot be deleted without both new audits and partial writes cannot commit', async () => {
  const f = fixture(); const before = f.native.dump();
  await assert.rejects(f.store.transaction(async tx => { await f.readAll(tx); await tx.remove(f.C.commands, f.markerId); }), /TRANSACTION_AUDITS_NOT_CREATED/);
  await assert.rejects(f.store.transaction(async tx => {
    await f.readAll(tx); await tx.create(f.C.reconciliations, f.ids.reconciliationId, f.audit(f.C.reconciliations, f.ids.reconciliationId));
  }), /INCOMPLETE_RELEASE_TRANSACTION/);
  assert.deepEqual(f.native.dump(), before);
});

test('transaction point handles close after callback and cannot be reused for a later operation', async () => {
  const f = fixture(); let handle;
  await f.store.transaction(async tx => { handle = tx; await f.readAll(tx); });
  await assert.rejects(handle.get(f.C.commands, f.target.commandId), /TRANSACTION_CLOSED/);
  assert.equal(f.native.stats.committedWrites.length, 0);
});

for (const initialWrites of [false, true]) {
  test(`point handles close before awaiting final quiescence (initial writes ${initialWrites})`, async () => {
    const controls = {}; const f = fixture(controls); const before = f.native.dump(); let handle; let lateCode;
    controls.quiescent = async ({ phase }) => {
      if (phase === 'BEFORE_TRANSACTION_COMMIT') await new Promise(resolve => setTimeout(() => {
        const late = initialWrites ? handle.get(f.C.commands, f.target.commandId)
          : handle.create(f.C.reconciliations, f.ids.reconciliationId, f.audit(f.C.reconciliations, f.ids.reconciliationId));
        late.catch(error => { lateCode = error.code; }).finally(resolve);
      }, 1));
      return true;
    };
    await assert.rejects(f.store.transaction(async tx => { handle = tx; await f.readAll(tx); if (initialWrites) await f.writeAll(tx); }), /TRANSACTION_CLOSED/);
    assert.equal(lateCode, 'TRANSACTION_CLOSED'); assert.deepEqual(f.native.dump(), before);
    assert.equal(f.native.stats.commits, 0);
    assert.equal(f.native.stats.events.filter(e => e.type === 'set').length, initialWrites ? 2 : 0);
  });
}

test('audit document IDs cannot carry an executable command kind or a different incident', async () => {
  for (const change of [{ kind: 'command' }, { commandId: 'another-command' }, { deviceId: 'another-device' }]) {
    const f = fixture(); const before = f.native.dump();
    await assert.rejects(f.store.transaction(async tx => {
      await f.readAll(tx);
      await tx.create(f.C.reconciliations, f.ids.reconciliationId, { ...f.audit(f.C.reconciliations, f.ids.reconciliationId), ...change });
    }), /TRANSACTION_AUDIT_DOCUMENT_INVALID/);
    assert.deepEqual(f.native.dump(), before);
  }
});

test('actual reconciliation core traverses the adapter atomically and preserves original command', async () => {
  const f = fixture(); const now = 1797220800000;
  const authorization = { schemaVersion: 1, reference: 'synthetic-current-user-authority', actor: 'synthetic-operator', granted: true,
    operation: 'RELEASE_EXACT_ACTIVE_MARKER', issuedAt: now - 1000, expiresAt: now + 60000, target: f.target,
    preserveOriginal: true, dispatchAuthorized: false };
  const evidence = {
    preservation: { reference: 'synthetic-projection-manifest', sha256: 'a'.repeat(64), observedAt: now,
      originalCommandPreserved: true, originalReceiptPreserved: true, originalRequestMarkerPreserved: true,
      originalUnlockAuditPreserved: true, originalJournalPreserved: true },
    nativeDiagnosis: { reference: 'synthetic-diagnosis', sha256: 'b'.repeat(64), relation: 'CORRELATED', conclusion: 'STILL_UNKNOWN' },
    workerStop: { reference: 'synthetic-stop', sha256: 'c'.repeat(64), observedAt: now, expiresAt: now + 30000,
      scope: { instanceId: 'ins-hnngzebq', service: 'smart-pm-door-worker.service', deviceId: f.target.deviceId, relayKey: f.target.relayKey },
      mainPID: 0, controlGroupEmpty: true, originalProcessExited: true, activeState: 'inactive', subState: 'dead', inflight: 'NONE', journalPending: 0 },
  };
  const args = { store: f.store, snapshot: { observedAt: now, command: f.command, binding: f.device, activeMarker: f.marker }, authorization, evidence, now: () => now };
  const result = await core.releaseExactActiveMarker(args); assert.equal(result.state, 'RELEASED');
  assert.deepEqual(f.native.read(f.C.commands, f.target.commandId), f.command);
  assert.equal(f.native.read(f.C.commands, f.markerId), null);
  const a = f.native.read(f.C.commands, f.ids.reconciliationId);
  const r = f.native.read(f.C.commands, f.ids.releaseId);
  assert.equal(a.kind, 'door-command-reconciliation'); assert.equal(r.kind, 'door-command-active-release');
  assert.equal(core.validateAuditedRelease({ command: f.command, binding: f.device, reconciliation: a, release: r }).ok, true);
  assert.equal((await core.releaseExactActiveMarker(args)).state, 'ALREADY_RELEASED');
  assert.equal(f.native.stats.committedWrites.length, 3); assert.equal(f.native.stats.ordinaryCollectionCalls, 0);
  assert.equal(f.native.stats.events.every(e => [f.C.commands, f.C.devices].includes(e.collection)), true);
  assert.equal(f.native.dump().some(([key]) => key.startsWith(`${f.C.reconciliations}\0`) || key.startsWith(`${f.C.releases}\0`)), false);

  // Actual cloud claim and worker routing, entirely offline. Extra synthetic
  // QUEUED/relay fields make this a kind-filter negative control as well.
  const { createMemoryStore } = require('../cloudfunctions/doorCommand/lib/store');
  const { createMain } = require('../cloudfunctions/doorCommand');
  const token = 'SYNTHETIC_ADAPTER_CLAIM_NEGATIVE_TOKEN_ONLY_123';
  const memory = createMemoryStore({
    door_commands: [f.command, { ...a, status: 'QUEUED', relayKey: f.target.relayKey }, { ...r, status: 'QUEUED', relayKey: f.target.relayKey }],
    door_command_config: [{ _id: 'main', enabled: true, dispatchEnabled: true, revision: 1, ttlMs: 15000, claimTtlMs: 10000 }],
    door_relays: [{ _id: f.target.relayKey, relayKey: f.target.relayKey, enabled: true, credentialRevision: 1,
      tokenHash: createHash('sha256').update(token).digest('hex'), deviceIds: [f.target.deviceId] }],
  });
  const beforeCommands = await memory.find('door_commands', {});
  assert.equal((await memory.find('door_commands', { kind: 'command' })).length, 1);
  assert.equal((await memory.find('door_commands', { kind: 'command', status: 'QUEUED' })).length, 0);
  const queried = []; const find = memory.find.bind(memory);
  memory.find = async (collection, filter, limit) => { queried.push({ collection, filter }); return find(collection, filter, limit); };
  const main = createMain({ store: memory, now: () => now, randomId() { throw Error('no new job/claim may be created'); } });
  const { runDoorWorkerOnce } = await import(pathToFileURL(path.resolve(__dirname, '../tools/door-command-worker/worker-runtime.mjs')).href);
  let providers = 0;
  const rejectUnexpected = () => { throw Error('no begin/report/journal write/device operation allowed'); };
  const resultWorker = await runDoorWorkerOnce({ authorization: 'EXECUTE_ONE_ISSUED_COMMAND',
    binding: Object.fromEntries(['deviceId', 'relayKey', 'doorNo', 'expectedModel', 'bindingRevision'].map(k => [k, f.target[k]])),
    now: () => now, providerFactory() { providers++; throw Error('no provider allowed'); },
    cloud: { async claim() { const response = await main({ action: 'claim', relayKey: f.target.relayKey, token }); assert.equal(response.code, 0); return response.data; },
      begin: rejectUnexpected, report: rejectUnexpected },
    journal: { pending: () => [], claim: rejectUnexpected, complete: rejectUnexpected, markReported: rejectUnexpected },
  });
  assert.equal(resultWorker.outcome, 'IDLE'); assert.equal(resultWorker.code, 'NO_ISSUED_JOB'); assert.equal(providers, 0);
  assert.equal(queried.every(q => q.collection !== 'door_commands' || q.filter.kind === 'command'), true);
  assert.deepEqual(await find('door_commands', {}), beforeCommands);
});
