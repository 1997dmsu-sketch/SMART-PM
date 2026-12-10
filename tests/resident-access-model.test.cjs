'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createMemoryStore, createCloudStore } = require('../cloudfunctions/residentAccess/lib/store');
const { createResidentAccessService } = require('../cloudfunctions/residentAccess/lib/service');
const { createMain } = require('../cloudfunctions/residentAccess');
const { authorizeAccess, COLLECTIONS: C, deviceTarget, GRANT_FIELDS } = require('../cloudfunctions/residentAccess/lib/policy');
const APPID = 'wx_app', ADMIN = { APPID, OPENID: 'admin_openid' }, RESIDENT = { APPID, OPENID: 'tenant_openid' };
const NOW = 1800000000000;
const identity = (userId, openid, appId = APPID) => ({ _id: `wx_${createHash('sha256').update(`${appId}\0${openid}`).digest('hex')}`, appId, openid, userId, revision: 1 });
function fixture() {
  let clock = NOW;
  const users = [
    { _id: 'admin', _openid: ADMIN.OPENID, wechatAppId: APPID, role: 'admin', houses: [] },
    { _id: 'tenant', _openid: RESIDENT.OPENID, wechatAppId: APPID, role: 'user', phone: '10000000001', phoneBoundAt: NOW - 1000, houses: [] },
    { _id: 'other', _openid: 'other_openid', wechatAppId: APPID, role: 'user', phone: '10000000002', phoneBoundAt: NOW - 1000, houses: [] },
  ];
  const store = createMemoryStore({ users, rooms: [{ _id: 'room1', houseId: 'house1', communityId: 'community1' },
    { _id: 'room2', houseId: 'house2', communityId: 'community1' }], property_catalog: [{ _id: 'community1', kind: 'community' }],
  devices: [{ _id: 'unitdoc', deviceId: 'unit', houseId: 'house1', platform: 'ttlock', type: 'unit', lockId: 123, gatewayId: 456 },
    { _id: 'unitdoc2', deviceId: 'unit2', houseId: 'house2', platform: 'ttlock', type: 'unit', lockId: 234, gatewayId: 456 },
    { _id: 'gatedoc', deviceId: 'gate', houseId: 'public', platform: 'hikvision', type: 'main', relayKey: 'relay',
      doorNo: 1, expectedModel: 'DS-K1T671BM', bindingRevision: 1 }],
  tenant_auth_identities: users.map(user => identity(user._id, user._openid)) });
  const service = createResidentAccessService({ store, now: () => clock });
  let request = 0;
  const admin = (event, ctx = ADMIN) => service.handle({ requestId: `req${++request}`, ...event }, ctx);
  const confirm = (overrides = {}) => admin({ action: 'confirmResidency', leaseId: 'lease1', contractId: 'contract1',
    userId: 'tenant', roomId: 'room1', qualification: 'signed', signedAt: NOW - 500, evidenceRef: 'local-confirmation-ref',
    validFrom: NOW, validTo: NOW + 10000, expectedLeaseRevision: 0, expectedContractRevision: 0, expectedHeadRevision: 0, ...overrides });
  const bind = (overrides = {}, ctx = ADMIN) => admin({ action: 'setDeviceBinding', deviceDocId: 'unitdoc', roomId: 'room1', enabled: true, expectedRevision: 0, ...overrides }, ctx);
  const access = async (deviceDocId = 'unitdoc', overrides = {}) => authorizeAccess({ store,
    user: await store.get('users', 'tenant'), device: await store.get('devices', deviceDocId), now: clock, ...overrides });
  return { store, service, admin, confirm, bind, access, setClock: value => { clock = value; } };
}
const denied = async (promise, code) => assert.rejects(promise, error => error.code === code);

test('residentAccess: phone registration alone and public gate are not access grants', async () => {
  const f = fixture(); await f.bind();
  await f.bind({ deviceDocId: 'gatedoc', roomId: undefined, communityId: 'community1' });
  await denied(f.access(), 'ACCESS_DENIED'); await denied(f.access('gatedoc'), 'ACCESS_DENIED');
  assert.deepEqual((await f.store.get('users', 'tenant')).houses, []);
});
test('residentAccess: admin confirmation creates consistent contract, lease, head and house projection atomically', async () => {
  const f = fixture(); await f.bind(); const answer = await f.confirm(); const grant = await f.access();
  assert.equal(answer.physicalAccessVerified, false); assert.equal(answer.leaseRevision, 1);
  assert.deepEqual(Object.keys(grant).sort(), [...GRANT_FIELDS].sort()); assert.ok(Object.isFrozen(grant));
  assert.equal(grant.contractRevision, 1); assert.equal(grant.roomId, 'room1');
  assert.deepEqual((await f.store.get('users', 'tenant')).houses, ['house1']);
  assert.equal((await f.store.get(C.contracts, 'contract1')).status, 'confirmed');
});
test('residentAccess: gate eligibility uses community and live contract, no face or payment prerequisite', async () => {
  const f = fixture(); await f.bind({ deviceDocId: 'gatedoc', roomId: undefined, communityId: 'community1' }); await f.confirm();
  const grant = await f.access('gatedoc'); assert.equal(grant.leaseId, 'lease1');
  const binding = await f.store.get(C.bindings, 'gatedoc');
  await f.store.put(C.bindings, 'gatedoc', { ...binding, communityId: 'community2' });
  await denied(f.access('gatedoc'), 'LEASE_REQUIRED');
});
for (const [delta, allowed] of [[-1, false], [0, true], [9999, true], [10000, false], [10001, false]]) {
  test(`residentAccess: exact lease boundary ${delta}`, async () => {
    const f = fixture(); await f.bind(); await f.confirm(); f.setClock(NOW + delta);
    if (allowed) assert.equal((await f.access()).leaseId, 'lease1'); else await denied(f.access(), 'LEASE_REQUIRED');
  });
}
test('residentAccess: future lease does not grant early access or house projection', async () => {
  const f = fixture(); await f.bind(); await f.confirm({ validFrom: NOW + 2000 });
  await denied(f.access(), 'LEASE_REQUIRED'); assert.deepEqual((await f.store.get('users', 'tenant')).houses, []);
  f.setClock(NOW + 2000); assert.equal((await f.access()).leaseId, 'lease1');
});
test('residentAccess: editor/viewer/resident roles cannot confirm or bind', async () => {
  for (const role of ['editor', 'viewer', 'user']) {
    const f = fixture(); const admin = await f.store.get('users', 'admin'); await f.store.put('users', 'admin', { ...admin, role });
    await denied(f.bind(), 'ADMIN_REQUIRED'); await denied(f.confirm(), 'ADMIN_REQUIRED');
    assert.equal(await f.store.get(C.leases, 'lease1'), null);
  }
});
test('residentAccess: client identity, roles, timestamp status, hidden/symbol/accessor input cannot bypass boundary', async () => {
  const f = fixture(); let getterCalls = 0;
  await denied(f.admin({ action: 'setDeviceBinding', role: 'admin' }), 'INVALID_INPUT');
  const hidden = { action: 'getMyResidencies' }; Object.defineProperty(hidden, 'x', { value: true });
  await denied(f.service.handle(hidden, RESIDENT), 'INVALID_INPUT');
  await denied(f.service.handle({ action: 'getMyResidencies', [Symbol('x')]: true }, RESIDENT), 'INVALID_INPUT');
  const accessor = { action: 'getMyResidencies' }; Object.defineProperty(accessor, 'x', { enumerable: true, get() { getterCalls++; return true; } });
  await denied(f.service.handle(accessor, RESIDENT), 'INVALID_INPUT'); assert.equal(getterCalls, 0);
  await denied(f.service.handle(new Proxy({ action: 'getMyResidencies' }, {}), RESIDENT), 'INVALID_INPUT');
});
test('residentAccess: trusted APPID mismatch and missing identity mapping are denied', async () => {
  const f = fixture(); await denied(f.bind({}, { ...ADMIN, APPID: 'wrong_app' }), 'IDENTITY_UNVERIFIED');
  const mapping = identity('admin', ADMIN.OPENID); await f.store.put('tenant_auth_identities', mapping._id, { ...mapping, userId: 'other' });
  await denied(f.bind(), 'IDENTITY_UNVERIFIED');
});
test('residentAccess: duplicate user identities fail closed, no arbitrary first row', async () => {
  const f = fixture(); await f.store.put('users', 'duplicate', { ...(await f.store.get('users', 'admin')), _id: 'duplicate' });
  await denied(f.bind(), 'IDENTITY_UNVERIFIED');
});
test('residentAccess: unverified phone cannot be confirmed even by admin', async () => {
  const f = fixture(); const user = await f.store.get('users', 'tenant'); delete user.phoneBoundAt;
  await f.store.put('users', 'tenant', user); await denied(f.confirm(), 'VERIFIED_RESIDENT_REQUIRED');
});
test('residentAccess: dates outside Date representation and malformed expiry arrays reject without mutation', async () => {
  const f = fixture(); await denied(f.confirm({ validTo: Number.MAX_SAFE_INTEGER }), 'INVALID_LEASE');
  for (const list of [new Array(1), new Proxy(['lease1'], {}), Object.assign(['lease1'], { extra: 'x' })]) {
    await denied(f.admin({ action: 'expire', leaseIds: list }), 'INVALID_INPUT');
  }
  assert.equal(await f.store.get(C.leases, 'lease1'), null);
});
test('residentAccess: binding must derive correct room and route from actual server device', async () => {
  const f = fixture(); await denied(f.bind({ roomId: 'room2' }), 'ROOM_BINDING_INVALID');
  await denied(f.bind({ communityId: 'community1' }), 'INVALID_INPUT');
  const device = await f.store.get('devices', 'unitdoc'); await f.store.put('devices', 'unitdoc', { ...device, lockId: 0 });
  await denied(f.bind(), 'DEVICE_BINDING_INVALID');
});
test('residentAccess: Tuya products are outside this scope and cannot create bindings or access grants', async () => {
  const f = fixture();
  await f.store.put('devices', 'unitdoc', { _id: 'unitdoc', deviceId: 'unit', houseId: 'house1', platform: 'tuya', type: 'unit', platformDeviceId: 'outside_scope' });
  await denied(f.bind(), 'DEVICE_BINDING_INVALID');
  await f.confirm(); await denied(f.access(), 'DEVICE_BINDING_INVALID');
  assert.equal(await f.store.get(C.bindings, 'unitdoc'), null);
});
test('residentAccess: main binding requires existing community', async () => {
  const f = fixture(); await denied(f.bind({ deviceDocId: 'gatedoc', roomId: undefined, communityId: 'missing' }), 'COMMUNITY_REQUIRED');
});
test('residentAccess: existing binding updates durably capture old device scope and revision, replay is not another job', async () => {
  const f = fixture(); const first = await f.bind(); assert.equal(first.cleanupId, null);
  const event = { action: 'setDeviceBinding', requestId: 'disable_unit', deviceDocId: 'unitdoc', roomId: 'room1', enabled: false, expectedRevision: 1 };
  const answer = await f.service.handle(event, ADMIN);
  assert.deepEqual(await f.service.handle(event, ADMIN), answer);
  const job = await f.store.get(C.outbox, answer.cleanupId);
  assert.equal(job.kind, 'resident-device-revocation'); assert.equal(job.status, 'PENDING_EXTERNAL');
  assert.equal(job.deviceDocId, 'unitdoc'); assert.equal(job.roomId, 'room1');
  assert.equal(job.revokedBindingRevision, 1); assert.equal(job.newBindingRevision, 2);
  assert.equal((await f.store.find(C.outbox, {}, 50)).length, 1);
});
test('residentAccess: binding cleanup storage failure rolls back both binding and audit', async () => {
  const f = fixture(); await f.bind(); const original = f.store.transaction;
  f.store.transaction = work => original(tx => work({ ...tx, put: async (c, key, value) => {
    if (c === C.outbox) throw Error('OUTBOX_UNAVAILABLE'); return tx.put(c, key, value);
  } }));
  await assert.rejects(f.bind({ enabled: false, expectedRevision: 1 }), /OUTBOX_UNAVAILABLE/);
  assert.equal((await f.store.get(C.bindings, 'unitdoc')).revision, 1);
  assert.equal((await f.store.find(C.audit, {}, 50)).length, 1);
});
test('residentAccess: live user disable, route change and binding disable invalidate old grant', async () => {
  for (const kind of ['user', 'route', 'binding']) {
    const f = fixture(); await f.bind(); await f.confirm(); const grant = await f.access();
    if (kind === 'user') await f.store.put('users', 'tenant', { ...(await f.store.get('users', 'tenant')), enabled: false });
    if (kind === 'route') await f.store.put('devices', 'unitdoc', { ...(await f.store.get('devices', 'unitdoc')), lockId: 999 });
    if (kind === 'binding') await f.bind({ expectedRevision: 1, enabled: false });
    await assert.rejects(f.access('unitdoc', { expected: grant }));
  }
});
test('residentAccess: contract withdrawal and room remapping deny execution', async () => {
  for (const kind of ['contract', 'room']) {
    const f = fixture(); await f.bind(); await f.confirm();
    if (kind === 'contract') await f.store.put(C.contracts, 'contract1', { ...(await f.store.get(C.contracts, 'contract1')), status: 'withdrawn' });
    else await f.store.put('rooms', 'room1', { ...(await f.store.get('rooms', 'room1')), houseId: 'wrong-house' });
    await denied(f.access(), 'LEASE_REQUIRED');
  }
});
test('residentAccess: cached grants reject hidden/symbol fields without reading getters', async () => {
  const f = fixture(); await f.bind(); await f.confirm(); const grant = await f.access(); let getters = 0;
  const hidden = { ...grant }; Object.defineProperty(hidden, 'extra', { value: true });
  const symbol = { ...grant, [Symbol('extra')]: true };
  const accessor = { ...grant }; Object.defineProperty(accessor, 'leaseRevision', { enumerable: true, get() { getters++; return 1; } });
  for (const expected of [hidden, symbol, accessor]) await denied(f.access('unitdoc', { expected }), 'ACCESS_CHANGED');
  assert.equal(getters, 0);
});
test('residentAccess: same request id replays exactly, changed payload conflicts and does not advance revisions', async () => {
  const f = fixture(); const event = { action: 'setDeviceBinding', requestId: 'same_request', deviceDocId: 'unitdoc', roomId: 'room1', enabled: true, expectedRevision: 0 };
  const result = await f.service.handle(event, ADMIN); assert.deepEqual(await f.service.handle(event, ADMIN), result);
  assert.equal((await f.store.get(C.bindings, 'unitdoc')).revision, 1);
  await denied(f.service.handle({ ...event, enabled: false }, ADMIN), 'REQUEST_ID_CONFLICT');
});
test('residentAccess: concurrent confirmations against same expected head have one winner', async () => {
  const f = fixture(); const results = await Promise.allSettled([f.confirm(), f.confirm({ leaseId: 'lease2', contractId: 'contract2', roomId: 'room2' })]);
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(results.filter(x => x.status === 'rejected' && x.reason.code === 'REVISION_CONFLICT').length, 1);
  assert.equal((await f.store.get(C.heads, 'tenant')).leaseIds.length, 1);
});
test('residentAccess: overlapping same room leases rejected, distinct house confirmation preserves both', async () => {
  const f = fixture(); await f.confirm();
  await denied(f.confirm({ leaseId: 'lease2', contractId: 'contract2', expectedHeadRevision: 1 }), 'LEASE_OVERLAP');
  await f.confirm({ leaseId: 'lease2', contractId: 'contract2', roomId: 'room2', expectedHeadRevision: 1 });
  assert.deepEqual((await f.store.get('users', 'tenant')).houses, ['house1', 'house2']);
});
for (const action of ['revoke', 'end']) {
  test(`residentAccess: ${action} denies current access, preserves contract fact and records pending external cleanup`, async () => {
    const f = fixture(); await f.bind(); await f.confirm();
    const result = await f.admin({ action, leaseId: 'lease1', expectedLeaseRevision: 1, expectedHeadRevision: 1, reason: 'confirmed-local-test' });
    assert.equal(result.physicalRevocationVerified, false); assert.equal(result.cleanupStatus, 'PENDING_EXTERNAL');
    await denied(f.access(), 'LEASE_REQUIRED'); assert.deepEqual((await f.store.get('users', 'tenant')).houses, []);
    assert.equal((await f.store.get(C.contracts, 'contract1')).status, 'confirmed');
    const job = await f.store.get(C.outbox, result.cleanupId); assert.equal(job.revokedGrantRevision, 1);
    assert.deepEqual(job.actions, ['face-revoke', 'lock-password-revoke']);
  });
}
test('residentAccess: revoking one lease preserves other house and unrelated legacy projection', async () => {
  const f = fixture(); const user = await f.store.get('users', 'tenant'); await f.store.put('users', 'tenant', { ...user, houses: ['legacy'] });
  await f.confirm(); await f.confirm({ leaseId: 'lease2', contractId: 'contract2', roomId: 'room2', expectedHeadRevision: 1 });
  await f.admin({ action: 'revoke', leaseId: 'lease1', expectedLeaseRevision: 1, expectedHeadRevision: 2, reason: 'test' });
  assert.deepEqual((await f.store.get('users', 'tenant')).houses, ['legacy', 'house2']);
});
test('residentAccess: exact expiry denies without sweep; sweep records cleanup once', async () => {
  const f = fixture(); await f.bind(); await f.confirm(); f.setClock(NOW + 10000); await denied(f.access(), 'LEASE_REQUIRED');
  const result = await f.admin({ action: 'expire', leaseIds: ['lease1'] }); assert.equal(result.results[0].status, 'expired');
  assert.equal(result.results[0].cleanupStatus, 'PENDING_EXTERNAL');
  const again = await f.admin({ action: 'expire', leaseIds: ['lease1'] }); assert.equal(again.results[0].changed, false);
  assert.equal((await f.store.find(C.outbox, {}, 50)).length, 1);
});
test('residentAccess: lease update invalidates old snapshot and enqueues cleanup rather than pretending hardware update', async () => {
  const f = fixture(); await f.bind(); await f.confirm(); const grant = await f.access();
  const result = await f.confirm({ validTo: NOW + 5000, expectedLeaseRevision: 1, expectedContractRevision: 1, expectedHeadRevision: 1 });
  assert.equal(result.leaseRevision, 2); assert.ok(result.cleanupId);
  await denied(f.access('unitdoc', { expected: grant }), 'ACCESS_CHANGED'); assert.equal((await f.access()).leaseRevision, 2);
});
test('residentAccess: terminal lease id cannot be reactivated', async () => {
  const f = fixture(); await f.confirm(); await f.admin({ action: 'revoke', leaseId: 'lease1', expectedLeaseRevision: 1, expectedHeadRevision: 1, reason: 'test' });
  await denied(f.confirm({ expectedLeaseRevision: 2, expectedContractRevision: 1, expectedHeadRevision: 2 }), 'LEASE_IMMUTABLE');
});
test('residentAccess: audit failure rolls back contract, lease, head, and projection', async () => {
  const f = fixture(); const original = f.store.transaction;
  f.store.transaction = work => original(tx => work({ ...tx, put: async (c, key, value) => {
    if (c === C.audit) throw Error('AUDIT_STORAGE_UNAVAILABLE'); return tx.put(c, key, value);
  } }));
  await assert.rejects(f.confirm(), /AUDIT_STORAGE_UNAVAILABLE/);
  assert.equal(await f.store.get(C.leases, 'lease1'), null); assert.equal(await f.store.get(C.contracts, 'contract1'), null);
  assert.equal(await f.store.get(C.heads, 'tenant'), null); assert.deepEqual((await f.store.get('users', 'tenant')).houses, []);
});
test('residentAccess: resident list is own-only and never accepts a client userId', async () => {
  const f = fixture(); await f.confirm();
  const own = await f.service.handle({ action: 'getMyResidencies' }, RESIDENT); assert.equal(own.residences.length, 1);
  const other = await f.service.handle({ action: 'getMyResidencies' }, { APPID, OPENID: 'other_openid' }); assert.equal(other.residences.length, 0);
  await denied(f.service.handle({ action: 'getMyResidencies', userId: 'tenant' }, RESIDENT), 'INVALID_INPUT');
});
test('residentAccess: adapter strips _id and transaction operations remain point-only', async () => {
  let data; const doc = { get: async () => ({ data: null }), set: async x => { data = x.data; } };
  const db = { collection: () => ({ doc: () => doc }), runTransaction: work => work({ collection: () => ({ doc: () => doc }) }) };
  const store = createCloudStore(db); await store.transaction(async tx => {
    assert.deepEqual(Object.keys(tx).sort(), ['get', 'put']); await tx.put('sample', 'id', { _id: 'id', value: 1 });
  }); assert.deepEqual(data, { value: 1 });
});
test('residentAccess: cloud boundary can run completely with injected memory store and trusted context', async () => {
  const f = fixture(); const main = createMain({ cloud: { getWXContext: () => RESIDENT }, store: f.store, now: () => NOW });
  assert.deepEqual(await main({ action: 'getMyResidencies' }), { code: 0, data: { residences: [] }, msg: '' });
  assert.equal((await main({ action: 'getMyResidencies', role: 'admin' })).code, 'INVALID_INPUT');
});
test('residentAccess: unknown/missing store infrastructure is never silently bypassed', async () => {
  assert.throws(() => createCloudStore({ collection() {} }), /TRANSACTION_UNAVAILABLE/);
  const f = fixture(); const broken = { ...f.store, transaction: async () => { throw Error('DB_UNAVAILABLE'); } };
  const main = createMain({ cloud: { getWXContext: () => ADMIN }, store: broken });
  assert.equal((await main({ action: 'expire', requestId: 'request', leaseIds: ['lease1'] })).code, 'ACCESS_UNAVAILABLE');
});
test('residentAccess: optional face plan properties are snapshot-bound without becoming open prerequisites', () => {
  const base = { _id: 'd', deviceId: 'g', houseId: 'public', platform: 'hikvision', type: 'main', relayKey: 'r', doorNo: 1, expectedModel: 'DS-K1T671BM', bindingRevision: 1 };
  assert.equal(deviceTarget(base).planTemplateNo, undefined);
  assert.equal(deviceTarget({ ...base, planTemplateNo: '1', accessPlanFingerprint: 'a'.repeat(64), timeZoneOffsetMinutes: 480 }).timeZoneOffsetMinutes, 480);
  assert.throws(() => deviceTarget({ ...base, accessPlanFingerprint: 'invalid' }), /DEVICE_BINDING_INVALID/);
});
