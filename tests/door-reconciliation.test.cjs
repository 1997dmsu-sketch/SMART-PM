'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { accessSeed, trustedResidentFields } = require('./support/resident-access-fixtures.cjs');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the independent network guard');
guard.assertLoadTimeClean();
assert.equal(guard.selfTest().ok, true);
const networkBaseline = guard.snapshot();
const { createMain } = require('../cloudfunctions/doorCommand');
let reconciliation;
test.before(async () => {
  reconciliation = await import(pathToFileURL(path.resolve(__dirname, '../tools/door-reconciliation/reconciliation.mjs')).href);
  guard.assertNoViolations(networkBaseline, 'inert reconciliation import');
});
test.after(() => guard.assertNoViolations(networkBaseline, 'offline audit release and replay tests'));
const clone = value => structuredClone(value);
const hash = value => createHash('sha256').update(value).digest('hex');

function transactionalStore(seed, controls = {}) {
  let state = new Map(Object.entries(seed).map(([collection, docs]) => [collection, new Map(docs.map(doc => [doc._id, clone(doc)]))]));
  let queue = Promise.resolve();
  const committed = [];
  let transactions = 0;
  function points(draft, writes) {
    return {
      async get(collection, id) { return clone(draft.get(collection)?.get(id) || null); },
      async create(collection, id, value) {
        if (controls.failAt === collection) throw Error('SYNTHETIC_CREATE_FAILED');
        if (draft.get(collection)?.has(id)) throw Error('ALREADY_EXISTS');
        if (!draft.has(collection)) draft.set(collection, new Map());
        draft.get(collection).set(id, clone({ ...value, _id: id })); writes.push({ action: 'create', collection, id });
      },
      async put(collection, id, value) {
        if (!draft.has(collection)) draft.set(collection, new Map());
        draft.get(collection).set(id, clone({ ...value, _id: id })); writes.push({ action: 'put', collection, id });
      },
      async remove(collection, id) {
        if (controls.failAt === 'remove') throw Error('SYNTHETIC_DELETE_FAILED');
        if (!draft.get(collection)?.delete(id)) throw Error('SYNTHETIC_DELETE_MISSING');
        writes.push({ action: 'remove', collection, id });
        if (controls.afterRemove) await controls.afterRemove();
      },
    };
  }
  return {
    committed,
    get transactions() { return transactions; },
    async get(collection, id) { return points(state, []).get(collection, id); },
    async find(collection, filter, limit = 20) {
      return [...(state.get(collection)?.values() || [])].filter(doc => Object.entries(filter).every(([key, value]) => doc[key] === value)).slice(0, limit).map(clone);
    },
    async put(collection, id, value) { return points(state, []).put(collection, id, value); },
    dump() { return Object.fromEntries([...state].map(([collection, docs]) => [collection, [...docs.values()].map(clone)])); },
    async transaction(work) {
      const result = queue.then(async () => {
        transactions++;
        if (controls.beforeTransaction) await controls.beforeTransaction(state);
        const draft = clone(state); const writes = [];
        const answer = await work(points(draft, writes));
        if (controls.failAt === 'commit') throw Error('SYNTHETIC_COMMIT_FAILED');
        state = draft; committed.push(...writes); return answer;
      });
      queue = result.catch(() => {}); return result;
    },
  };
}

function fixture({ controls = {}, receipt = { outcome: 'UNKNOWN_NO_RETRY', httpStatus: 403, subStatusCode: 'syntheticOriginalSubStatus' } } = {}) {
  const { EXPECTED_TARGET: target, activeMarkerId, projectCommandForReconciliation } = reconciliation;
  const time = { now: 1797220800000 };
  const device = { _id: 'synthetic-device-document', ...Object.fromEntries(['deviceId', 'relayKey', 'doorNo', 'expectedModel', 'bindingRevision'].map(k => [k, target[k]])),
    platform: 'hikvision', type: 'main', houseId: 'public', deviceName: '合成测试大门' };
  const command = { _id: target.commandId, kind: 'command', ...target, action: 'ordinary-open',
    deviceDocId: device._id, createdAt: 1797130994683, status: 'UNKNOWN_NO_RETRY', receipt: clone(receipt),
    openid: 'SYNTHETIC_PRIVATE_RESIDENT', appId: 'synthetic-app', userDocId: 'synthetic-user',
    expiresAt: 1797131009683, updatedAt: 1797130999999 };
  const marker = { _id: activeMarkerId(target.deviceId), kind: 'active', deviceId: target.deviceId, commandId: target.commandId };
  const requestId = 'synthetic-historical-client-request';
  const requestMarker = { _id: `request_${hash(`${command.openid}\0${requestId}`)}`, kind: 'request', openid: command.openid, deviceId: target.deviceId, commandId: target.commandId };
  const config = { _id: 'main', enabled: true, dispatchEnabled: true, revision: 1, ttlMs: 15000, claimTtlMs: 10000 };
  const seed = {
    ...accessSeed('synthetic-user', device),
    devices: [device], door_commands: [command, marker, requestMarker],
    unlockRecords: [{ _id: command.commandId, _openid: command.openid, commandId: command.commandId, status: 'unknown_no_retry', success: null }],
    door_command_config: [config],
    users: [{ _id: 'synthetic-user', _openid: command.openid, ...trustedResidentFields, role: 'user', houses: [] }],
    door_relays: [{ _id: target.relayKey, relayKey: target.relayKey, enabled: true, credentialRevision: 1, tokenHash: hash('SYNTHETIC_ONLY_TOKEN_NEVER_USED'), deviceIds: [target.deviceId] }],
  };
  // Qualification times are synthetic but valid for the simulated maintenance time.
  for (const c of ['resident_leases', 'tenancy_contracts']) for (const record of seed[c]) record.validTo = time.now + 1000000;
  const store = transactionalStore(seed, controls);
  const snapshot = { observedAt: time.now, command: projectCommandForReconciliation(command), binding: clone(device), activeMarker: clone(marker) };
  const authorization = { schemaVersion: 1, reference: 'synthetic-user-authorization-current-incident', actor: 'synthetic-maintainer',
    granted: true, operation: 'RELEASE_EXACT_ACTIVE_MARKER', issuedAt: time.now - 1000, expiresAt: time.now + 60000,
    target: clone(target), preserveOriginal: true, dispatchAuthorized: false };
  const evidence = {
    preservation: { reference: 'synthetic-preservation-manifest', sha256: 'a'.repeat(64), observedAt: time.now,
      originalCommandPreserved: true, originalReceiptPreserved: true, originalRequestMarkerPreserved: true,
      originalUnlockAuditPreserved: true, originalJournalPreserved: true },
    nativeDiagnosis: { reference: 'synthetic-correlated-native-diagnosis', sha256: 'b'.repeat(64), relation: 'CORRELATED', conclusion: 'STILL_UNKNOWN' },
    workerStop: { reference: 'synthetic-stop-evidence', sha256: 'c'.repeat(64),
      scope: { instanceId: 'ins-hnngzebq', service: 'smart-pm-door-worker.service', deviceId: target.deviceId, relayKey: target.relayKey },
      observedAt: time.now, expiresAt: time.now + 30000, mainPID: 0, controlGroupEmpty: true, originalProcessExited: true,
      activeState: 'inactive', subState: 'dead', inflight: 'NONE', journalPending: 0 },
  };
  const args = { store, snapshot, authorization, evidence, now: () => time.now };
  return { store, snapshot, authorization, evidence, time, command, marker, device, requestMarker, requestId, args,
    run: () => reconciliation.releaseExactActiveMarker(args) };
}

test('single transaction appends two audits and deletes only the exact marker; old originals remain byte-equivalent', async () => {
  const f = fixture(); const before = f.store.dump(); const externalJournal = '{"synthetic":"REPORTED"}';
  const result = await f.run(); assert.equal(result.state, 'RELEASED');
  assert.equal(result.originalStatus, 'UNKNOWN_NO_RETRY'); assert.equal(result.physicalStateVerified, false);
  assert.equal(result.retryAllowed, false); assert.equal(result.requeueAuthorized, false); assert.equal(result.dispatchAuthorized, false);
  assert.equal(f.store.transactions, 1);
  assert.deepEqual(f.store.committed.map(v => [v.action, v.collection]), [
    ['create', 'door_command_reconciliations'], ['create', 'door_command_releases'], ['remove', 'door_commands'],
  ]);
  assert.equal(await f.store.get('door_commands', f.marker._id), null);
  assert.deepEqual(await f.store.get('door_commands', f.command.commandId), f.command);
  assert.deepEqual(await f.store.get('door_commands', f.requestMarker._id), f.requestMarker);
  assert.deepEqual(f.store.dump().unlockRecords, before.unlockRecords);
  assert.equal(externalJournal, '{"synthetic":"REPORTED"}');
  const a = await f.store.get('door_command_reconciliations', result.reconciliationId);
  const r = await f.store.get('door_command_releases', result.releaseId);
  assert.equal(a.conclusion, 'STILL_UNKNOWN'); assert.equal(a.nativeRelation, 'CORRELATED');
  assert.equal(a.evidence.workerStop.mainPID, 0); assert.equal(r.markerRemoved, true);
  assert.equal(JSON.stringify([a, r]).includes('SYNTHETIC_PRIVATE_RESIDENT'), false);
  assert.equal(JSON.stringify([a, r]).includes('tokenHash'), false);
  assert.equal(reconciliation.validateAuditedRelease({ command: f.command, binding: f.device, reconciliation: a, release: r }).ok, true);
});

test('identical concurrent operations are serialized and idempotent; delete/create occur once', async () => {
  const f = fixture(); const results = await Promise.all([f.run(), f.run()]);
  assert.deepEqual(results.map(r => r.state), ['RELEASED', 'ALREADY_RELEASED']);
  assert.equal(f.store.committed.length, 3);
});

test('a repeated completed release preserves a later different command marker', async () => {
  const f = fixture(); await f.run();
  const later = { ...f.marker, commandId: 'synthetic-new-command' };
  await f.store.put('door_commands', f.marker._id, later);
  const result = await f.run(); assert.equal(result.state, 'ALREADY_RELEASED'); assert.equal(result.currentMarkerPreserved, true);
  assert.deepEqual(await f.store.get('door_commands', f.marker._id), later); assert.equal(f.store.committed.length, 3);
});

test('reappearing old marker after audit is blocked and left intact', async () => {
  const f = fixture(); await f.run(); await f.store.put('door_commands', f.marker._id, f.marker);
  await assert.rejects(f.run(), /RELEASED_MARKER_REAPPEARED/);
  assert.deepEqual(await f.store.get('door_commands', f.marker._id), f.marker);
});

for (const [label, mutate] of [
  ['command revision', state => { state.get('door_commands').get(reconciliation.EXPECTED_TARGET.commandId).revision = 5; }],
  ['execution revision', state => { state.get('door_commands').get(reconciliation.EXPECTED_TARGET.commandId).executionRevision = 4; }],
  ['full receipt subStatusCode', state => { state.get('door_commands').get(reconciliation.EXPECTED_TARGET.commandId).receipt.subStatusCode = 'changed'; }],
  ['receipt subStatusCode presence', state => { delete state.get('door_commands').get(reconciliation.EXPECTED_TARGET.commandId).receipt.subStatusCode; }],
  ['binding revision', state => { state.get('devices').get('synthetic-device-document').bindingRevision = 2; }],
  ['active marker command', state => { state.get('door_commands').get(reconciliation.activeMarkerId(reconciliation.EXPECTED_TARGET.deviceId)).commandId = 'another-command'; }],
  ['active marker extra field', state => { state.get('door_commands').get(reconciliation.activeMarkerId(reconciliation.EXPECTED_TARGET.deviceId)).unexpected = true; }],
  ['missing marker', state => { state.get('door_commands').delete(reconciliation.activeMarkerId(reconciliation.EXPECTED_TARGET.deviceId)); }],
]) {
  test(`CAS rejects a raced ${label} without any write`, async () => {
    const f = fixture({ controls: { beforeTransaction: mutate } });
    await assert.rejects(f.run()); assert.deepEqual(f.store.committed, []);
    assert.equal((await f.store.find('door_command_reconciliations', {})).length, 0);
  });
}

for (const [label, mutate] of [
  ['wrong authorization target', f => { f.authorization.target.commandId = 'wrong-command'; }],
  ['missing authorization', f => { f.args.authorization = undefined; }],
  ['operation not granted', f => { f.authorization.granted = false; }],
  ['broader dispatch authorization', f => { f.authorization.dispatchAuthorized = true; }],
  ['missing preservation', f => { f.evidence.preservation.originalJournalPreserved = false; }],
  ['running worker', f => { f.evidence.workerStop.mainPID = 123; }],
  ['nonempty control group', f => { f.evidence.workerStop.controlGroupEmpty = false; }],
  ['inflight unknown', f => { f.evidence.workerStop.inflight = 'UNKNOWN'; }],
  ['wrong worker scope', f => { f.evidence.workerStop.scope.service = 'other.service'; }],
  ['journal pending', f => { f.evidence.workerStop.journalPending = 1; }],
  ['unproved rejection conclusion', f => { f.evidence.nativeDiagnosis.conclusion = 'REJECTION_CONFIRMED'; }],
  ['expired authorization', f => { f.time.now = f.authorization.expiresAt; }],
  ['expired stop evidence', f => { f.time.now = f.evidence.workerStop.expiresAt; }],
  ['future snapshot', f => { f.snapshot.observedAt++; }],
  ['old snapshot', f => { f.snapshot.observedAt -= 300001; }],
  ['malformed receipt field', f => { f.snapshot.command.receipt.subStatusCode = null; }],
  ['unknown receipt field', f => { f.snapshot.command.receipt.newUnknownFlag = true; }],
]) {
  test(`fails closed before transaction for ${label}`, async () => {
    const f = fixture(); mutate(f); await assert.rejects(f.run());
    assert.equal(f.store.transactions, 0); assert.deepEqual(f.store.committed, []);
  });
}

test('receipt omission is preserved exactly and differs from present empty subStatusCode', async () => {
  const f = fixture({ receipt: { outcome: 'UNKNOWN_NO_RETRY', httpStatus: 403 } });
  await f.run(); assert.equal(Object.hasOwn((await f.store.get('door_commands', f.command.commandId)).receipt, 'subStatusCode'), false);
  const g = fixture({ receipt: { outcome: 'UNKNOWN_NO_RETRY', httpStatus: 403 } });
  const changed = clone(g.command); changed.receipt.subStatusCode = '';
  await g.store.put('door_commands', changed.commandId, changed); await assert.rejects(g.run(), /COMMAND_CAS_MISMATCH/);
  assert.equal(g.store.committed.length, 0);
});

for (const failAt of ['door_command_reconciliations', 'door_command_releases', 'remove', 'commit']) {
  test(`failure at ${failAt} rolls back both audits and the marker`, async () => {
    const f = fixture({ controls: { failAt } }); const before = f.store.dump();
    await assert.rejects(f.run()); assert.deepEqual(f.store.dump(), before); assert.deepEqual(f.store.committed, []);
  });
}

test('expiry after deletion aborts the entire transaction', async () => {
  const controls = {}; const f = fixture({ controls }); const before = f.store.dump();
  controls.afterRemove = () => { f.time.now = f.evidence.workerStop.expiresAt; };
  await assert.rejects(f.run(), /WORKER_EVIDENCE_EXPIRED/); assert.deepEqual(f.store.dump(), before);
});

test('a backwards clock after deletion aborts the entire transaction', async () => {
  const controls = {}; const f = fixture({ controls }); const before = f.store.dump();
  controls.afterRemove = () => { f.time.now--; };
  await assert.rejects(f.run(), /CLOCK_ROLLED_BACK/); assert.deepEqual(f.store.dump(), before);
});

test('partial or tampered audit pair cannot turn a missing marker into idempotent success', async () => {
  const f = fixture(); const result = await f.run();
  const record = await f.store.get('door_command_releases', result.releaseId); record.markerRemoved = false;
  await f.store.put('door_command_releases', result.releaseId, record);
  await assert.rejects(f.run(), /EXISTING_AUDIT_CONFLICT/); assert.equal(f.store.committed.length, 3);
  assert.equal(reconciliation.validateAuditedRelease({ command: f.command, binding: f.device,
    reconciliation: await f.store.get('door_command_reconciliations', result.reconciliationId), release: record }).ok, false);
});

test('pure validation rejects changed receipt or asserted physical result, with no getters invoked', async () => {
  const f = fixture(); const ids = await f.run();
  const a = await f.store.get('door_command_reconciliations', ids.reconciliationId);
  const r = await f.store.get('door_command_releases', ids.releaseId);
  const changed = clone(f.command); changed.receipt.subStatusCode = 'different';
  assert.equal(reconciliation.validateAuditedRelease({ command: changed, binding: f.device, reconciliation: a, release: r }).ok, false);
  assert.equal(reconciliation.validateAuditedRelease({ command: f.command, binding: f.device, reconciliation: a, release: { ...r, physicalStateVerified: true } }).ok, false);
  let getters = 0; const bad = clone(a);
  Object.defineProperty(bad, 'authorization', { enumerable: true, get() { getters++; throw Error('must never be read'); } });
  assert.equal(reconciliation.validateAuditedRelease({ command: f.command, binding: f.device, reconciliation: bad, release: r }).ok, false);
  assert.equal(getters, 0);
});

test('pure validation rejects malformed top-level input, top-level getters and cycles without invoking getters', async () => {
  assert.equal(reconciliation.validateAuditedRelease(null).ok, false);
  let getters = 0;
  const bad = {}; Object.defineProperty(bad, 'command', { enumerable: true, get() { getters++; return {}; } });
  assert.equal(reconciliation.validateAuditedRelease(bad).ok, false); assert.equal(getters, 0);
  const f = fixture(); const ids = await f.run();
  const a = await f.store.get('door_command_reconciliations', ids.reconciliationId);
  const r = await f.store.get('door_command_releases', ids.releaseId); r.cycle = r;
  assert.equal(reconciliation.validateAuditedRelease({ command: f.command, binding: f.device, reconciliation: a, release: r }).ok, false);
  let traps = 0;
  const proxy = new Proxy({}, { getPrototypeOf() { traps++; throw Error('must not run'); }, get() { traps++; throw Error('must not run'); } });
  assert.equal(reconciliation.validateAuditedRelease(proxy).ok, false); assert.equal(traps, 0);
});

test('idempotent repeat fails closed on an anomalous current marker without deleting it', async () => {
  const f = fixture(); await f.run();
  const bad = { ...f.marker, commandId: 'different-command', unexpected: true };
  await f.store.put('door_commands', f.marker._id, bad);
  await assert.rejects(f.run(), /CURRENT_MARKER_INVALID/);
  assert.deepEqual(await f.store.get('door_commands', f.marker._id), bad);
  assert.equal(f.store.committed.length, 3);
});

test('one missing existing audit aborts instead of reconstructing a previous release', async () => {
  const controls = {}; const f = fixture({ controls }); const ids = await f.run();
  controls.beforeTransaction = state => { state.get('door_command_releases').delete(ids.releaseId); };
  await assert.rejects(f.run(), /EXISTING_AUDIT_CONFLICT/);
  assert.equal(f.store.committed.length, 3); assert.equal(await f.store.get('door_commands', f.marker._id), null);
});

test('untrusted transaction exceptions expose a fixed code rather than adapter exception details', async () => {
  const f = fixture(); f.args.store = { async transaction() { throw Error('SYNTHETIC_PRIVATE_ADAPTER_DETAIL'); } };
  await assert.rejects(f.run(), error => error.code === 'RECONCILIATION_TRANSACTION_FAILED'
    && !JSON.stringify(error).includes('SYNTHETIC_PRIVATE_ADAPTER_DETAIL') && !error.message.includes('SYNTHETIC_PRIVATE_ADAPTER_DETAIL'));
});

test('old requestId replay still returns old UNKNOWN with no new task or audit, using the actual cloud request service offline', async () => {
  const f = fixture(); await f.run(); const afterRelease = f.store.dump();
  const main = createMain({ store: f.store, cloud: { getWXContext: () => ({ OPENID: f.command.openid, APPID: 'synthetic-app' }) },
    now: () => f.time.now, randomId: () => 'synthetic-new-id-must-not-be-used' });
  const answer = await main({ action: 'request', deviceId: f.command.deviceId, requestId: f.requestId });
  assert.equal(answer.code, 0); assert.equal(answer.data.commandId, f.command.commandId);
  assert.equal(answer.data.status, 'UNKNOWN_NO_RETRY'); assert.equal(answer.data.retryAllowed, false);
  assert.equal(answer.data.physicalStateVerified, false); assert.deepEqual(f.store.dump(), afterRelease);
  assert.equal((await f.store.find('door_commands', { kind: 'command' })).length, 1);
  assert.equal(f.store.committed.length, 3);
});
