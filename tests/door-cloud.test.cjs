'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the independent network guard before business modules');
guard.assertLoadTimeClean();
assert.equal(guard.selfTest().ok, true);
const baseline = guard.snapshot();
const { createMain } = require('../cloudfunctions/doorCommand');
const { createDoorService, COLLECTIONS, JOB_FIELDS } = require('../cloudfunctions/doorCommand/lib/service');
const { createMemoryStore, createCloudStore } = require('../cloudfunctions/doorCommand/lib/store');
const { sha256 } = require('../cloudfunctions/doorCommand/lib/context');
guard.assertNoViolations(baseline, 'door cloud imports');
test.after(() => guard.assertNoViolations(baseline, 'door cloud synthetic-only tests'));

const TOKEN = 'SYNTHETIC_DOOR_RELAY_TOKEN_000000000000';
const DEVICE = 'synthetic-gate';
const RELAY = 'synthetic-relay';
const OWNER = 'synthetic-owner';
const clone = value => structuredClone(value);
const { accessSeed, trustedResidentFields } = require('./support/resident-access-fixtures.cjs');
function fixture(options = {}) {
  const state = { time: 100000, actor: OWNER, serial: 0 };
  const config = { _id: 'main', enabled: true, dispatchEnabled: true, revision: 1, ttlMs: 10000, claimTtlMs: 5000 };
  const device = { _id: 'synthetic-device-doc', deviceId: DEVICE, platform: 'hikvision', type: 'main', houseId: 'public',
    relayKey: RELAY, doorNo: 1, expectedModel: 'DS-K1T671BM', bindingRevision: 1, deviceName: '合成栖山苑大门' };
  const relay = { _id: RELAY, relayKey: RELAY, enabled: true, tokenHash: sha256(TOKEN), credentialRevision: 1, deviceIds: [DEVICE] };
  const store = createMemoryStore({
    ...accessSeed('synthetic-owner-doc', device),
    [COLLECTIONS.config]: options.noConfig ? [] : [config],
    [COLLECTIONS.devices]: [device], [COLLECTIONS.relays]: [relay],
    [COLLECTIONS.users]: [{ _id: 'synthetic-owner-doc', _openid: OWNER, ...trustedResidentFields, role: 'user', houses: [] },
      { _id: 'synthetic-other-doc', _openid: 'synthetic-other', ...trustedResidentFields, role: 'user', houses: [] },
      { _id: 'synthetic-admin-doc', _openid: 'synthetic-admin', ...trustedResidentFields, role: 'admin', houses: [] }],
  });
  const cloud = { getWXContext: () => ({ OPENID: state.actor, APPID: 'synthetic-app' }) };
  const main = createMain({ store, cloud, now: () => state.time, randomId: () => `synthetic-command-${++state.serial}` });
  const call = (action, fields = {}) => main({ action, ...fields });
  const relayFields = extra => ({ relayKey: RELAY, token: TOKEN, ...extra });
  async function request(requestId = 'synthetic-request', extra = {}) { return call('request', { deviceId: DEVICE, requestId, ...extra }); }
  async function claim(extra = {}) { return call('claim', relayFields(extra)); }
  async function begin(claimed, extra = {}) {
    return call('begin', relayFields({ commandId: claimed.job.commandId, claimId: claimed.claimId, revision: claimed.revision, ...extra }));
  }
  async function execute() {
    const queued = await request(); assert.equal(queued.code, 0);
    const claimed = await claim(); assert.equal(claimed.code, 0); assert.ok(claimed.data.job);
    const begun = await begin(claimed.data); assert.equal(begun.code, 0);
    return { queued: queued.data, claimed: claimed.data, begun: begun.data };
  }
  async function report(begun, fields = {}) {
    return call('report', relayFields({ commandId: begun.job.commandId, claimId: begun.claimId, revision: begun.revision,
      outcome: 'COMMAND_ACCEPTED', httpStatus: 200, deviceStatusCode: 1, subStatusCode: 'ok', ...fields }));
  }
  async function change(collection, documentId, fields) {
    const old = await store.get(collection, documentId); await store.put(collection, documentId, { ...old, ...fields });
  }
  return { state, store, cloud, main, call, request, claim, begin, execute, report, change, relayFields, config, device, relay };
}
async function error(result, code) { assert.equal(result.code, code); assert.equal(result.data, null); }

test('service and CloudBase store require actual transactional interfaces', () => {
  assert.throws(() => createDoorService(), /INVALID_DOOR_STORE/);
  assert.throws(() => createCloudStore({ collection() {} }), /TRANSACTION_UNAVAILABLE/);
});
test('missing configuration defaults closed and creates no command/audit', async () => {
  const f = fixture({ noConfig: true }); await error(await f.request(), 'EXECUTION_DISABLED');
  assert.deepEqual(await f.store.find(COLLECTIONS.commands, {}), []); assert.deepEqual(await f.store.find(COLLECTIONS.audit, {}), []);
});
test('both configuration switches must be actual true booleans', async () => {
  for (const patch of [{ enabled: false }, { dispatchEnabled: false }, { enabled: 'true' }, { dispatchEnabled: 1 }]) {
    const f = fixture(); await f.change(COLLECTIONS.config, 'main', patch); await error(await f.request(), 'EXECUTION_DISABLED');
  }
});
test('untrusted identity payloads cannot replace the actual WX context', async () => {
  for (const extra of [{ openid: OWNER }, { _openid: OWNER }, { actor: OWNER }, { role: 'admin' }, { approved: true }]) {
    const f = fixture(); f.state.actor = ''; await error(await f.request('synthetic-req', extra), 'INVALID_INPUT');
  }
  const f = fixture(); f.state.actor = ''; await error(await f.request(), 'WX_IDENTITY_REQUIRED');
});
test('trusted WX identity requires exactly one current server-owned user record', async () => {
  const f = fixture(); f.state.actor = 'synthetic-absent'; await error(await f.request(), 'USER_NOT_UNIQUE');
  const g = fixture(); await g.store.put(COLLECTIONS.users, 'synthetic-duplicate', { _openid: OWNER, role: 'admin' });
  await error(await g.request(), 'USER_NOT_UNIQUE');
});
test('request returns only the safe queued projection with short original expiry', async () => {
  const f = fixture(); const result = await f.request(); assert.equal(result.code, 0);
  assert.deepEqual(Object.keys(result.data).sort(), ['commandId', 'status', 'expiresAt', 'physicalStateVerified', 'retryAllowed'].sort());
  assert.equal(result.data.status, 'QUEUED'); assert.equal(result.data.expiresAt, 110000);
  assert.equal(result.data.physicalStateVerified, false); assert.equal(result.data.retryAllowed, false);
});
test('same requestId is idempotent and cannot redirect to another device', async () => {
  const f = fixture(); const first = await f.request(); const second = await f.request();
  assert.deepEqual(second.data, first.data);
  assert.equal((await f.store.find(COLLECTIONS.commands, { kind: 'command' })).length, 1);
  assert.equal((await f.store.find(COLLECTIONS.audit, {})).length, 1);
  await f.store.put(COLLECTIONS.devices, 'synthetic-device-two', { ...f.device, deviceId: 'synthetic-gate-two' });
  const secondDevice = await f.store.get(COLLECTIONS.devices, 'synthetic-device-two');
  for (const record of accessSeed('synthetic-owner-doc', secondDevice).resident_device_bindings)
    await f.store.put('resident_device_bindings', record._id, record);
  await f.change(COLLECTIONS.relays, RELAY, { deviceIds: [DEVICE, 'synthetic-gate-two'] });
  await error(await f.request('synthetic-request', { deviceId: 'synthetic-gate-two' }), 'REQUEST_ID_CONFLICT');
});
test('concurrent repeated request IDs serialize to the same command', async () => {
  const f = fixture(); const results = await Promise.all(Array.from({ length: 8 }, () => f.request()));
  assert.ok(results.every(value => value.code === 0)); assert.equal(new Set(results.map(value => value.data.commandId)).size, 1);
  assert.equal((await f.store.find(COLLECTIONS.commands, { kind: 'command' })).length, 1);
});
test('different simultaneous requests for one device cannot produce multiple pending commands', async () => {
  const f = fixture(); const values = await Promise.all([f.request('synthetic-1'), f.request('synthetic-2')]);
  assert.equal(values.filter(value => value.code === 0).length, 1);
  assert.equal(values.filter(value => value.code === 'DEVICE_COMMAND_UNRESOLVED').length, 1);
});
test('device IDs are not guessed from labels and exact duplicates fail closed', async () => {
  const f = fixture(); await error(await f.request('synthetic-request', { deviceId: 'synthetic-label-only' }), 'DEVICE_NOT_UNIQUE');
  await f.store.put(COLLECTIONS.devices, 'synthetic-device-two', { ...f.device });
  await error(await f.request(), 'DEVICE_NOT_UNIQUE');
});
test('only explicit public main Hikvision bindings are admitted', async () => {
  for (const fields of [{ platform: 'ttlock' }, { platform: undefined }, { type: 'garage' }, { houseId: 'synthetic-room' },
    { doorNo: '1' }, { doorNo: 0 }, { doorNo: 65536 }, { expectedModel: '' }, { relayKey: '' }, { bindingRevision: '' }]) {
    const f = fixture(); await f.change(COLLECTIONS.devices, f.device._id, fields); await error(await f.request(), 'DEVICE_BINDING_INVALID');
  }
});
test('relay registry must be enabled, complete and explicitly assigned to the device', async () => {
  for (const fields of [{ enabled: false }, { deviceIds: [] }, { deviceIds: ['synthetic-other'] }, { tokenHash: '' }, { credentialRevision: undefined }]) {
    const f = fixture(); await f.change(COLLECTIONS.relays, RELAY, fields); await error(await f.request(), 'RELAY_UNAVAILABLE');
  }
});
test('token authentication is independent of WX admin status and rejects wrong types/case', async () => {
  const f = fixture(); f.state.actor = 'synthetic-admin';
  for (const token of ['', 'SYNTHETIC_WRONG_TOKEN_00000000000000000', TOKEN.toLowerCase(), 1, `${TOKEN}\n`]) {
    await error(await f.claim({ token }), 'RELAY_UNAUTHORIZED');
  }
});
test('client-supplied worker identity/target/HTTP overrides are rejected', async () => {
  const f = fixture(); await f.request();
  for (const extra of [{ workerId: 'synthetic-forged' }, { deviceId: DEVICE }, { path: '/ISAPI/other' }, { method: 'PUT' }, { body: 'open' }]) {
    await error(await f.claim(extra), 'INVALID_INPUT');
  }
});
test('empty claim is exactly job:null and does not fabricate a target', async () => {
  const f = fixture(); const result = await f.claim(); assert.equal(result.code, 0); assert.deepEqual(result.data, { job: null });
});
test('CloudBase SDK platform metadata is ignored, not treated as request input', async () => {
  const f = fixture();
  const result = await f.call('claim', { relayKey: RELAY, token: TOKEN,
    userInfo: { appId: 'synthetic-app', openId: 'synthetic-owner' },
    tcbContext: { openId: 'synthetic-owner', appId: 'synthetic-app' } });
  assert.equal(result.code, 0); assert.deepEqual(result.data, { job: null });
});
test('claim job contains exactly the eight snapshot fields without identity or secrets', async () => {
  const f = fixture(); await f.request(); const result = await f.claim(); assert.equal(result.code, 0);
  assert.deepEqual(Object.keys(result.data.job).sort(), [...JOB_FIELDS].sort());
  assert.equal(result.data.job.action, 'ordinary-open'); assert.equal(result.data.claimExpiresAt, 105000);
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_DOOR_RELAY_TOKEN|tokenHash|openid|origin|password/);
});
test('concurrent claims have exactly one winner', async () => {
  const f = fixture(); await f.request(); const results = await Promise.all([f.claim(), f.claim(), f.claim()]);
  assert.equal(results.filter(value => value.data.job).length, 1);
  assert.equal(results.filter(value => value.data.job === null).length, 2);
});
test('begin advances revision once without changing any job field or either expiry', async () => {
  const f = fixture(); const { claimed, begun } = await f.execute();
  assert.deepEqual(begun.job, claimed.job); assert.equal(begun.claimId, claimed.claimId); assert.equal(begun.revision, claimed.revision + 1);
  const current = await f.store.get(COLLECTIONS.commands, begun.job.commandId);
  assert.equal(current.claimExpiresAt, claimed.claimExpiresAt); assert.equal(current.status, 'EXECUTING');
  await error(await f.begin(claimed), 'CLAIM_MISMATCH');
});
test('forged or stale claim identity cannot begin', async () => {
  const f = fixture(); await f.request(); const claimed = (await f.claim()).data;
  for (const fields of [{ claimId: 'synthetic-forged' }, { revision: claimed.revision + 1 }, { commandId: 'synthetic-absent' }]) {
    const result = await f.begin(claimed, fields); assert.notEqual(result.code, 0);
  }
  assert.equal((await f.store.get(COLLECTIONS.commands, claimed.job.commandId)).status, 'CLAIMED');
});
test('every changed binding field invalidates before begin authority', async () => {
  for (const patch of [{ deviceId: 'synthetic-other' }, { relayKey: 'synthetic-other' }, { doorNo: 2 }, { expectedModel: 'SYNTHETIC-OTHER' },
    { bindingRevision: 2 }, { platform: 'ttlock' }, { houseId: 'synthetic-other' }, { type: 'garage' }]) {
    const f = fixture(); await f.request(); const claimed = (await f.claim()).data;
    await f.change(COLLECTIONS.devices, f.device._id, patch);
    const result = await f.begin(claimed); assert.notEqual(result.code, 0);
    assert.equal((await f.store.get(COLLECTIONS.commands, claimed.job.commandId)).status, 'INVALIDATED');
    assert.deepEqual((await f.claim()).data, { job: null });
  }
});
test('adding a duplicate device after claim cannot reach begin', async () => {
  const f = fixture(); await f.request(); const claimed = (await f.claim()).data;
  await f.store.put(COLLECTIONS.devices, 'synthetic-duplicate', f.device);
  assert.notEqual((await f.begin(claimed)).code, 0);
});
test('user revocation after claim fails closed', async () => {
  const f = fixture(); await f.request(); const claimed = (await f.claim()).data;
  await f.change(COLLECTIONS.users, 'synthetic-owner-doc', { disabled: true });
  assert.notEqual((await f.begin(claimed)).code, 0);
  assert.equal((await f.store.get(COLLECTIONS.commands, claimed.job.commandId)).status, 'INVALIDATED');
});
test('relay revocation and credential rotation prevent begin', async () => {
  for (const patch of [{ enabled: false }, { deviceIds: ['synthetic-other'] }, { credentialRevision: 2 }]) {
    const f = fixture(); await f.request(); const claimed = (await f.claim()).data; await f.change(COLLECTIONS.relays, RELAY, patch);
    assert.notEqual((await f.begin(claimed)).code, 0);
    assert.notEqual((await f.store.get(COLLECTIONS.commands, claimed.job.commandId)).status, 'EXECUTING');
  }
});
test('switch disable and config revision changes prevent begin', async () => {
  for (const patch of [{ enabled: false }, { dispatchEnabled: false }, { revision: 2 }]) {
    const f = fixture(); await f.request(); const claimed = (await f.claim()).data; await f.change(COLLECTIONS.config, 'main', patch);
    assert.notEqual((await f.begin(claimed)).code, 0);
    assert.equal((await f.store.get(COLLECTIONS.commands, claimed.job.commandId)).status, 'INVALIDATED');
  }
});
test('queued expiry is terminal and cannot be claimed', async () => {
  const f = fixture(); const queued = (await f.request()).data; f.state.time = queued.expiresAt;
  assert.deepEqual((await f.claim()).data, { job: null });
  assert.equal((await f.call('getStatus', { commandId: queued.commandId })).data.status, 'EXPIRED');
});
test('claim timeout is UNKNOWN and never returns to a claimable queue', async () => {
  const f = fixture(); await f.request(); const claimed = (await f.claim()).data; f.state.time = claimed.claimExpiresAt;
  assert.notEqual((await f.begin(claimed)).code, 0); assert.deepEqual((await f.claim()).data, { job: null });
  const current = await f.store.get(COLLECTIONS.commands, claimed.job.commandId); assert.equal(current.status, 'UNKNOWN_NO_RETRY');
  await error(await f.request('synthetic-new-request'), 'DEVICE_COMMAND_UNRESOLVED');
});
test('expiry during awaited transactional checks cannot issue begin authority', async () => {
  const f = fixture(); await f.request(); const claimed = (await f.claim()).data;
  const transact = f.store.transaction.bind(f.store);
  f.store.transaction = work => transact(tx => work({ ...tx, async get(collection, documentId) {
    const result = await tx.get(collection, documentId);
    if (collection === COLLECTIONS.relays) f.state.time = claimed.job.expiresAt;
    return result;
  } }));
  await error(await f.begin(claimed), 'COMMAND_EXPIRED');
  assert.equal((await f.store.get(COLLECTIONS.commands, claimed.job.commandId)).status, 'UNKNOWN_NO_RETRY');
});
test('clock rollback cannot extend claim or begin authority', async () => {
  const f = fixture(); await f.request(); const claimed = (await f.claim()).data; f.state.time--;
  await error(await f.begin(claimed), 'COMMAND_EXPIRED');
});
test('a cloud/store failure exposes no sensitive reason and yields no begin success', async () => {
  const f = fixture(); await f.request(); const claimed = (await f.claim()).data;
  f.store.transaction = async () => { throw Error('SYNTHETIC_TOKEN_ORIGIN_SECRET'); };
  const result = await f.begin(claimed); assert.equal(result.code, 'DOOR_SERVICE_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_TOKEN_ORIGIN_SECRET/);
});
test('accepted report requires a bounded 2xx HTTP and exact positive device status', async () => {
  for (const fields of [{ httpStatus: 500 }, { deviceStatusCode: 0 }, { httpStatus: null }, { deviceStatusCode: '1' }, { physicalStateVerified: true }]) {
    const f = fixture(); const { begun } = await f.execute(); assert.notEqual((await f.report(begun, fields)).code, 0);
  }
});
test('a result cannot be reported before begin', async () => {
  const f = fixture(); await f.request(); const claimed = (await f.claim()).data;
  assert.notEqual((await f.report({ job: claimed.job, claimId: claimed.claimId, revision: claimed.revision })).code, 0);
});
test('every allowed terminal report is safe and no terminal command is reclaimed', async () => {
  for (const outcome of ['COMMAND_ACCEPTED', 'DEVICE_REJECTED', 'UNKNOWN_NO_RETRY', 'REPLAY_REJECTED', 'INVALID_COMMAND']) {
    const f = fixture(); const { begun } = await f.execute(); const result = await f.report(begun, { outcome });
    assert.equal(result.code, 0); assert.equal(result.data.status, outcome);
    assert.equal(result.data.physicalStateVerified, false); assert.equal(result.data.retryAllowed, false);
    assert.deepEqual((await f.claim()).data, { job: null });
  }
});
test('same original begin receipt is idempotent without audit/state revision advance', async () => {
  const f = fixture(); const { begun } = await f.execute(); const first = await f.report(begun);
  const before = await f.store.get(COLLECTIONS.audit, begun.job.commandId); const second = await f.report(begun);
  assert.deepEqual(second, first); assert.deepEqual(await f.store.get(COLLECTIONS.audit, begun.job.commandId), before);
});
test('conflicting terminal receipt cannot overwrite the first recorded outcome', async () => {
  const f = fixture(); const { begun } = await f.execute(); await f.report(begun);
  await error(await f.report(begun, { outcome: 'UNKNOWN_NO_RETRY' }), 'REPORT_CONFLICT');
  assert.equal((await f.store.get(COLLECTIONS.commands, begun.job.commandId)).status, 'COMMAND_ACCEPTED');
});
test('executing timeout is UNKNOWN but an existing original-claim receipt can be safely reported late', async () => {
  const f = fixture(); const { begun, claimed } = await f.execute(); f.state.time = claimed.claimExpiresAt;
  const status = await f.call('getStatus', { commandId: begun.job.commandId }); assert.equal(status.data.status, 'UNKNOWN_NO_RETRY');
  assert.deepEqual((await f.claim()).data, { job: null });
  const reported = await f.report(begun); assert.equal(reported.code, 0); assert.equal(reported.data.status, 'COMMAND_ACCEPTED');
  const current = await f.store.get(COLLECTIONS.commands, begun.job.commandId); assert.equal(current.lateReceipt, true); assert.equal(current.expiryRecorded, true);
  assert.deepEqual(await f.report(begun), reported);
});
test('getStatus is owner/admin scoped and never accepts caller-selected identity', async () => {
  const f = fixture(); const queued = (await f.request()).data;
  f.state.actor = 'synthetic-other'; await error(await f.call('getStatus', { commandId: queued.commandId }), 'PERMISSION_DENIED');
  f.state.actor = 'synthetic-admin'; assert.equal((await f.call('getStatus', { commandId: queued.commandId })).code, 0);
  await error(await f.call('getStatus', { commandId: queued.commandId, openid: OWNER }), 'INVALID_INPUT');
  f.state.actor = OWNER; const result = await f.call('getStatus', { commandId: queued.commandId }); assert.deepEqual(result.data, queued);
});
test('audit owner/source/method and result truth distinguish queue from device acceptance', async () => {
  const f = fixture(); const queued = (await f.request()).data;
  let audit = await f.store.get(COLLECTIONS.audit, queued.commandId);
  assert.equal(audit.status, 'queued'); assert.equal(audit.success, null); assert.equal(audit._openid, OWNER);
  assert.equal(audit.deviceName, '合成栖山苑大门');
  assert.equal(audit.source, 'miniprogram'); assert.equal(audit.method, 'remote'); assert.equal(audit.physicalStateVerified, false);
  const claimed = (await f.claim()).data; const begun = (await f.begin(claimed)).data; await f.report(begun);
  audit = await f.store.get(COLLECTIONS.audit, queued.commandId); assert.equal(audit.status, 'command_accepted'); assert.equal(audit.success, true);
});
test('secrets and operation overrides never enter safe responses/audit/job', async () => {
  const f = fixture(); await f.change(COLLECTIONS.devices, f.device._id, { origin: 'SYNTHETIC_ORIGIN', password: 'SYNTHETIC_PASSWORD', certificate: 'SYNTHETIC_CERTIFICATE' });
  const { queued, claimed, begun } = await f.execute(); const result = await f.report(begun);
  const audit = await f.store.get(COLLECTIONS.audit, queued.commandId);
  assert.doesNotMatch(JSON.stringify({ queued, claimed, begun, result, audit }), /SYNTHETIC_ORIGIN|SYNTHETIC_PASSWORD|SYNTHETIC_CERTIFICATE|SYNTHETIC_DOOR_RELAY_TOKEN|tokenHash/);
});
test('strict IDs, outcome enum and malformed inputs fail without changing state', async () => {
  for (const requestId of ['', '../synthetic', 'synthetic\n', 123, 'x'.repeat(129)]) {
    const f = fixture(); await error(await f.request(requestId), 'INVALID_INPUT'); assert.deepEqual(await f.store.find(COLLECTIONS.commands, {}), []);
  }
  const f = fixture(); const { begun } = await f.execute(); await error(await f.report(begun, { outcome: 'PHYSICAL_OPENED' }), 'INVALID_OUTCOME');
  for (const event of [null, [], {}, { action: 'requeue' }]) await error(await f.main(event), 'INVALID_INPUT');
});
test('memory transactions roll back command and audit together', async () => {
  const store = createMemoryStore();
  await assert.rejects(store.transaction(async tx => { await tx.put(COLLECTIONS.commands, 'synthetic-command', { status: 'QUEUED' }); await tx.put(COLLECTIONS.audit, 'synthetic-command', {}); throw Error('synthetic failure'); }));
  assert.equal(await store.get(COLLECTIONS.commands, 'synthetic-command'), null); assert.equal(await store.get(COLLECTIONS.audit, 'synthetic-command'), null);
});

test('the production CloudBase store facade traverses SDK-shaped fake point transactions end to end', async () => {
  const f = fixture(); let pointWrites = 0; let serial = 0;
  function shape(points, transaction = false) {
    return { collection(collection) {
      return { doc(documentId) { return {
        async get() { const value = await points.get(collection, documentId); if (!value) throw Error('document.get:fail document with _id ' + documentId + ' does not exist'); return { data: value }; },
        async set({ data }) { assert.equal(Object.hasOwn(data, '_id'), false); if (transaction) pointWrites++; await points.put(collection, documentId, data); return { _id: documentId }; },
        async remove() {
          assert.equal(transaction, true); assert.equal(collection, COLLECTIONS.commands);
          assert.equal(documentId, 'active_' + sha256(DEVICE));
          await points.removeActive(documentId); return { stats: { removed: 1 } };
        },
      }; },
      where(filter) {
        assert.equal(transaction, false, 'a transaction may never fall back to a base collection query');
        return { limit(limit) { return { async get() { return { data: await f.store.find(collection, filter, limit) }; } }; } };
      } };
    } };
  }
  const db = shape(f.store);
  db.runTransaction = work => f.store.transaction(points => work(shape(points, true)));
  const main = createMain({ cloud: { database: () => db, getWXContext: () => ({ OPENID: OWNER, APPID: 'synthetic-app' }) }, now: () => f.state.time, randomId: () => `synthetic-sdk-${++serial}` });
  const queued = await main({ action: 'request', deviceId: DEVICE, requestId: 'synthetic-sdk-request' }); assert.equal(queued.code, 0);
  const claimed = await main({ action: 'claim', relayKey: RELAY, token: TOKEN }); assert.equal(claimed.code, 0);
  const begun = await main({ action: 'begin', relayKey: RELAY, token: TOKEN, commandId: claimed.data.job.commandId, claimId: claimed.data.claimId, revision: claimed.data.revision });
  assert.equal(begun.code, 0);
  const reported = await main({ action: 'report', relayKey: RELAY, token: TOKEN, commandId: begun.data.job.commandId, claimId: begun.data.claimId,
    revision: begun.data.revision, outcome: 'COMMAND_ACCEPTED', httpStatus: 200, deviceStatusCode: 1, subStatusCode: 'ok' });
  assert.equal(reported.code, 0); assert.equal(reported.data.status, 'COMMAND_ACCEPTED'); assert.ok(pointWrites >= 10);
  assert.equal((await f.store.get(COLLECTIONS.audit, queued.data.commandId)).status, 'command_accepted');
  assert.equal(await f.store.get(COLLECTIONS.commands, 'active_' + sha256(DEVICE)), null);
});

test('unknown numeric, permission and transport get errors never become missing documents or writes', async () => {
  for (const error of [{ errCode: -1 }, { errCode: 1 }, { code: -1 }, { code: 1 }, { code: 'PERMISSION_DENIED' }, { code: 'SYNTHETIC_TRANSPORT_FAILURE' }]) {
    let writes = 0;
    const db = { collection() { return { doc() { return { async get() { throw error; }, async set() { writes++; } }; } }; },
      async runTransaction(work) { return work(db); } };
    const store = createCloudStore(db);
    await assert.rejects(store.get('synthetic-collection', 'synthetic-doc'), actual => actual === error);
    await assert.rejects(store.transaction(async tx => {
      if (!await tx.get('synthetic-collection', 'synthetic-doc')) await tx.put('synthetic-collection', 'synthetic-doc', {});
    }), actual => actual === error);
    assert.equal(writes, 0);
  }
});
test('only explicitly named CloudBase document-not-found codes map to null', async () => {
  for (const field of ['code', 'errCode']) for (const code of ['NOT_FOUND', 'DOCUMENT_NOT_EXISTS', 'DATABASE_DOCUMENT_NOT_EXIST']) {
    const db = { collection() { return { doc() { return { async get() { throw { [field]: code }; } }; } }; }, runTransaction() {} };
    assert.equal(await createCloudStore(db).get('synthetic-collection', 'synthetic-doc'), null);
  }
});
test('begin never promotes an arbitrary store error code into a public DoorError', async () => {
  const f = fixture(); await f.request(); const claimed = (await f.claim()).data;
  const transact = f.store.transaction.bind(f.store);
  f.store.transaction = work => transact(tx => work({ ...tx, async get(collection, documentId) {
    if (collection === COLLECTIONS.config) throw Object.assign(Error('SYNTHETIC_PRIVATE_REASON'), { code: 'SYNTHETIC_SENSITIVE_CODE' });
    return tx.get(collection, documentId);
  } }));
  const result = await f.begin(claimed); assert.equal(result.code, 'AUTHORIZATION_CHANGED');
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_PRIVATE_REASON|SYNTHETIC_SENSITIVE_CODE/);
  assert.equal((await f.store.get(COLLECTIONS.commands, claimed.job.commandId)).status, 'INVALIDATED');
});
test('getStatus rechecks the transactional current owner instead of an outer stale owner', async () => {
  const f = fixture(); const queued = (await f.request()).data;
  const transact = f.store.transaction.bind(f.store); let changed = false;
  f.store.transaction = async work => {
    if (!changed) { changed = true; await f.change(COLLECTIONS.commands, queued.commandId, { openid: 'synthetic-other' }); }
    return transact(work);
  };
  await error(await f.call('getStatus', { commandId: queued.commandId }), 'PERMISSION_DENIED');
});
test('audit uses a bounded server display-name snapshot without expanding the executable job', async () => {
  for (const deviceName of [undefined, '', ' ', 'synthetic\nname', 'x'.repeat(81), 123]) {
    const f = fixture(); await f.change(COLLECTIONS.devices, f.device._id, { deviceName });
    const queued = (await f.request()).data; assert.equal((await f.store.get(COLLECTIONS.audit, queued.commandId)).deviceName, '门禁');
  }
  const f = fixture(); const queued = (await f.request()).data;
  await f.change(COLLECTIONS.devices, f.device._id, { deviceName: '合成修改后的显示名', password: 'SYNTHETIC_PRIVATE_PASSWORD' });
  const claimed = (await f.claim()).data; const begun = (await f.begin(claimed)).data; await f.report(begun);
  const audit = await f.store.get(COLLECTIONS.audit, queued.commandId);
  assert.equal(audit.deviceName, '合成栖山苑大门');
  assert.equal(Object.hasOwn(claimed.job, 'deviceName'), false); assert.deepEqual(Object.keys(claimed.job).sort(), [...JOB_FIELDS].sort());
  assert.doesNotMatch(JSON.stringify(audit), /SYNTHETIC_PRIVATE_PASSWORD|tokenHash|certificate|origin/);
});

test('public gate and admin role do not replace a confirmed active residency', async () => {
  for (const actor of [OWNER, 'synthetic-admin']) {
    const f = fixture(); f.state.actor = actor;
    await f.change('resident_access_heads', 'synthetic-owner-doc', { leaseIds: [] });
    await error(await f.request(), 'PERMISSION_DENIED');
    assert.deepEqual(await f.store.find(COLLECTIONS.commands, { kind: 'command' }), []);
  }
});
test('trusted WX application must match the server resident identity', async () => {
  const f = fixture(); f.cloud.getWXContext = () => ({ OPENID: OWNER, APPID: 'synthetic-other-app' });
  await error(await f.request(), 'PERMISSION_DENIED');
});
test('the lease deadline is exclusive and bounds the ordinary command TTL', async () => {
  const f = fixture();
  await f.change('resident_leases', 'synthetic-lease', { validTo: 100050 });
  await f.change('tenancy_contracts', 'synthetic-contract', { validTo: 100050 });
  const result = await f.request(); assert.equal(result.code, 0); assert.equal(result.data.expiresAt, 100050);
  f.state.time = 100050;
  await error(await f.request('new-expired-request'), 'PERMISSION_DENIED');
  assert.equal((await f.claim()).data.job, null);
});
test('revocation, changed contract and rebind after claim invalidate before begin', async () => {
  for (const [collection, key, patch] of [
    ['resident_leases', 'synthetic-lease', { status: 'revoked', revision: 2 }],
    ['tenancy_contracts', 'synthetic-contract', { status: 'cancelled', revision: 2 }],
    ['resident_device_bindings', 'synthetic-device-doc', { revision: 2 }],
    ['resident_access_heads', 'synthetic-owner-doc', { revision: 2 }],
  ]) {
    const f = fixture(); const queued = await f.request(); assert.equal(queued.code, 0);
    const claimed = await f.claim(); assert.ok(claimed.data.job);
    await f.change(collection, key, patch);
    const begun = await f.begin(claimed.data); assert.notEqual(begun.code, 0);
    const command = await f.store.get(COLLECTIONS.commands, queued.data.commandId);
    assert.equal(command.status, 'INVALIDATED');
    assert.equal((await f.claim()).data.job, null);
  }
});
test('face plan and upload are not prerequisites for an otherwise authorized remote gate command', async () => {
  const f = fixture(); assert.equal(f.device.accessPlanFingerprint, undefined);
  const result = await f.request(); assert.equal(result.code, 0); assert.equal(result.data.status, 'QUEUED');
});

const activeKey = 'active_' + sha256(DEVICE);
const slot = f => f.store.get(COLLECTIONS.commands, activeKey);
const commandAt = (f, commandId) => f.store.get(COLLECTIONS.commands, commandId);
const finalReport = (f, begun, result) => f.call('report', f.relayFields({
  commandId: begun.job.commandId, claimId: begun.claimId, revision: begun.revision, ...result,
}));

for (const result of [
  { outcome: 'COMMAND_ACCEPTED', httpStatus: 200, deviceStatusCode: 1, subStatusCode: 'ok' },
  { outcome: 'DEVICE_REJECTED', httpStatus: 403, deviceStatusCode: 3, subStatusCode: 'theDeviceIsOffline' },
  { outcome: 'DEVICE_REJECTED', httpStatus: 200, deviceStatusCode: 4, subStatusCode: 'invalidOperation' },
  { outcome: 'INVALID_COMMAND' },
]) test('only the owning slot is retired, preserving audit and client idempotency for ' + JSON.stringify(result), async () => {
  const f = fixture(); const { begun, queued } = await f.execute();
  assert.equal((await slot(f)).commandId, queued.commandId);
  const reported = await finalReport(f, begun, result); assert.equal(reported.code, 0);
  assert.equal(await slot(f), null);
  const old = await commandAt(f, queued.commandId);
  const oldAudit = await f.store.get(COLLECTIONS.audit, queued.commandId);
  assert.deepEqual(old.receipt, result); assert.equal(oldAudit.physicalStateVerified, false);
  assert.equal((await f.request()).data.commandId, queued.commandId);
  assert.equal(await slot(f), null);
  const next = await f.request('synthetic-new'); assert.equal(next.code, 0);
  const nextSlot = await slot(f); assert.equal(nextSlot.commandId, next.data.commandId);
  assert.deepEqual(await finalReport(f, begun, result), reported);
  assert.deepEqual(await slot(f), nextSlot);
  assert.deepEqual(await commandAt(f, queued.commandId), old);
  assert.deepEqual(await f.store.get(COLLECTIONS.audit, queued.commandId), oldAudit);
});

for (const trigger of ['read','claim','replacement']) {
  test('unsent queue expiry automatically retires its own slot via ' + trigger, async () => {
    const f = fixture(); const first = (await f.request()).data;
    f.state.time = first.expiresAt;
    if (trigger === 'read') await f.call('getStatus', { commandId: first.commandId });
    if (trigger === 'claim') assert.deepEqual((await f.claim()).data, { job: null });
    if (trigger !== 'replacement') assert.equal(await slot(f), null);
    const contenders = await Promise.all([f.request('synthetic-new'), f.request('synthetic-other')]);
    assert.equal(contenders.filter(x => x.code === 0).length, 1);
    const next = contenders.find(x => x.code === 0).data;
    assert.equal((await slot(f)).commandId, next.commandId);
    assert.equal((await commandAt(f, first.commandId)).status, 'EXPIRED');
    assert.equal((await f.store.get(COLLECTIONS.audit, first.commandId)).status, 'expired');
    assert.equal((await f.request()).data.status, 'EXPIRED');
    assert.equal((await f.claim()).data.job.commandId, next.commandId);
  });
}

test('revoked authorization invalidates before begin and frees only the claimed slot', async () => {
  const f = fixture(); await f.request(); const claim = (await f.claim()).data;
  await f.change(COLLECTIONS.users, 'synthetic-owner-doc', { disabled: true });
  assert.notEqual((await f.begin(claim)).code, 0); assert.equal(await slot(f), null);
  assert.equal((await commandAt(f, claim.job.commandId)).status, 'INVALIDATED');
  assert.notEqual((await f.request('after-revocation')).code, 0);
});

test('a transaction retry cannot expire another fresh request using an older clock sample', async () => {
  const f = fixture(); const transact = f.store.transaction.bind(f.store); let other;
  f.store.transaction = async work => {
    f.store.transaction = transact; f.state.time++;
    other = (await f.request('newer')).data;
    return transact(work);
  };
  await error(await f.request('earlier'), 'DEVICE_COMMAND_UNRESOLVED');
  assert.equal((await slot(f)).commandId, other.commandId);
  assert.equal((await commandAt(f, other.commandId)).status, 'QUEUED');
});
test('a delayed request cannot enqueue with an already elapsed TTL', async () => {
  const f = fixture(); const transact = f.store.transaction.bind(f.store);
  f.store.transaction = work => { f.state.time += f.config.ttlMs; return transact(work); };
  await error(await f.request(), 'COMMAND_EXPIRED'); assert.equal(await slot(f), null);
  assert.deepEqual(await f.store.find(COLLECTIONS.audit, {}), []);
});
test('time reversal does not evict an unexpired queue entry', async () => {
  const f = fixture(); await f.request(); const old = await slot(f);
  f.state.time--; assert.notEqual((await f.request('new')).code, 0);
  assert.deepEqual(await slot(f), old); assert.equal((await commandAt(f, old.commandId)).status, 'QUEUED');
});
for (const patch of [{ commandId:'missing' }, { deviceId:'other' }, { kind:'command' }, { extra:1 }]) {
  test('inconsistent active marker cannot be overwritten, claimed or begun ' + JSON.stringify(patch), async () => {
    for (const claimed of [false,true]) {
      const f = fixture(); await f.request(); const c = claimed && (await f.claim()).data;
      await f.change(COLLECTIONS.commands, activeKey, patch);
      const before = await f.store.find(COLLECTIONS.commands, {});
      assert.notEqual((await (claimed ? f.begin(c) : f.claim())).code, 0);
      f.state.time += f.config.ttlMs;
      assert.notEqual((await f.request('other')).code, 0);
      assert.deepEqual(await f.store.find(COLLECTIONS.commands, {}), before);
    }
  });
}
test('queue with contradictory execution evidence is never recycled on expiry', async () => {
  const f = fixture(); const q = (await f.request()).data;
  await f.change(COLLECTIONS.commands, q.commandId, { executionRevision: 3 });
  f.state.time = q.expiresAt;
  assert.notEqual((await f.request('another')).code, 0);
  assert.equal((await slot(f)).commandId, q.commandId);
  assert.equal((await commandAt(f, q.commandId)).status, 'QUEUED');
});
test('unconfirmed and ambiguous reports never get cleared by TTL or by another user request', async () => {
  for (const fields of [
    { outcome:'UNKNOWN_NO_RETRY', httpStatus:403 },
    { outcome:'UNKNOWN_NO_RETRY' }, { outcome:'DEVICE_REJECTED', httpStatus:403 },
    { outcome:'DEVICE_REJECTED', httpStatus:200, deviceStatusCode:1, subStatusCode:'ok' },
    { outcome:'REPLAY_REJECTED' },
  ]) {
    const f = fixture(); const { begun } = await f.execute();
    const before = await slot(f); await finalReport(f, begun, fields);
    f.state.time += 1000000;
    await error(await f.request('another'), 'DEVICE_COMMAND_UNRESOLVED');
    assert.deepEqual(await slot(f), before);
    assert.deepEqual((await f.claim()).data, { job:null });
  }
});
test('expiry is not a release for executing work, but a late matching receipt retires the exact slot', async () => {
  const f = fixture(); const { queued, begun } = await f.execute(); f.state.time = queued.expiresAt;
  await error(await f.request('next'), 'DEVICE_COMMAND_UNRESOLVED');
  assert.equal((await slot(f)).commandId, queued.commandId);
  const accepted = await f.report(begun); assert.equal(accepted.code, 0);
  assert.equal(await slot(f), null); assert.equal((await commandAt(f, queued.commandId)).lateReceipt, true);
  assert.equal((await f.request('next')).code, 0);
});
test('first late receipt never deletes a different current marker', async () => {
  const f = fixture(); const { queued, begun } = await f.execute(); f.state.time = queued.expiresAt;
  await f.call('getStatus', { commandId:queued.commandId });
  await f.change(COLLECTIONS.commands, activeKey, { commandId:'new-owner' });
  const before = await slot(f);
  assert.equal((await f.report(begun)).code, 0);
  assert.deepEqual(await slot(f), before);
  assert.equal((await commandAt(f, queued.commandId)).lateReceipt, true);
});
test('a conflicting or missing substatus cannot replace an archived response', async () => {
  const f = fixture(); const { begun } = await f.execute();
  const result = { outcome:'DEVICE_REJECTED', httpStatus:403, deviceStatusCode:3, subStatusCode:'theDeviceIsOffline' };
  assert.equal((await finalReport(f, begun, result)).code, 0);
  const { subStatusCode, ...withoutSub } = result;
  for (const other of [withoutSub, { ...result, subStatusCode:'other' }]) {
    await error(await finalReport(f, begun, other), 'REPORT_CONFLICT');
  }
  assert.equal((await commandAt(f, begun.job.commandId)).receipt.subStatusCode, subStatusCode);
});
test('a failed marker removal rolls back both original command and audit', async () => {
  const f = fixture(); const { begun } = await f.execute(); const original = await slot(f);
  const transact = f.store.transaction.bind(f.store);
  f.store.transaction = work => transact(tx => work({ ...tx, async removeActive() { throw Error('synthetic-unconfirmed'); } }));
  await error(await f.report(begun), 'DOOR_SERVICE_UNAVAILABLE');
  assert.deepEqual(await slot(f), original);
  assert.equal((await commandAt(f, begun.job.commandId)).status, 'EXECUTING');
  assert.equal((await f.store.get(COLLECTIONS.audit, begun.job.commandId)).status, 'executing');
});
test('SDK release requires exactly one removed active point, and malformed reads cannot mean vacant', async () => {
  let ack, read;
  const db = { collection() { return { doc() { return { async get() { return read; }, async remove() { return ack; } }; } }; },
    runTransaction(work) { return work(db); } };
  const store = createCloudStore(db); assert.equal(store.removeActive, undefined);
  for (read of [undefined, {}, { data:undefined }, { data:[] }, { data:null, code:'CONNECTION_ERROR' }]) {
    await assert.rejects(store.get(COLLECTIONS.commands, activeKey));
  }
  for (ack of [undefined, {}, { stats:{ removed:0 } }, { stats:{ removed:2 } }, { code:'FAIL', stats:{ removed:1 } }]) {
    await assert.rejects(store.transaction(tx => tx.removeActive(activeKey)));
  }
  ack = { stats:{ removed:1 } };
  for (const key of ['synthetic-old', 'request_' + sha256(DEVICE), 'primary_pilot_' + sha256(DEVICE)]) {
    await assert.rejects(store.transaction(tx => tx.removeActive(key)));
  }
});

test('unexpected terminal evidence never releases a legacy slot', async () => {
  for (const patch of [
    { status:'INVALIDATED', revision:2, claimId:'impossible' },
    { status:'INVALIDATED', revision:3 },
    { status:'COMMAND_ACCEPTED', revision:4, executionRevision:3, lateReceipt:false, claimId:'claim', claimExpiresAt:105000,
      receipt:{ outcome:'COMMAND_ACCEPTED', httpStatus:200, deviceStatusCode:1, subStatusCode:'ok', contradictory:true } },
  ]) {
    const f = fixture(); const q = (await f.request()).data;
    await f.change(COLLECTIONS.commands, q.commandId, patch);
    await error(await f.request('fresh'), 'DEVICE_COMMAND_UNRESOLVED');
    assert.equal((await slot(f)).commandId, q.commandId);
  }
});
test('an unrelated not-found error is not a free slot, and an unconfirmed set never permits removal', async () => {
  let read; let ack;
  const db = { collection() { return { doc() { return { async get() { throw read; }, async set() { return ack; } }; } }; },
    runTransaction(work) { return work(db); } };
  const store = createCloudStore(db);
  for (read of [Object.assign(Error('collection not found'), { code:'NOT_FOUND' }), Error('collection does not exist'),
    Error('document with _id different does not exist')]) await assert.rejects(store.get(COLLECTIONS.commands, activeKey));
  for (ack of [undefined, { _id:'wrong' }, { _id:activeKey, code:'FAIL' }]) {
    await assert.rejects(store.transaction(tx => tx.put(COLLECTIONS.commands, activeKey, {})));
  }
});
