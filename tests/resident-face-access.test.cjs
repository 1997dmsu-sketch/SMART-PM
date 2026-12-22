'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { createService } = require('../cloudfunctions/residentFaceAccess/lib/service');
const { createMain } = require('../cloudfunctions/residentFaceAccess');
const { createMemoryStore } = require('../cloudfunctions/residentFaceAccess/lib/store');
const { deviceTarget } = require('../cloudfunctions/residentFaceAccess/lib/access-policy');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the independent network guard');
const baseline = guard.assertLoadTimeClean();
test.after(() => guard.assertNoViolations(baseline, 'resident face tests are pure synthetic'));
const hash = value => createHash('sha256').update(value).digest('hex');
const token = 'SYNTHETIC-FACE-WORKER-TOKEN-NOT-REAL-0001';
const wx = { OPENID: 'o_1', APPID: 'app_1' };
function fixture() {
  const state = { now: 1760000000000 };
  const user = { _id: 'u_1', _openid: 'o_1', wechatAppId: 'app_1', enabled: true, phoneBoundAt: state.now - 10000,
    phone: '10000000001', name: '合成测试', houses: ['h_1'] };
  const device = { _id: 'd_1', deviceId: 'gate_1', platform: 'hikvision', type: 'main', houseId: 'public',
    relayKey: 'r_1', bindingRevision: 1, doorNo: 1, expectedModel: 'DS-K1T671BM', planTemplateNo: '1',
    accessPlanFingerprint: 'a'.repeat(64), timeZoneOffsetMinutes: 480 };
  const lease = { _id: 'l_1', userId: user._id, roomId: 'room_1', houseId: 'h_1', communityId: 'community_1',
    contractId: 'contract_1', contractRevision: 1, status: 'active', qualification: 'signed',
    validFrom: state.now - 1000, validTo: state.now + 86400000, revision: 1 };
  const seed = { users: [user], devices: [device], rooms: [{ _id: 'room_1', houseId: 'h_1', communityId: 'community_1' }],
    resident_leases: [lease], resident_access_heads: [{ _id: 'u_1', userId: 'u_1', revision: 1, leaseIds: ['l_1'] }],
    resident_device_bindings: [{ _id: 'd_1', deviceDocId: 'd_1', deviceId: 'gate_1', schemaVersion: 1,
      enabled: true, revision: 1, scope: 'main', roomId: null, houseId: 'public', communityId: 'community_1', target: deviceTarget(device) }],
    tenancy_contracts: [{ _id: 'contract_1', leaseId: 'l_1', userId: 'u_1', roomId: 'room_1', houseId: 'h_1', communityId: 'community_1',
      revision: 1, status: 'confirmed', qualification: 'signed', validFrom: lease.validFrom, validTo: lease.validTo,
      signedAt: state.now - 2000, evidenceRef: 'synthetic-record' }],
    resident_face_config: [{ _id: 'main', enabled: true, dispatchEnabled: true, revision: 1, storageNamespace: 'synthetic-env.synthetic-bucket', taskTtlMs: 600000, claimTtlMs: 30000 }],
    resident_face_workers: [{ _id: 'worker_1', enabled: true, revision: 1, tokenHash: hash(token), deviceIds: ['gate_1'] }] };
  const store = createMemoryStore(seed);
  let seq = 0;
  const service = createService({ store, now: () => state.now, randomId: () => `claim_${++seq}` });
  const handle = event => service.handle(event, wx);
  const worker = fields => service.handle({ workerId: 'worker_1', token, ...fields });
  const update = async (collection, id, patch) => store.put(collection, id, { ...await store.get(collection, id), ...patch });
  const prepare = () => handle({ action: 'prepare', deviceId: 'gate_1' });
  const queued = async () => {
    const result = await prepare();
    const fileId = `cloud://${result.storageNamespace}/${result.cloudPath}`;
    await handle({ action: 'create', taskId: result.taskId, fileId, consent: true });
    return { ...result, fileId };
  };
  const begun = async ({ consume = true } = {}) => {
    const prepared = await queued();
    const claimed = await worker({ action: 'claim' });
    let answer = await worker({ action: 'begin', taskId: prepared.taskId, claimId: claimed.job.claimId, revision: claimed.job.revision });
    if (consume) answer = await worker({ action: 'consumeExecution', taskId: prepared.taskId, claimId: answer.job.claimId, revision: answer.job.revision });
    return { prepared, claimed, answer };
  };
  return { state, user, device, lease, store, service, handle, worker, update, prepare, queued, begun };
}
test('prepare uses a server lease and file namespace, never grants onsite or biometric verification', async () => {
  const f = fixture(), result = await f.prepare();
  assert.equal(result.status, 'AWAITING_UPLOAD');
  assert.equal(result.validFrom, f.lease.validFrom); assert.equal(result.validTo, f.lease.validTo);
  assert.equal(result.dailyHours, '24x7'); assert.equal(result.siteVerification, 'PENDING');
  assert.equal(result.biometricIdentityVerified, false);
  assert.match(result.cloudPath, /^resident-face\/[a-f0-9]{64}\/f_[a-f0-9]{64}\/portrait.jpg$/);
  assert.deepEqual(await f.prepare(), result);
});
test('client user, house, dates, plan and device secrets are rejected', async () => {
  for (const extra of [{ userId: 'other' }, { validTo: 999 }, { houseId: 'h_1' }, { consent: true }, { password: 'secret' }]) {
    const f = fixture(); await assert.rejects(f.handle({ action: 'prepare', deviceId: 'gate_1', ...extra }), /INVALID_INPUT/);
    assert.equal((await f.store.find('resident_face_tasks', {})).length, 0);
  }
});
test('trusted APPID and canonical OPENID are required, disabled users rejected', async () => {
  const f = fixture();
  await assert.rejects(f.service.handle({ action: 'prepare', deviceId: 'gate_1' }, { ...wx, APPID: 'other' }), /IDENTITY_UNVERIFIED/);
  await assert.rejects(f.service.handle({ action: 'prepare', deviceId: 'gate_1' }, {}), /WX_IDENTITY_REQUIRED/);
  await f.update('users', 'u_1', { disabled: true }); await assert.rejects(f.prepare(), /IDENTITY_UNVERIFIED/);
});
test('public gate does not allow unleased users, old houses-only binding is insufficient', async () => {
  const f = fixture(); await f.update('resident_access_heads', 'u_1', { leaseIds: [] });
  await assert.rejects(f.prepare(), /LEASE_REQUIRED/);
});
test('missing plan proof or device timezone prevents prepare even with valid lease', async () => {
  for (const patch of [{ planTemplateNo: undefined }, { accessPlanFingerprint: 'BAD' }, { timeZoneOffsetMinutes: undefined }]) {
    const f = fixture(); await f.update('devices', 'd_1', patch); await assert.rejects(f.prepare(), /PLAN_BINDING_INVALID/);
  }
});
test('caller cannot submit foreign fileID or decline consent; create retry is idempotent', async () => {
  const f = fixture(), p = await f.prepare();
  await assert.rejects(f.handle({ action: 'create', taskId: p.taskId, consent: false, fileId: 'cloud://bad' }), /CONSENT_OR_FILE_REQUIRED/);
  await assert.rejects(f.handle({ action: 'create', taskId: p.taskId, consent: true, fileId: 'cloud://other/portrait.jpg' }), /FILE_OWNERSHIP_INVALID/);
  const event = { action: 'create', taskId: p.taskId, consent: true, fileId: `cloud://${p.storageNamespace}/${p.cloudPath}` };
  const first = await f.handle(event); assert.equal(first.status, 'QUEUED'); assert.deepEqual(await f.handle(event), first);
  assert.equal((await f.store.find('resident_face_tasks', {})).length, 1);
});
test('another valid identity cannot inspect or create a tenant face task', async () => {
  const f = fixture(), p = await f.prepare();
  await f.store.put('users', 'u_2', { ...f.user, _id: 'u_2', _openid: 'o_2' });
  await assert.rejects(f.service.handle({ action: 'get', taskId: p.taskId }, { APPID: 'app_1', OPENID: 'o_2' }), /TASK_FORBIDDEN/);
});
test('worker is explicitly configured; bad token and dispatch=false perform no claim', async () => {
  const f = fixture(); await f.queued();
  await assert.rejects(f.worker({ action: 'claim', token: 'X'.repeat(40) }), /WORKER_UNAUTHORIZED/);
  await f.update('resident_face_config', 'main', { dispatchEnabled: false });
  await assert.rejects(f.worker({ action: 'claim' }), /FACE_DISPATCH_DISABLED/);
  assert.equal((await f.store.find('resident_face_tasks', {}))[0].status, 'QUEUED');
});
test('concurrent claims yield exactly one job', async () => {
  const f = fixture(); await f.queued();
  const results = await Promise.all([f.worker({ action: 'claim' }), f.worker({ action: 'claim' })]);
  assert.equal(results.filter(x => x.job).length, 1);
});
test('revocation before begin invalidates the claim and never produces an execution job', async () => {
  const f = fixture(), p = await f.queued(), c = await f.worker({ action: 'claim' });
  await f.update('resident_leases', 'l_1', { status: 'revoked', revision: 2 });
  const answer = await f.worker({ action: 'begin', taskId: p.taskId, claimId: c.job.claimId, revision: c.job.revision });
  assert.equal(answer.denied, 'AUTHORIZATION_CHANGED'); assert.equal(answer.task.status, 'INVALIDATED'); assert.equal(answer.job, undefined);
});
test('begin is once-only; UNKNOWN receipt is terminal and cannot requeue', async () => {
  const f = fixture(), { answer, claimed } = await f.begun(), j = answer.job;
  await assert.rejects(f.worker({ action: 'begin', taskId: j.taskId, claimId: j.claimId, revision: claimed.job.revision }), /CLAIM_MISMATCH/);
  const event = { action: 'report', taskId: j.taskId, claimId: j.claimId, revision: j.revision, executionPermitId: j.executionPermitId, outcome: 'UNKNOWN_NO_RETRY' };
  const result = await f.worker(event); assert.equal(result.status, 'UNKNOWN_NO_RETRY');
  assert.deepEqual(await f.worker(event), result); assert.deepEqual(await f.worker({ action: 'claim' }), { job: null });
});
test('exclusive lease end prevents new prepare, and upload at task expiry never queues', async () => {
  const f = fixture(); f.state.now = f.lease.validTo; await assert.rejects(f.prepare(), /LEASE_REQUIRED/);
  const g = fixture(), p = await g.prepare(); g.state.now += 600000;
  const row = await g.handle({ action: 'create', taskId: p.taskId, fileId: `cloud://${p.storageNamespace}/${p.cloudPath}`, consent: true });
  assert.equal(row.status, 'EXPIRED');
});
test('revoked after begin preserves confirmed API receipt and creates pending cleanup, not removal success', async () => {
  const f = fixture(), { answer } = await f.begun(), j = answer.job;
  await f.update('resident_leases', 'l_1', { status: 'revoked', revision: 2 });
  const result = await f.worker({ action: 'report', taskId: j.taskId, claimId: j.claimId, revision: j.revision, executionPermitId: j.executionPermitId, outcome: 'DEVICE_ENROLLMENT_CONFIRMED' });
  assert.equal(result.deviceRegistrationConfirmed, true); assert.equal(result.siteVerification, 'PENDING');
  assert.equal(result.revocationRequested, true); assert.equal(result.biometricIdentityVerified, false);
  const cleanup = await f.store.find('resident_face_cleanup', {}); assert.equal(cleanup.length, 1); assert.equal(cleanup[0].status, 'PENDING_EXTERNAL');
});
test('enrollment report persists the selected face library into the task so cleanup targets the exact old generation', async () => {
  const f = fixture(), { answer } = await f.begun(), j = answer.job;
  const result = await f.worker({ action: 'report', taskId: j.taskId, claimId: j.claimId, revision: j.revision,
    executionPermitId: j.executionPermitId, outcome: 'DEVICE_ENROLLMENT_CONFIRMED', FDID: 'FD_01', faceLibType: 'blackFD' });
  assert.equal(result.deviceRegistrationConfirmed, true);
  const task = await f.store.get('resident_face_tasks', j.taskId);
  assert.equal(task.device.FDID, 'FD_01'); assert.equal(task.device.faceLibType, 'blackFD');
  // Half-supplied or malformed library identifiers are rejected before persistence.
  const g = fixture(); const { answer: gb } = await g.begun(); const gj = gb.job;
  await assert.rejects(g.worker({ action: 'report', taskId: gj.taskId, claimId: gj.claimId, revision: gj.revision,
    executionPermitId: gj.executionPermitId, outcome: 'DEVICE_ENROLLMENT_CONFIRMED', FDID: 'FD_01' }), /INVALID_INPUT/);
  await assert.rejects(g.worker({ action: 'report', taskId: gj.taskId, claimId: gj.claimId, revision: gj.revision,
    executionPermitId: gj.executionPermitId, outcome: 'DEVICE_ENROLLMENT_CONFIRMED', FDID: '../bad', faceLibType: 'blackFD' }), /INVALID_INPUT/);
  // prepareCleanup snapshots the library so the deletion bridge can address the old generation.
  await f.store.put('resident_access_outbox', 'outbox_1', { kind: 'resident-access-revocation', status: 'PENDING_EXTERNAL',
    userId: 'u_1', leaseId: 'l_1', revokedGrantRevision: 1, actions: ['face-revoke'] });
  await f.worker({ action: 'prepareCleanup', outboxId: 'outbox_1', taskId: j.taskId });
  const cleaned = (await f.store.find('resident_face_cleanup', {}))[0];
  assert.equal(cleaned.deviceSnapshot.FDID, 'FD_01'); assert.equal(cleaned.deviceSnapshot.faceLibType, 'blackFD');
});
test('model outbox bridge is idempotent and keeps original external cleanup pending', async () => {
  const f = fixture(), p = await f.queued();
  await f.store.put('resident_access_outbox', 'outbox_1', { kind: 'resident-access-revocation', status: 'PENDING_EXTERNAL',
    userId: 'u_1', leaseId: 'l_1', revokedGrantRevision: 1, actions: ['face-revoke', 'lock-password-revoke'] });
  const event = { action: 'prepareCleanup', outboxId: 'outbox_1', taskId: p.taskId };
  const result = await f.worker(event); assert.equal(result.status, 'PENDING_EXTERNAL'); assert.equal(result.externalRemovalVerified, false);
  assert.deepEqual(await f.worker(event), result); assert.equal((await f.store.get('resident_access_outbox', 'outbox_1')).status, 'PENDING_EXTERNAL');
  assert.equal((await f.store.get('resident_face_tasks', p.taskId)).status, 'INVALIDATED');
});
test('public error sanitization never leaks internal exception text', async () => {
  const main = createMain({ store: { get() { throw Error('SYNTHETIC_SECRET'); }, find() { throw Error('SYNTHETIC_SECRET'); }, transaction() {} }, cloud: { getWXContext: () => wx } });
  const answer = await main({ action: 'prepare', deviceId: 'gate_1' }); assert.equal(answer.code, 'FACE_SERVICE_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(answer), /SYNTHETIC_SECRET/);
});
test('bridge converts UTC to confirmed device local time and conservatively bounds inclusive seconds', async () => {
  const { buildEnrollmentInput } = await import(pathToFileURL(path.resolve(__dirname, '../tools/resident-face-access/bridge.mjs')).href);
  const f = fixture(), { answer } = await f.begun(), j = answer.job;
  const local = { ...j.device, allowDeviceOperations: true };
  const input = buildEnrollmentInput(j, local, f.state.now);
  assert.equal(input.mode, 'device'); assert.equal(input.validityMode, 'fixed');
  assert.equal(input.validFrom, new Date(Math.ceil(j.grant.validFrom / 1000) * 1000 + 480 * 60000).toISOString().slice(0, 19));
  assert.equal(input.validTo, new Date(Math.floor((j.grant.validTo - 1) / 1000) * 1000 + 480 * 60000).toISOString().slice(0, 19));
  assert.throws(() => buildEnrollmentInput(j, { ...local, timeZoneOffsetMinutes: undefined }, f.state.now), /FACE_LOCAL_BINDING_MISMATCH/);
  assert.throws(() => buildEnrollmentInput(j, { ...local, allowDeviceOperations: false }, f.state.now), /FACE_EXECUTION_UNAUTHORIZED/);
});
test('bridge rechecks, consumes once and calls the existing adapter signature with in-memory photo', async () => {
  const { createResidentFaceBridge } = await import(pathToFileURL(path.resolve(__dirname, '../tools/resident-face-access/bridge.mjs')).href);
  const f = fixture(), { answer } = await f.begun({ consume: false }), j = answer.job; let calls = 0;
  const photo = Buffer.from('synthetic-not-a-real-photo');
  const bridge = createResidentFaceBridge({ local: { ...j.device, allowDeviceOperations: true }, now: () => f.state.now,
    consumeExecution: job => f.worker({ action: 'consumeExecution', taskId: job.taskId, claimId: job.claimId, revision: job.revision }),
    verifyExecution: job => f.worker({ action: 'verifyExecution', taskId: job.taskId, claimId: job.claimId, revision: job.revision, executionPermitId: job.executionPermitId }),
    runner: async (input, deps) => { calls++; assert.equal(input.validityMode, 'fixed'); assert.equal(deps.photoBuffer, photo); assert.equal(typeof deps.createService, 'function'); return { exitCode: 0, output: { siteVerification: 'PENDING' } }; } });
  assert.equal((await bridge.executeOnce(j, photo)).output.siteVerification, 'PENDING');
  await assert.rejects(bridge.executeOnce(j, photo), /FACE_EXECUTION_CONSUMED/); assert.equal(calls, 1);
});
test('recreated bridge cannot consume an already consumed server execution', async () => {
  const { createResidentFaceBridge } = await import(pathToFileURL(path.resolve(__dirname, '../tools/resident-face-access/bridge.mjs')).href);
  const f = fixture(), { answer } = await f.begun({ consume: false }), j = answer.job; let calls = 0;
  const options = { local: { ...j.device, allowDeviceOperations: true }, now: () => f.state.now,
    consumeExecution: job => f.worker({ action: 'consumeExecution', taskId: job.taskId, claimId: job.claimId, revision: job.revision }),
    verifyExecution: job => f.worker({ action: 'verifyExecution', taskId: job.taskId, claimId: job.claimId, revision: job.revision, executionPermitId: job.executionPermitId }),
    runner: async () => { calls++; return { exitCode: 0 }; } };
  await createResidentFaceBridge(options).executeOnce(j, Buffer.from('synthetic'));
  await assert.rejects(createResidentFaceBridge(options).executeOnce(j, Buffer.from('synthetic')), /EXECUTION_ALREADY_CONSUMED/);
  assert.equal(calls, 1);
});
test('per-device-request guard prevents mutation after revocation between steps', async () => {
  const { guardDeviceClient } = await import(pathToFileURL(path.resolve(__dirname, '../tools/resident-face-access/bridge.mjs')).href);
  const f = fixture(), { answer } = await f.begun(), j = answer.job; const calls = [];
  const client = guardDeviceClient({ request: async request => { calls.push(request); return { status: 200 }; }, close() {} }, async () => {
    const result = await f.worker({ action: 'verifyExecution', taskId: j.taskId, claimId: j.claimId, revision: j.revision, executionPermitId: j.executionPermitId });
    if (!result.job) throw Error('FACE_EXECUTION_CHANGED');
  });
  await client.request({ method: 'POST', path: '/synthetic-person' });
  await f.update('resident_leases', 'l_1', { status: 'revoked', revision: 2 });
  await assert.rejects(client.request({ method: 'PUT', path: '/synthetic-face' }), /FACE_EXECUTION_CHANGED/);
  assert.equal(calls.length, 1);
  assert.equal((await f.store.get('resident_face_tasks', j.taskId)).status, 'UNKNOWN_NO_RETRY');
});
test('old-revision cleanup cannot target a newly confirmed face generation', async () => {
  const f = fixture(), old = await f.prepare();
  await f.update('resident_leases', 'l_1', { revision: 2, contractRevision: 2 });
  await f.update('tenancy_contracts', 'contract_1', { revision: 2 });
  await f.update('resident_access_heads', 'u_1', { revision: 2 });
  const current = await f.prepare();
  assert.notEqual(old.taskId, current.taskId);
  const oldTask = await f.store.get('resident_face_tasks', old.taskId), newTask = await f.store.get('resident_face_tasks', current.taskId);
  assert.notEqual(oldTask.employeeNo, newTask.employeeNo);
  await f.store.put('resident_access_outbox', 'outbox_old', { kind: 'resident-access-revocation', status: 'PENDING_EXTERNAL',
    userId: 'u_1', leaseId: 'l_1', revokedGrantRevision: 1, actions: ['face-revoke'] });
  await assert.rejects(f.worker({ action: 'prepareCleanup', taskId: current.taskId, outboxId: 'outbox_old' }), /CLEANUP_SOURCE_INVALID/);
  const result = await f.worker({ action: 'prepareCleanup', taskId: old.taskId, outboxId: 'outbox_old' });
  assert.equal(result.status, 'PENDING_EXTERNAL');
});
test('old-device-binding outbox only targets the old face generation and retains its target snapshot', async () => {
  const f = fixture(), old = await f.prepare();
  await f.update('resident_device_bindings', 'd_1', { revision: 2 });
  const current = await f.prepare();
  await f.store.put('resident_access_outbox', 'outbox_device', { kind: 'resident-device-revocation', status: 'PENDING_EXTERNAL',
    deviceDocId: 'd_1', deviceId: 'gate_1', revokedBindingRevision: 1, actions: ['face-revoke'] });
  await assert.rejects(f.worker({ action: 'prepareCleanup', taskId: current.taskId, outboxId: 'outbox_device' }), /CLEANUP_SOURCE_INVALID/);
  const result = await f.worker({ action: 'prepareCleanup', taskId: old.taskId, outboxId: 'outbox_device' });
  const cleanup = await f.store.get('resident_face_cleanup', result.cleanupId);
  assert.equal(cleanup.revokedBindingRevision, 1); assert.deepEqual(cleanup.deviceSnapshot, (await f.store.get('resident_face_tasks', old.taskId)).device);
  assert.equal(cleanup.status, 'PENDING_EXTERNAL');
});

async function preparedCleanup(f, outboxId = 'outbox_1') {
  const p = await f.queued();
  await f.store.put('resident_access_outbox', outboxId, { kind: 'resident-access-revocation', status: 'PENDING_EXTERNAL',
    userId: 'u_1', leaseId: 'l_1', revokedGrantRevision: 1, actions: ['face-revoke', 'lock-password-revoke'] });
  const prepared = await f.worker({ action: 'prepareCleanup', outboxId, taskId: p.taskId });
  return { taskId: p.taskId, cleanupId: prepared.cleanupId, outboxId };
}
test('reportCleanup records device-confirmed removal only from an explicit removed receipt', async () => {
  const f = fixture(), { taskId, cleanupId, outboxId } = await preparedCleanup(f);
  const result = await f.worker({ action: 'reportCleanup', outboxId, taskId, cleanupId, removed: true });
  assert.equal(result.status, 'DEVICE_REMOVAL_CONFIRMED');
  assert.equal(result.externalRemovalVerified, true);
  const cleanup = await f.store.get('resident_face_cleanup', cleanupId);
  assert.equal(cleanup.status, 'DEVICE_REMOVAL_CONFIRMED');
  assert.equal(cleanup.externalRemovalVerified, true);
  assert.ok(Number.isSafeInteger(cleanup.removalConfirmedAt));
  // Face-removal proof stays scoped: the generic outbox is not globally flipped.
  assert.equal((await f.store.get('resident_access_outbox', outboxId)).status, 'PENDING_EXTERNAL');
});
test('reportCleanup keeps removal unverified on false and unknown receipts', async () => {
  for (const [removed, expectedStatus] of [[false, 'PENDING_EXTERNAL'], ['unknown', 'DEVICE_REMOVAL_UNKNOWN']]) {
    const f = fixture(), { taskId, cleanupId, outboxId } = await preparedCleanup(f);
    const result = await f.worker({ action: 'reportCleanup', outboxId, taskId, cleanupId, removed });
    assert.equal(result.externalRemovalVerified, false);
    assert.equal(result.status, expectedStatus);
    const cleanup = await f.store.get('resident_face_cleanup', cleanupId);
    assert.notEqual(cleanup.externalRemovalVerified, true, 'externalRemovalVerified never true without removed:true');
    assert.equal(cleanup.status, expectedStatus);
    assert.equal(cleanup.removalConfirmedAt, undefined);
  }
});
test('reportCleanup fails closed on a duplicate or conflicting receipt', async () => {
  const f = fixture(), { taskId, cleanupId, outboxId } = await preparedCleanup(f);
  await f.worker({ action: 'reportCleanup', outboxId, taskId, cleanupId, removed: true });
  await assert.rejects(f.worker({ action: 'reportCleanup', outboxId, taskId, cleanupId, removed: true }), /CLEANUP_STATE_INVALID/);
  await assert.rejects(f.worker({ action: 'reportCleanup', outboxId, taskId, cleanupId, removed: false }), /CLEANUP_STATE_INVALID/);
  // A receipt for a different task or outbox never touches this cleanup record.
  const g = fixture(), other = await preparedCleanup(g, 'outbox_2');
  await assert.rejects(f.worker({ action: 'reportCleanup', outboxId: other.outboxId, taskId: other.taskId, cleanupId, removed: true }), /CLEANUP_STATE_INVALID/);
  await assert.rejects(f.worker({ action: 'reportCleanup', outboxId, taskId, cleanupId: 'c_unknown', removed: true }), /CLEANUP_STATE_INVALID/);
});
test('reportCleanup rejects a worker whose allowlist does not cover the cleanup device', async () => {
  const f = fixture(), { taskId, cleanupId, outboxId } = await preparedCleanup(f);
  await f.update('resident_face_workers', 'worker_1', { deviceIds: ['gate_2'] });
  await assert.rejects(f.worker({ action: 'reportCleanup', outboxId, taskId, cleanupId, removed: true }), /CLEANUP_STATE_INVALID/);
  await f.update('resident_face_workers', 'worker_1', { deviceIds: ['gate_1'] });
  await assert.rejects(f.worker({ action: 'reportCleanup', outboxId, taskId, cleanupId, removed: true, token: 'X'.repeat(40) }), /WORKER_UNAUTHORIZED/);
});
test('cleanup bridge builds the generation-scoped identifier, deletes once, and fails closed without it', async () => {
  const { buildCleanupPerson, executeCleanupOnce } = await import(pathToFileURL(path.resolve(__dirname, '../tools/resident-face-access/bridge.mjs')).href);
  const cleanup = { cleanupId: 'c_synthetic_cleanup_delete', employeeNo: 'R_OLD_GENERATION',
    deviceSnapshot: { FDID: 'OLD_FD_01', faceLibType: 'blackFD', deviceId: 'gate_1' } };
  assert.deepEqual(buildCleanupPerson(cleanup), { employeeNo: 'R_OLD_GENERATION', FDID: 'OLD_FD_01', faceLibType: 'blackFD' });
  assert.throws(() => buildCleanupPerson({ ...cleanup, deviceSnapshot: { deviceId: 'gate_1' } }), /FACE_CLEANUP_IDENTIFIER_MISSING/);
  const deleted = [];
  const receipt = await executeCleanupOnce({
    cleanup, local: { allowDeviceOperations: true },
    consumeCleanup: async () => {}, verifyExecution: async () => {},
    provider: { async deleteFace(person) { deleted.push(person); return { removed: true }; } },
  });
  assert.deepEqual(receipt, { removed: true });
  assert.deepEqual(deleted, [{ employeeNo: 'R_OLD_GENERATION', FDID: 'OLD_FD_01', faceLibType: 'blackFD' }]);
  await assert.rejects(executeCleanupOnce({
    cleanup, local: { allowDeviceOperations: true },
    consumeCleanup: async () => {}, verifyExecution: async () => {},
    provider: { async deleteFace() { return { removed: true }; } },
  }), /FACE_CLEANUP_CONSUMED/);
});

async function syntheticHttp(t, { pinMismatch = false, challenge = false, beforeHttpSend, timeoutMs = 5000, realPlumbing = false } = {}) {
  const https = require('node:https'), tls = require('node:tls');
  const { EventEmitter } = require('node:events');
  const { syncBuiltinESMExports } = require('node:module');
  const { X509Certificate } = require('node:crypto');
  const { HikvisionClient } = await import(pathToFileURL(path.resolve(__dirname, '../admin-web/lib/hikvision-client.mjs')).href);
  const { SYNTHETIC_CERT, SYNTHETIC_OTHER_CERT } = await import(pathToFileURL(path.resolve(__dirname, '../admin-web/tests/fixtures/hikvision-synthetic-certificates.mjs')).href);
  const savedHttps = Object.getOwnPropertyDescriptor(https, 'request'), savedTls = Object.getOwnPropertyDescriptor(tls, 'connect');
  const state = { connections: 0, serialized: [], bytes: 0, sockets: [], tlsOptions: [], originalForwarded: 0 };
  Object.defineProperty(tls, 'connect', { ...savedTls, value(options) {
    state.connections++;
    state.tlsOptions.push({ rejectUnauthorized: options.rejectUnauthorized, checkServerIdentity: options.checkServerIdentity === tls.checkServerIdentity });
    let socket;
    if (realPlumbing) {
      const { Duplex } = require('node:stream');
      const chunks = []; let answered = false;
      socket = new Duplex({ read() {}, write(chunk, encoding, callback) {
        const bytes = Buffer.from(chunk); chunks.push(bytes); state.bytes += bytes.length; callback();
        const all = Buffer.concat(chunks), split = all.indexOf('\r\n\r\n');
        if (answered || split < 0) return;
        const headers = all.subarray(0, split).toString('ascii');
        const length = Number(/content-length:\s*(\d+)/i.exec(headers)?.[1] || 0);
        if (all.length < split + 4 + length) return;
        answered = true;
        state.serialized.push({ authorization: /\r\nauthorization:/i.test(`\r\n${headers}`), body: all.subarray(split + 4, split + 4 + length) });
        const challenged = challenge && state.serialized.length === 1;
        const response = `HTTP/1.1 ${challenged ? '401 Unauthorized' : '200 OK'}\r\nContent-Length: 2\r\nConnection: close\r\n${challenged ? 'WWW-Authenticate: Digest realm="synthetic", nonce="synthetic", qop="auth"\r\n' : ''}\r\n{}`;
        queueMicrotask(() => { if (!socket.destroyed) { socket.push(Buffer.from(response)); socket.push(null); } });
      } });
      socket.connecting = false; socket.encrypted = true; socket.authorized = true;
      socket.setNoDelay = socket.setKeepAlive = socket.ref = socket.unref = () => socket;
    } else { socket = new EventEmitter(); socket.destroyed = false; socket.destroy = () => { if (!socket.destroyed) { socket.destroyed = true; socket.emit('close'); } }; }
    socket.setTimeout = () => socket;
    socket.getPeerCertificate = () => ({ raw: new X509Certificate(pinMismatch ? SYNTHETIC_OTHER_CERT : SYNTHETIC_CERT).raw });
    state.sockets.push(socket);
    queueMicrotask(() => { if (!socket.destroyed) socket.emit('secureConnect'); });
    return socket;
  } });
  Object.defineProperty(https, 'request', { ...savedHttps, value(options, callback) {
    if (realPlumbing) {
      // Public Node HTTP constructor + actual Agent queue/serialization/parser,
      // with a fake TLS Duplex only. No original socket/network target executes.
      return new (require('node:http').ClientRequest)({ ...options, _defaultAgent: https.globalAgent }, callback);
    }
    const req = new EventEmitter(); req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };
    req.end = body => options.agent.createConnection({ timeout: options.timeout }, (error, socket) => {
      if (error) { if (!req.destroyed) req.emit('error', error); return; }
      if (req.destroyed || socket.destroyed) return;
      const bytes = Buffer.from(body || '');
      // This is the simulated HTTP serialization boundary; no original target is called.
      state.serialized.push({ authorization: !!options.headers.Authorization, body: Buffer.from(bytes) });
      state.bytes += Buffer.byteLength(JSON.stringify(options.headers)) + bytes.length;
      const response = new EventEmitter(); response.destroy = () => {};
      response.statusCode = challenge && state.serialized.length === 1 ? 401 : 200;
      response.headers = response.statusCode === 401 ? { 'www-authenticate': 'Digest realm="synthetic", nonce="synthetic", qop="auth"' } : {};
      callback(response);
      queueMicrotask(() => { response.emit('data', Buffer.from('{}')); response.emit('end'); socket.destroy(); });
    });
    return req;
  } });
  syncBuiltinESMExports();
  const client = new HikvisionClient({ origin: 'https://synthetic.invalid', username: 'synthetic-user', password: 'synthetic-password',
    certificate: Buffer.from(SYNTHETIC_CERT), developmentTls: false, timeoutMs, beforeHttpSend });
  t.after(() => {
    client.close();
    Object.defineProperty(https, 'request', savedHttps); Object.defineProperty(tls, 'connect', savedTls); syncBuiltinESMExports();
    assert.equal(https.request, savedHttps.value); assert.equal(tls.connect, savedTls.value);
    assert.equal(state.originalForwarded, 0);
  });
  return { client, state };
}

test('pin-before-send hook denies initial request with zero serialized HTTP bytes', async t => {
  let checks = 0;
  const { client, state } = await syntheticHttp(t, { beforeHttpSend: async () => { checks++; throw Error('SYNTHETIC_DENY'); } });
  await assert.rejects(client.request({ method: 'PUT', path: '/synthetic', body: 'synthetic-body' }), { code: 'HIKVISION_AUTHORIZATION' });
  assert.equal(checks, 1); assert.equal(state.serialized.length, 0); assert.equal(state.bytes, 0);
});
test('revocation/expiry during Digest401 prevents all authenticated resend bytes', async t => {
  let checks = 0;
  const { client, state } = await syntheticHttp(t, { challenge: true, beforeHttpSend: async () => { if (++checks > 1) throw Error('SYNTHETIC_EXPIRED'); } });
  await assert.rejects(client.request({ method: 'PUT', path: '/synthetic', body: 'synthetic-body' }), { code: 'HIKVISION_AUTHORIZATION' });
  assert.equal(checks, 2); assert.equal(state.connections, 2);
  assert.equal(state.serialized.length, 1); assert.equal(state.serialized[0].authorization, false);
  assert.equal(state.serialized.filter(row => row.authorization).length, 0);
});
test('valid hook runs on both Digest sends without weakening strict-TLS option or pin', async t => {
  let checks = 0;
  const { client, state } = await syntheticHttp(t, { challenge: true, beforeHttpSend: async () => { checks++; } });
  assert.equal((await client.request({ method: 'PUT', path: '/synthetic', body: 'synthetic-body' })).status, 200);
  assert.equal(checks, 2); assert.deepEqual(state.serialized.map(row => row.authorization), [false, true]);
  assert.deepEqual(state.serialized.map(row => row.body.toString()), ['synthetic-body', 'synthetic-body']);
  assert.ok(state.tlsOptions.every(value => value.rejectUnauthorized === true && value.checkServerIdentity === true));
});
test('mismatched pin never calls authorization hook and produces zero HTTP bytes', async t => {
  let checks = 0;
  const { client, state } = await syntheticHttp(t, { pinMismatch: true, beforeHttpSend: async () => { checks++; } });
  await assert.rejects(client.request({ method: 'PUT', path: '/synthetic', body: 'synthetic-body' }), { code: 'HIKVISION_TLS_PIN' });
  assert.equal(checks, 0); assert.equal(state.serialized.length, 0); assert.equal(state.bytes, 0);
});
test('async hook cannot release socket after total request deadline', async t => {
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  const { client, state } = await syntheticHttp(t, { timeoutMs: 10, beforeHttpSend: () => ready });
  await assert.rejects(client.request({ method: 'PUT', path: '/synthetic', body: 'synthetic-body' }), { code: 'HIKVISION_TIMEOUT' });
  release(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.serialized.length, 0); assert.equal(state.bytes, 0);
});
test('actual Node Agent/parser under fake TLS invokes fresh authorization for Digest resend', async t => {
  let checks = 0;
  const { client, state } = await syntheticHttp(t, { realPlumbing: true, challenge: true,
    beforeHttpSend: async () => { if (++checks > 1) throw Error('SYNTHETIC_REVOKED'); } });
  await assert.rejects(client.request({ method: 'PUT', path: '/synthetic', body: 'synthetic-body' }), { code: 'HIKVISION_AUTHORIZATION' });
  assert.equal(checks, 2); assert.equal(state.connections, 2);
  assert.equal(state.serialized.length, 1); assert.equal(state.serialized[0].authorization, false);
  assert.ok(state.tlsOptions.every(value => value.rejectUnauthorized === true && value.checkServerIdentity === true));
});
test('concurrent guarded requests each use a fresh Agent and denied send has zero HTTP bytes', async t => {
  let checks = 0;
  const { client, state } = await syntheticHttp(t, { realPlumbing: true,
    beforeHttpSend: async () => { if (++checks > 1) throw Error('SYNTHETIC_REVOKED'); } });
  const result = await Promise.allSettled([
    client.request({ method: 'PUT', path: '/synthetic-one', body: 'one' }),
    client.request({ method: 'PUT', path: '/synthetic-two', body: 'two' }),
  ]);
  assert.equal(result.filter(value => value.status === 'fulfilled').length, 1);
  assert.equal(result.filter(value => value.status === 'rejected' && value.reason.code === 'HIKVISION_AUTHORIZATION').length, 1);
  assert.equal(checks, 2); assert.equal(state.connections, 2);
  assert.deepEqual(state.serialized.map(value => value.body.toString()), ['one']);
});

const gwIndex = '12345678-1234-1234-1234-123456789012';
async function gatewayCase(options = {}) {
  const { createWorker } = await import('../tools/resident-face-access/worker.mjs');
  const { gateway } = await import('../tools/resident-face-access/gateway.mjs');
  const f = fixture(), calls = [], downloaded = [];
  const local = { ...f.device, devIndex:gwIndex, registrationId:'testgate', faceLibType:'staticFD', libraryVerified:true, workerId:'worker_1',
    storageNamespace:'synthetic-env.synthetic-bucket', allowDeviceOperations:true, privacyChecksConfirmed:true,
    enrollmentEnabled:true };
  let person, face = false, deleting = false;
  const success = { statusCode:1, subStatusCode:'ok', statusString:'OK' };
  const json = data => ({ status:200, body:Buffer.from(JSON.stringify(data)) });
  const transport = { close() {}, async request({ method, path, body }) {
    calls.push(path);
    if (path.includes('/deviceList?')) return json({ SearchResult:{ totalMatches:1,numOfMatches:1, MatchList:[{Device:{
      devIndex:gwIndex, devMode:f.device.expectedModel, devStatus:'online', activeStatus:true, devType:'AccessControl',
      protocolType:'ehomeV5', EhomeParams:{EhomeID:options.other ? 'other' : local.registrationId}
    }}] } });
    assert.ok(path.endsWith('?format=json&devIndex='+gwIndex));
    if (path.includes('/UserRightPlanTemplate/')) return json({UserRightPlanTemplate:{
      enable:true, templateName:'synthetic', weekPlanNo:1, holidayGroupNo:'' }});
    if (path.includes('/UserRightWeekPlanCfg/')) return json({UserRightWeekPlanCfg:{enable:true,
      WeekPlanCfg:['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'].map(week => ({
        week,id:1,enable:true,TimeSegment:{beginTime:'00:00:00',endTime:'23:59:59'} })) }});
    if (path.includes('/UserInfo/Search?')) {
      const { searchID, EmployeeNoList } = JSON.parse(body).UserInfoSearchCond;
      if (person) assert.equal(EmployeeNoList[0].employeeNo, person.employeeNo);
      return json({UserInfoSearch:{ searchID, responseStatusStrg:person?'OK':'NO MATCH',
        totalMatches:+!!person,numOfMatches:+!!person,UserInfo:person?[{...person,numOfCard:options.card?1:0,numOfFP:0,numOfFace:+face}]:[] }});
    }
    if (path.includes('/FDSearch?')) return json({ responseStatusStrg:face?'OK':'NO MATCH',totalMatches:+face,
      numOfMatches:+face,MatchList:face?[{FPID:person.employeeNo}]:[] });
    if (path.includes('/UserInfo/Record?')) {
      [person] = JSON.parse(body).UserInfo;
      assert.equal(person.Valid.enable,true);
      assert.equal(person.doorRight,'1');
      if (options.revoke) await f.update('resident_leases','l_1',{status:'ended',revision:2});
      return json({UserInfoOutList:{UserInfoOut:[{ ...success,employeeNo:person.employeeNo,
        subStatusCode:options.risk?'riskPassword':'ok' }]}});
    }
    if (path.includes('/FaceDataRecord?')) {
      assert.ok(body.includes('name="FaceDataRecord"') && body.includes('name="FaceImage"')
        && body.includes(person.employeeNo) && body.includes(Buffer.from([255,216,255])));
      face = true;
      if (options.lost) throw Error('LOST');
      return json(success);
    }
    if (path.includes('/UserInfoDetail/Delete?')) {
      assert.equal(method,'PUT');
      assert.deepEqual(JSON.parse(body),{UserInfoDetail:{mode:'byEmployeeNo',EmployeeNoList:[{employeeNo:person.employeeNo}]}});
      deleting = true;
      return json(success);
    }
    if (path.includes('/DeleteProcess?') && deleting) {
      if (options.processing) { options.processing=false; return json({UserInfoDetailDeleteProcess:{status:'processing'}}); }
      if (!options.keep) { person=null; face=false; }
      return json({UserInfoDetailDeleteProcess:{status:'success'}});
    }
    throw Error('UNEXPECTED');
  }};
  local.accessPlanFingerprint = await gateway(local,async()=>{},transport).inspect();
  Object.assign(f.device,{devIndex:gwIndex,registrationId:local.registrationId,gatewayFaceLibType:local.faceLibType,accessPlanFingerprint:local.accessPlanFingerprint});
  await f.update('devices','d_1',f.device);
  await f.update('resident_device_bindings','d_1',{target:deviceTarget(f.device)});
  await f.update('resident_face_workers','worker_1',{gatewayIndex:gwIndex});
  await f.update('resident_face_config','main',{gatewayRemovalEnabled:true});
  const queued = await f.queued();
  const main = createMain({cloud:{getWXContext:()=>({})}, store:f.store, now:()=>f.state.now});
  const app = { async callFunction({name,data}) {
    assert.equal(name,'residentFaceAccess');
    return {result:await main(data)};
  }, async downloadFile({fileID}) {
    assert.equal(fileID,queued.fileId);
    const b=Buffer.from([255,216,255,0,0,0,0,0,0,0,255,217]);
    if (options.bad) b[0]=0;
    downloaded.push(b);
    return {fileContent:b};
  }};
  calls.length=0;
  const worker = () => createWorker({local,app,token,transport,now:()=>f.state.now});
  return { ...f, worker, calls, downloaded, local, current:()=>f.store.get('resident_face_tasks',queued.taskId) };
}

test('Gateway lease enrollment, concurrent claim, expired generation cleanup and no repeated delete', async()=>{
  const f=await gatewayCase({processing:true});
  const ticks=await Promise.all([f.worker().tick(),f.worker().tick()]);
  assert.deepEqual(ticks.sort(),['DEVICE_ENROLLMENT_CONFIRMED','IDLE']);
  assert.equal(f.downloaded.length,1);
  assert.ok(f.downloaded[0].every(b=>b===0));
  assert.equal((await f.current()).receipt,'DEVICE_ENROLLMENT_CONFIRMED');
  f.state.now=f.lease.validTo;
  assert.equal(await f.worker().tick(),'DEVICE_REMOVAL_CONFIRMED');
  assert.equal(await f.worker().tick(),'IDLE');
  assert.equal(f.calls.filter(p=>p.includes('/Delete?')).length,1);
  assert.equal(f.calls.filter(p=>p.includes('/DeleteProcess?')).length,2);
});
for (const [flag,expected] of Object.entries({bad:'FAILED',other:'FAILED',risk:'UNKNOWN_NO_RETRY',lost:'UNKNOWN_NO_RETRY',card:'UNKNOWN_NO_RETRY',revoke:'UNKNOWN_NO_RETRY'})) {
  test('Gateway denies or quarantines '+flag+' without mutation replay',async()=>{
    const opts = {}, f=await gatewayCase(opts);
    opts[flag]=true;
    assert.equal(await f.worker().tick(),expected);
    assert.equal((await f.current()).receipt,expected);
    assert.equal(f.calls.filter(p=>p.includes('/FaceDataRecord?')).length,flag==='lost'?1:0);
    if (flag==='revoke') assert.equal(await f.worker().tick(),'DEVICE_REMOVAL_CONFIRMED');
    else assert.equal(await f.worker().tick(),'IDLE');
    assert.equal(f.downloaded.length,1);
  });
}
test('Gateway does not infer removal from missing lease status, config drift or an unverified delete', async()=>{
  const f=await gatewayCase({keep:true});
  assert.equal(await f.worker().tick(),'DEVICE_ENROLLMENT_CONFIRMED');
  await f.update('resident_leases','l_1',{status:undefined,revision:2});
  await f.update('resident_face_config','main',{revision:2});
  assert.equal(await f.worker().tick(),'IDLE');
  await f.update('resident_leases','l_1',{status:'revoked',revision:2});
  await assert.rejects(f.worker().tick());
  assert.equal((await f.current()).removal.status,'DEVICE_REMOVAL_UNKNOWN');
  assert.equal(await f.worker().tick(),'IDLE');
  assert.equal(f.calls.filter(p=>p.includes('/Delete?')).length,1);
});
test('Gateway devIndex drift refuses delivery before downloading',async()=>{
  const f=await gatewayCase();
  await f.update('devices','d_1',{devIndex:'00000000-1234-1234-1234-123456789012'});
  await assert.rejects(f.worker().tick());
  assert.equal(f.downloaded.length,0);
});
test('Gateway rejects unconfirmed library and incompatible binding before claim or removal', async()=>{
  const f=await gatewayCase();
  f.local.libraryVerified=false;
  assert.throws(()=>f.worker());
  f.local.libraryVerified=true;
  f.local.faceLibType='infraredFD';
  await assert.rejects(f.worker().tick());
  assert.equal((await f.current()).status,'QUEUED');
  assert.equal(f.downloaded.length,0);
  f.local.faceLibType='staticFD';
  assert.equal(await f.worker().tick(),'DEVICE_ENROLLMENT_CONFIRMED');
  f.state.now=f.lease.validTo;
  f.local.doorNo=2;
  assert.equal(await f.worker().tick(),'REMOVAL_BINDING_BLOCKED');
  assert.equal((await f.current()).removal,undefined);
  f.local.doorNo=1;
  assert.equal(await f.worker().tick(),'DEVICE_REMOVAL_CONFIRMED');
});
test('Gateway requires separate dispatch and removal gates, no photo on denial',async()=>{
  const f=await gatewayCase();
  for (const key of ['gatewayRemovalEnabled','dispatchEnabled']) {
    await f.update('resident_face_config','main',{[key]:false});
    await assert.rejects(f.worker().tick());
    assert.equal(f.downloaded.length,0);
    assert.equal((await f.current()).status,'QUEUED');
    await f.update('resident_face_config','main',{[key]:true});
  }
});
test('Gateway cannot reuse a queue prepared on a different route',async()=>{
  const f=await gatewayCase();
  await f.update('resident_face_tasks',(await f.current())._id,{gatewayIndex:'00000000-1234-1234-1234-123456789012'});
  assert.equal(await f.worker().tick(),'IDLE');
  assert.equal(f.downloaded.length,0);
});
test('Gateway disabled CLI rejects before reading certificate or opening a connection',async t=>{
  const {run}=await import('../tools/resident-face-access/bin.mjs');
  const fs=require('node:fs');
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'face-disabled-'));
  const file=path.join(dir,'local.json');
  t.after(()=>{fs.unlinkSync(file);fs.rmdirSync(dir);});
  fs.writeFileSync(file,JSON.stringify({allowDeviceOperations:false,certificatePath:'missing'}));
  for (const mode of ['--inspect-plan','--run-once','--serve']) await assert.rejects(run([mode,'--config',file]),/CONFIGURATION_REQUIRED/);
});
