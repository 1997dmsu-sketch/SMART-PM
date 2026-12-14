'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'preload the independent network guard');
const baseline = guard.assertLoadTimeClean();
// Shared synthetic store supports the door service's transactional slot retirement.
const { createMemoryStore } = require('../cloudfunctions/doorCommand/lib/store');
const adminFactory = require('../cloudfunctions/residentAccess').createMain;
const deviceFactory = require('../cloudfunctions/getDevices').createMain;
const unlockFactory = require('../cloudfunctions/unlock').createMain;
const gateFactory = require('../cloudfunctions/doorCommand').createMain;
const pinFactory = require('../cloudfunctions/lockCredentials').createMain;
const faceFactory = require('../cloudfunctions/residentFaceAccess').createMain;
const { createTTLockAdapter } = require('../cloudfunctions/lockCredentials/lib/providers');
test.after(() => guard.assertNoViolations(baseline, 'software journey uses synthetic transports only'));
const hash = value => createHash('sha256').update(value).digest('hex');
const START = 1800000000000, APPID = 'synthetic-app';
async function fixture() {
  const clock = { now: START }, calls = { unit: 0, pin: 0 }, user = { _id: 'tenant', _openid: 'tenant-openid',
    wechatAppId: APPID, role: 'user', phone: '00000000000', phoneBoundAt: START - 1000, houses: [], name: '合成住户' };
  const admin = { _id: 'administrator', _openid: 'administrator-openid', wechatAppId: APPID, role: 'admin', houses: [] };
  const store = createMemoryStore({
    users: [user, admin], tenant_auth_identities: [user, admin].map(row => ({
      _id: `wx_${hash(`${APPID}\0${row._openid}`)}`, appId: APPID, openid: row._openid, userId: row._id, revision: 1 })),
    property_catalog: [{ _id: 'community', kind: 'community' }],
    rooms: [{ _id: 'room', houseId: 'house', communityId: 'community', community: '合成小区', roomNo: 'TEST' }],
    devices: [{ _id: 'unit-doc', deviceId: 'unit', platform: 'ttlock', type: 'unit', houseId: 'house', lockId: 123, gatewayId: 456 },
      { _id: 'gate-doc', deviceId: 'gate', platform: 'hikvision', type: 'main', houseId: 'public', relayKey: 'relay',
        doorNo: 1, expectedModel: 'DS-K1T671BM', bindingRevision: 1, planTemplateNo: '1',
        accessPlanFingerprint: 'a'.repeat(64), timeZoneOffsetMinutes: 480 }],
    resident_access_config: [{ _id: 'main', enabled: true, remoteUnlockEnabled: true, passwordDispatchEnabled: true, revision: 1,
      passwordContracts: { ttlock: 'ttlock-keyboardpwd-v3-gateway-v1' } }],
    door_command_config: [{ _id: 'main', enabled: true, dispatchEnabled: true, revision: 1 }],
    door_relays: [{ _id: 'relay', relayKey: 'relay', enabled: true, credentialRevision: 1,
      deviceIds: ['gate'], tokenHash: hash('synthetic-relay-token-do-not-use-000000') }],
    resident_face_config: [{ _id: 'main', enabled: true, dispatchEnabled: false, revision: 1,
      storageNamespace: 'synthetic-namespace', taskTtlMs: 30000, claimTtlMs: 10000 }],
  });
  const now = () => clock.now, cloud = { getWXContext: () => ({ APPID, OPENID: user._openid }) };
  const administrative = adminFactory({ cloud: { getWXContext: () => ({ APPID, OPENID: admin._openid }) }, store, now });
  const provider = { async prepare() { return { async execute(beforeSend) { await beforeSend(); calls.unit++; return { outcome: 'COMMAND_ACCEPTED' }; } }; } };
  const pinProvider = createTTLockAdapter({ now, tokenProvider: async () => ({ clientId: 'synthetic', accessToken: 'synthetic' }),
    transport: async () => { calls.pin++; return { status: 200, body: { errcode: 0, keyboardPwdId: 123 } }; } });
  const devices = deviceFactory({ cloud, store, now }), unit = unlockFactory({ cloud, store, now, provider });
  const gate = gateFactory({ cloud, store, now }), pin = pinFactory({ cloud, store, now, key: Buffer.alloc(32, 9), providers: { ttlock: pinProvider } });
  const face = faceFactory({ cloud, store, now });
  for (const [requestId, fields] of [['unit-binding', { deviceDocId: 'unit-doc', roomId: 'room' }],
    ['gate-binding', { deviceDocId: 'gate-doc', communityId: 'community' }]]) {
    const result = await administrative({ action: 'setDeviceBinding', requestId, ...fields, enabled: true, expectedRevision: 0 });
    assert.equal(result.code, 0, JSON.stringify(result));
  }
  const confirm = () => administrative({ action: 'confirmResidency', requestId: 'confirm-residency', leaseId: 'lease', contractId: 'contract',
    userId: user._id, roomId: 'room', qualification: 'signed', signedAt: START - 1000, evidenceRef: 'synthetic-existing-confirmation',
    validFrom: START, validTo: START + 60000, expectedLeaseRevision: 0, expectedContractRevision: 0, expectedHeadRevision: 0 });
  return { clock, calls, store, administrative, devices, unit, gate, pin, face, confirm };
}
test('registration alone grants nothing; actual admin confirmation automatically enables both door scopes without a face', async () => {
  const f = await fixture();
  assert.deepEqual((await f.devices({})).data.devices, []);
  assert.notEqual((await f.unit({ deviceId: 'unit', requestId: 'before-confirmation' })).code, 0);
  assert.equal((await f.confirm()).code, 0);
  assert.deepEqual(new Set((await f.devices({})).data.devices.map(row => row.deviceId)), new Set(['unit', 'gate']));
  const opened = await f.unit({ deviceId: 'unit', requestId: 'room-open' }); assert.equal(opened.code, 0); assert.equal(opened.data.physicalStateVerified, false);
  assert.equal((await f.unit({ deviceId: 'unit', requestId: 'room-open' })).code, 0); assert.equal(f.calls.unit, 1);
  const queued = await f.gate({ action: 'request', deviceId: 'gate', requestId: 'gate-open' }); assert.equal(queued.code, 0); assert.equal(queued.data.status, 'QUEUED');
  assert.deepEqual(await f.store.find('resident_face_tasks', {}), []);
});
test('same lease drives physical PIN dates and the later face task; software expiry closes every new action', async () => {
  const f = await fixture(); assert.equal((await f.confirm()).code, 0);
  const password = await f.pin({ action: 'add', deviceId: 'unit', requestId: 'pin-add', pin: '654321' });
  assert.equal(password.code, 0, JSON.stringify(password)); assert.equal(password.data.status, 'COMMAND_ACCEPTED'); assert.equal(f.calls.pin, 1);
  const prepared = await f.face({ action: 'prepare', deviceId: 'gate' }); assert.equal(prepared.code, 0, JSON.stringify(prepared));
  assert.equal(prepared.data.validFrom, START); assert.equal(prepared.data.validTo, START + 60000); assert.equal(prepared.data.dailyHours, '24x7');
  f.clock.now = START + 60000;
  assert.deepEqual((await f.devices({})).data.devices, []);
  assert.notEqual((await f.unit({ deviceId: 'unit', requestId: 'expired-room' })).code, 0);
  assert.notEqual((await f.gate({ action: 'request', deviceId: 'gate', requestId: 'expired-gate' })).code, 0);
  assert.notEqual((await f.pin({ action: 'add', deviceId: 'unit', requestId: 'expired-pin', pin: '765432' })).code, 0);
  assert.notEqual((await f.face({ action: 'prepare', deviceId: 'gate' })).code, 0);
  assert.deepEqual(f.calls, { unit: 0, pin: 1 });
});
test('revocation invalidates queued gate work and creates cleanup facts, never claims device deletion', async () => {
  const f = await fixture(); await f.confirm();
  const queued = await f.gate({ action: 'request', deviceId: 'gate', requestId: 'pre-revoke' }); assert.equal(queued.code, 0);
  const revoked = await f.administrative({ action: 'revoke', requestId: 'revoke', leaseId: 'lease', expectedLeaseRevision: 1,
    expectedHeadRevision: 1, reason: 'synthetic cancellation' }); assert.equal(revoked.code, 0, JSON.stringify(revoked));
  const claim = await f.gate({ action: 'claim', relayKey: 'relay', token: 'synthetic-relay-token-do-not-use-000000' });
  assert.equal(claim.code, 0); assert.equal(claim.data.job, null);
  assert.deepEqual(await f.store.find('door_commands', { kind:'active' }), []);
  assert.equal((await f.store.get('door_commands', queued.data.commandId)).status, 'INVALIDATED');
  assert.equal((await f.store.get('unlockRecords', queued.data.commandId)).status, 'invalidated');
  assert.equal((await f.store.find('door_commands', {kind:'request'})).length, 1);
  assert.deepEqual((await f.devices({})).data.devices, []);
  const outbox = await f.store.find('resident_access_outbox', {}); assert.equal(outbox.length, 1); assert.equal(outbox[0].status, 'PENDING_EXTERNAL');
  assert.equal(outbox[0].revokedGrantRevision, 1); assert.deepEqual(f.calls, { unit: 0, pin: 0 });
});
test('legacy credential and initializer bypasses stay inert without loading a cloud SDK', async () => {
  for (const fn of ['getLockKey', 'openTuyaLock', 'getTuyaDynamicPassword', 'addTuyaDevice', 'syncDevices', 'dbInit']) {
    const result = await require(`../cloudfunctions/${fn}`).main({});
    assert.notEqual(result.code, 0); assert.equal(result.data, null);
  }
  for (const action of ['bind', 'unbind']) {
    const result = await require('../cloudfunctions/houseAdmin').main({ action, userId: 'tenant', houseId: 'house' });
    assert.equal(result.code, 'RESIDENT_LEASE_WORKFLOW_REQUIRED');
  }
});
