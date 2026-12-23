'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const ROOT = path.resolve(__dirname, '..');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the independent network guard');
let baseline;
test.before(() => { baseline = guard.assertLoadTimeClean(); });
test.after(() => guard.assertNoViolations(baseline, 'resident access uses only synthetic database and transport'));

function load(relative, imports, globals = {}) {
  const module = { exports: {} };
  const bindings = { module, exports: module.exports, require(name) {
    assert.ok(Object.hasOwn(imports, name), `Unexpected import ${name}`);
    return imports[name];
  }, ...globals };
  const file = path.join(ROOT, relative);
  vm.runInThisContext(`(function(${Object.keys(bindings).join(',')}){${fs.readFileSync(file, 'utf8')}\n})`, { filename: file })(...Object.values(bindings));
  return module.exports;
}
const copy = value => structuredClone(value);
const { createMemoryStore } = require('../cloudfunctions/unlock/lib/store');
const { deviceTarget } = require('../cloudfunctions/unlock/lib/access-policy');
const { createMain: unlockMain } = require('../cloudfunctions/unlock');
const { createMain: devicesMain } = require('../cloudfunctions/getDevices');
const { createProvider } = require('../cloudfunctions/unlock/lib/provider');
const { TABLE } = require('../cloudfunctions/unlock/lib/service');
const USER_ID = 'synthetic-user-doc';
const OPENID = 'synthetic-user';
const APPID = 'synthetic-app';
const HOUSE1 = 'synthetic-house-1';
const HOUSE_OTHER = 'synthetic-other-house';
function countingStore(raw, calls) {
  return {
    async get(collection, id) { calls.reads.push(collection); return raw.get(collection, id); },
    async find(collection, filter, limit) { calls.reads.push(collection); return raw.find(collection, filter, limit); },
    async put(collection, id, value) { calls.writes.push({ collection, id }); return raw.put(collection, id, value); },
    async transaction(work) {
      return raw.transaction(async tx => work({
        async get(collection, id) { calls.reads.push(collection); return tx.get(collection, id); },
        async put(collection, id, value) { calls.writes.push({ collection, id }); return tx.put(collection, id, value); },
      }));
    },
  };
}
function residentSeed() {
  const user = { _id: USER_ID, _openid: OPENID, wechatAppId: APPID, role: 'user', phone: '13000000000', phoneBoundAt: 10, houses: [HOUSE1] };
  const unit = { _id: 'synthetic-room-doc', deviceId: 'synthetic-room-door', deviceName: '旧房间名', type: 'unit', platform: 'ttlock', lockId: 102, gatewayId: 5, houseId: HOUSE1, status: 'online' };
  const main = { _id: 'synthetic-public-doc', deviceId: 'synthetic-public-door', deviceName: '栖山苑大门', type: 'main', platform: 'hikvision', houseId: 'public', relayKey: 'relay', doorNo: 1, expectedModel: 'DS-K1T671BM', bindingRevision: 1 };
  const other = { _id: 'synthetic-other-doc', deviceId: 'synthetic-other-door', deviceName: '其他住户房间', type: 'unit', platform: 'ttlock', lockId: 103, gatewayId: 5, houseId: HOUSE_OTHER, status: 'online' };
  return {
    users: [user],
    devices: [main, unit, other],
    rooms: [
      { _id: HOUSE1, houseId: HOUSE1, communityId: 'qsy', community: '栖山苑', roomNo: '1203' },
      { _id: HOUSE_OTHER, houseId: HOUSE_OTHER, communityId: 'other', community: '合成其他项目', roomNo: '9999' },
    ],
    resident_leases: [
      { _id: 'lease-1', userId: USER_ID, roomId: HOUSE1, houseId: HOUSE1, communityId: 'qsy', status: 'active', qualification: 'signed', revision: 1, validFrom: 500, validTo: 3000, contractId: 'contract-1', contractRevision: 1 },
    ],
    tenancy_contracts: [
      { _id: 'contract-1', leaseId: 'lease-1', userId: USER_ID, roomId: HOUSE1, houseId: HOUSE1, communityId: 'qsy', status: 'confirmed', qualification: 'signed', revision: 1, validFrom: 500, validTo: 3000, signedAt: 400, evidenceRef: 'synthetic-contract-evidence' },
    ],
    resident_access_heads: [{ _id: USER_ID, userId: USER_ID, revision: 1, leaseIds: ['lease-1'] }],
    resident_device_bindings: [
      { _id: main._id, schemaVersion: 1, enabled: true, revision: 1, deviceDocId: main._id, deviceId: main.deviceId, scope: 'main', roomId: null, houseId: 'public', communityId: 'qsy', target: deviceTarget(main) },
      { _id: unit._id, schemaVersion: 1, enabled: true, revision: 1, deviceDocId: unit._id, deviceId: unit.deviceId, scope: 'unit', roomId: HOUSE1, houseId: HOUSE1, communityId: 'qsy', target: deviceTarget(unit) },
      { _id: other._id, schemaVersion: 1, enabled: true, revision: 1, deviceDocId: other._id, deviceId: other.deviceId, scope: 'unit', roomId: HOUSE_OTHER, houseId: HOUSE_OTHER, communityId: 'other', target: deviceTarget(other) },
    ],
    resident_access_config: [{ _id: 'main', revision: 1, enabled: true, remoteUnlockEnabled: true, passwordDispatchEnabled: true }],
    door_command_config: [{ _id: 'main', revision: 1, enabled: true, dispatchEnabled: true }],
    resident_face_config: [{ _id: 'main', enabled: true, dispatchEnabled: false }],
    sys_config: [
      { _id: 'cfg-1', key: 'ttlock_client_id', value: 'SYNTHETIC_CLIENT_ID' },
      { _id: 'cfg-2', key: 'ttlock_client_secret', value: 'SYNTHETIC_CLIENT_SECRET' },
      { _id: 'cfg-3', key: 'ttlock_username', value: 'SYNTHETIC_ACCOUNT' },
      { _id: 'cfg-4', key: 'ttlock_password_md5', value: 'SYNTHETIC_PASSWORD_HASH' },
    ],
  };
}
function recordsMain(raw, state, calls) {
  const db = { collection(name) {
    const q = { filter: {}, ordering: null, maximum: 100 };
    const query = {
      where(filter) { q.filter = filter; return query; },
      orderBy(field, direction) { q.ordering = { field, direction }; return query; },
      limit(value) { q.maximum = value; return query; },
      async get() {
        calls.recordQueries.push({ collection: name, limit: q.maximum });
        const rows = await raw.find(name, q.filter, q.maximum);
        if (q.ordering) rows.sort((a, b) => (a[q.ordering.field] - b[q.ordering.field]) * (q.ordering.direction === 'desc' ? -1 : 1));
        return { data: rows };
      },
    };
    return query;
  } };
  const cloud = { init() {}, database: () => db, getWXContext: () => state.context };
  return load('cloudfunctions/unlockRecords/index.js', { 'wx-server-sdk': cloud }, { console: { error() {}, warn() {} } }).main;
}
async function addOwnedUnit(f, { houseId, roomNo, lockId, deviceId }) {
  const docId = `doc-${deviceId}`;
  const leaseId = `lease-${houseId}`;
  const contractId = `contract-${houseId}`;
  const device = { _id: docId, deviceId, type: 'unit', platform: 'ttlock', lockId, gatewayId: 5, houseId, status: 'online' };
  await f.store.put('rooms', houseId, { _id: houseId, houseId, communityId: 'qsy', community: '栖山苑', roomNo });
  await f.store.put('devices', docId, device);
  await f.store.put('resident_device_bindings', docId, { _id: docId, schemaVersion: 1, enabled: true, revision: 1, deviceDocId: docId, deviceId, scope: 'unit', roomId: houseId, houseId, communityId: 'qsy', target: deviceTarget(device) });
  await f.store.put('resident_leases', leaseId, { _id: leaseId, userId: USER_ID, roomId: houseId, houseId, communityId: 'qsy', status: 'active', qualification: 'signed', revision: 1, validFrom: 500, validTo: 3000, contractId, contractRevision: 1 });
  await f.store.put('tenancy_contracts', contractId, { _id: contractId, leaseId, userId: USER_ID, roomId: houseId, houseId, communityId: 'qsy', status: 'confirmed', qualification: 'signed', revision: 1, validFrom: 500, validTo: 3000, signedAt: 400, evidenceRef: 'synthetic-contract-evidence' });
  const head = await f.store.get('resident_access_heads', USER_ID);
  await f.store.put('resident_access_heads', USER_ID, { ...head, leaseIds: [...head.leaseIds, leaseId] });
  return device;
}
function backend() {
  const state = { context: { OPENID, APPID }, now: 1000, ids: 0, failOpenTransport: false, failOpenJson: false, openHttpStatus: 0 };
  const calls = { reads: [], writes: [], fetches: [], recordQueries: [] };
  const raw = createMemoryStore(residentSeed());
  const store = countingStore(raw, calls);
  const cloud = { getWXContext: () => state.context };
  async function syntheticFetch(url, options) {
    calls.fetches.push({ url, method: options.method });
    const auth = url.endsWith('/oauth2/token');
    if (auth) return { ok: true, status: 200, json: async () => ({ access_token: 'SYNTHETIC_TOKEN' }) };
    if (state.failOpenTransport) throw new Error('SYNTHETIC_SENSITIVE_TRANSPORT_REASON');
    const status = state.openHttpStatus || 200;
    return { ok: status >= 200 && status < 300, status, json: async () => {
      if (state.failOpenJson) throw new Error('SYNTHETIC_JSON_ERROR');
      return Object.hasOwn(state, 'openResponse') ? state.openResponse : { errcode: 0 };
    } };
  }
  function makeUnlock(storeArg) {
    const provider = createProvider({ store: storeArg, fetch: syntheticFetch, now: () => state.now });
    return unlockMain({ cloud, store: storeArg, provider, now: () => state.now, randomId: () => `command-${++state.ids}` });
  }
  const unlock = makeUnlock(store);
  const devices = devicesMain({ cloud, store, now: () => state.now });
  const records = recordsMain(raw, state, calls);
  async function patch(collection, id, fields) { await raw.put(collection, id, { ...(await raw.get(collection, id)), ...fields }); }
  return { state, calls, store: raw, cloud, devices, unlock, records, patch, rebuildUnlock: makeUnlock };
}

test('authorized device overview includes only the current resident actual room and preserves device IDs', async () => {
  const f = backend(); const result = await f.devices({});
  assert.equal(result.code, 0);
  assert.deepEqual(result.data.devices.map(row => row.deviceId), ['synthetic-public-door', 'synthetic-room-door']);
  assert.deepEqual(result.data.residences, [{ houseId: HOUSE1, community: '栖山苑', roomNo: '1203', displayName: '栖山苑 · 1203房' }]);
  assert.equal(result.data.devices[1].name, '旧房间名');
  assert.equal(result.data.devices[1].roomNo, '1203');
  assert.equal(result.data.residencesUnavailable, false);
  assert.equal(f.calls.writes.length, 0);
});
test('multiple owned rooms are all returned without choosing the first room', async () => {
  const f = backend();
  await addOwnedUnit(f, { houseId: 'synthetic-house-2', roomNo: '1204', lockId: 104, deviceId: 'synthetic-room-door-2' });
  const result = await f.devices({});
  assert.deepEqual(result.data.residences.map(row => row.roomNo), ['1203', '1204']);
  assert.deepEqual(result.data.devices.map(row => row.deviceId), ['synthetic-public-door', 'synthetic-room-door', 'synthetic-room-door-2']);
});
test('admin role does not bypass the lease or leak other residents room metadata', async () => {
  const f = backend(); await f.patch('users', USER_ID, { role: 'admin' });
  const result = await f.devices({});
  assert.equal(result.data.isAdmin, true);
  assert.deepEqual(result.data.devices.map(row => row.deviceId), ['synthetic-public-door', 'synthetic-room-door']);
  assert.deepEqual(result.data.residences.map(row => row.roomNo), ['1203']);
  assert.ok(!JSON.stringify(result).includes('9999'));
});
test('an absent or malformed room record fails closed and never invents a guessed room', async () => {
  const f = backend();
  await f.store.put('rooms', HOUSE1, { _id: HOUSE1 });
  const result = await f.devices({});
  assert.equal(result.code, 0);
  assert.deepEqual(result.data.devices, []);
  assert.deepEqual(result.data.residences, []);
  assert.ok(!JSON.stringify(result).includes('1203'));
});
test('a room metadata outage fails closed instead of inventing or silently filtering', async () => {
  const f = backend();
  const broken = { ...f.store, transaction: work => f.store.transaction(tx => work({ ...tx,
    get: async (collection, id) => { if (collection === 'rooms') throw new Error('SYNTHETIC_ROOMS_UNAVAILABLE'); return tx.get(collection, id); },
  })) };
  const devices = devicesMain({ cloud: f.cloud, store: broken, now: () => f.state.now });
  assert.equal((await devices({})).code, 'ACCESS_SERVICE_UNAVAILABLE');
});
test('unknown identities cannot query even public devices without a WeChat identity', async () => {
  const f = backend(); f.state.context = { OPENID: '', APPID };
  assert.equal((await f.devices({})).code, 'WX_IDENTITY_REQUIRED'); assert.equal(f.calls.reads.length, 0);
});
test('an unbound account receives no invented room, barrier or even a public gate', async () => {
  const f = backend();
  await f.patch('resident_access_heads', USER_ID, { leaseIds: [] });
  const result = await f.devices({});
  assert.equal(result.code, 0);
  assert.deepEqual(result.data.devices, []);
  assert.deepEqual(result.data.residences, []);
  assert.equal(f.calls.writes.length, 0);
});
test('valid ttlock unit lease unlock succeeds with server-owned method and unverified physical state', async () => {
  const f = backend();
  const result = await f.unlock({ deviceId: 'synthetic-room-door', requestId: 'request-1' });
  assert.equal(result.code, 0);
  assert.equal(result.data.status, 'COMMAND_ACCEPTED');
  assert.equal(result.data.physicalStateVerified, false);
  assert.equal(result.data.retryAllowed, false);
  assert.match(result.msg, /请现场确认/);
  assert.equal(f.calls.fetches.length, 2, 'one auth and exactly one open request; no retries');
  const records = await f.store.find('unlockRecords', { commandId: result.data.commandId }, 10);
  assert.equal(records.length, 1);
  assert.equal(records[0].source, 'miniprogram'); assert.equal(records[0].method, 'remote');
  assert.equal(records[0].status, 'command_accepted'); assert.equal(records[0].success, true);
  assert.equal(records[0].physicalStateVerified, false); assert.equal(typeof records[0].requestId, 'string');
});
test('audit insertion failure after device success never returns a false command failure', async () => {
  const f = backend();
  const broken = { ...f.store, transaction: work => f.store.transaction(tx => work({ ...tx,
    put: async (collection, id, value) => {
      if (collection === 'unlockRecords' && value && value.status === 'command_accepted') throw new Error('SYNTHETIC_AUDIT_UNAVAILABLE');
      return tx.put(collection, id, value);
    },
  })) };
  const result = await f.rebuildUnlock(broken)({ deviceId: 'synthetic-room-door', requestId: 'request-1' });
  assert.equal(result.code, 0); assert.equal(result.data.auditRecorded, false);
  assert.equal(result.data.status, 'COMMAND_ACCEPTED');
  assert.equal(f.calls.fetches.length, 2);
});
test('a single accepted command commits exactly one ledger record and never rewrites device metadata', async () => {
  const f = backend();
  const result = await f.unlock({ deviceId: 'synthetic-room-door', requestId: 'request-1' });
  assert.equal(result.code, 0);
  const records = await f.store.find('unlockRecords', { commandId: result.data.commandId }, 10);
  assert.equal(records.length, 1);
  assert.equal(records[0].success, true); assert.equal(records[0].status, 'command_accepted');
  const written = new Set(f.calls.writes.map(write => write.collection));
  assert.ok([...written].every(collection => collection === 'resident_unlock_commands' || collection === 'unlockRecords'));
});
test('open transport failure is an unknown outcome recorded without leaking the transport reason', async () => {
  const f = backend(); f.state.failOpenTransport = true;
  const result = await f.unlock({ deviceId: 'synthetic-room-door', requestId: 'request-1' });
  assert.equal(result.code, 'PLATFORM_RESULT_UNKNOWN');
  const records = await f.store.find('unlockRecords', { commandId: result.data.commandId }, 10);
  assert.equal(records.length, 1);
  assert.equal(records[0].success, null); assert.equal(records[0].status, 'unknown_no_retry');
  assert.equal(records[0].source, 'miniprogram');
  assert.doesNotMatch(JSON.stringify({ result, records }), /SYNTHETIC_SENSITIVE_TRANSPORT_REASON/);
});
test('only an explicit platform success with a numeric zero code can become an accepted command', async () => {
  for (const openResponse of [{}, null, [], { errcode: null }, { errcode: '0' }]) {
    const f = backend(); f.state.openResponse = openResponse;
    const result = await f.unlock({ deviceId: 'synthetic-room-door', requestId: 'request-1' });
    assert.equal(result.code, 'PLATFORM_RESULT_UNKNOWN');
    const records = await f.store.find('unlockRecords', { commandId: result.data.commandId }, 10);
    assert.equal(records.length, 1);
    assert.equal(records[0].success, null); assert.equal(records[0].status, 'unknown_no_retry');
    assert.equal(f.calls.fetches.length, 2, 'one authentication and exactly one open request; no retries');
  }
});
test('HTTP failure, unreadable response and lost open transport remain unknown without retries', async () => {
  for (const settings of [{ openHttpStatus: 500 }, { failOpenJson: true }, { failOpenTransport: true }]) {
    const f = backend(); Object.assign(f.state, settings);
    const result = await f.unlock({ deviceId: 'synthetic-room-door', requestId: 'request-1' });
    assert.equal(result.code, 'PLATFORM_RESULT_UNKNOWN');
    const records = await f.store.find('unlockRecords', { commandId: result.data.commandId }, 10);
    assert.equal(records[0].success, null);
    assert.equal(records[0].status, 'unknown_no_retry');
    assert.equal(f.calls.fetches.length, 2);
    assert.doesNotMatch(JSON.stringify({ result, records }), /SYNTHETIC_SENSITIVE|SYNTHETIC_JSON/);
    const list = await f.records({ limit: 20 });
    assert.equal(list.data.records[0].status, 'unknown_no_retry');
    assert.equal(list.data.records[0].success, null);
  }
});
test('an explicit platform rejection is a distinct device rejection, never accepted or unknown', async () => {
  const f = backend(); f.state.openResponse = { errcode: -1, errmsg: 'SYNTHETIC_PLATFORM_REJECTION' };
  const result = await f.unlock({ deviceId: 'synthetic-room-door', requestId: 'request-1' });
  assert.equal(result.code, 'DEVICE_REJECTED');
  const records = await f.store.find('unlockRecords', { commandId: result.data.commandId }, 10);
  assert.equal(records[0].success, false); assert.equal(records[0].status, 'device_rejected');
  assert.equal(f.calls.fetches.length, 2);
  assert.doesNotMatch(JSON.stringify({ result, records }), /SYNTHETIC_PLATFORM_REJECTION/);
});
test('Tuya is rejected before transport with zero outbound calls', async () => {
  const f = backend();
  await f.patch('devices', 'synthetic-room-doc', { platform: 'tuya', platformDeviceId: 'synthetic-platform-device' });
  const result = await f.unlock({ deviceId: 'synthetic-room-door', requestId: 'request-1' });
  assert.equal(result.code, 'DEVICE_BINDING_INVALID');
  assert.equal(f.calls.fetches.length, 0); assert.equal(f.calls.writes.length, 0);
});
test('missing, unknown, Hikvision and other platforms are rejected with zero outbound API calls', async () => {
  for (const platform of [undefined, '', 'hikvision', 'tuya', 'other']) {
    const f = backend(); await f.patch('devices', 'synthetic-room-doc', { platform });
    const result = await f.unlock({ deviceId: 'synthetic-room-door', requestId: 'request-1' });
    assert.equal(result.code, 'DEVICE_BINDING_INVALID');
    assert.equal(f.calls.fetches.length, 0); assert.equal(f.calls.writes.length, 0);
  }
});
test('an unauthorized or ambiguous device cannot cause a command or ledger write', async () => {
  const ambiguous = backend();
  await ambiguous.store.put('devices', 'synthetic-room-doc-dup', { _id: 'synthetic-room-doc-dup', deviceId: 'synthetic-room-door', type: 'unit', platform: 'ttlock', lockId: 999, gatewayId: 5, houseId: HOUSE1 });
  const ambiguousResult = await ambiguous.unlock({ deviceId: 'synthetic-room-door', requestId: 'request-1' });
  assert.equal(ambiguousResult.code, 'DEVICE_NOT_UNIQUE');
  assert.equal(ambiguous.calls.fetches.length, 0); assert.equal(ambiguous.calls.writes.length, 0);
  const unauthorized = backend();
  const unauthorizedResult = await unauthorized.unlock({ deviceId: 'synthetic-other-door', requestId: 'request-1' });
  assert.equal(unauthorizedResult.code, 'LEASE_REQUIRED');
  assert.equal(unauthorized.calls.fetches.length, 0); assert.equal(unauthorized.calls.writes.length, 0);
});
test('invalid device IDs are rejected before database or transport access', async () => {
  for (const deviceId of ['', null, 1, '../door', 'door\n', 'door with spaces']) {
    const f = backend();
    assert.equal((await f.unlock({ deviceId, requestId: 'request-1' })).code, 'INVALID_INPUT');
    assert.equal(f.calls.reads.length, 0); assert.equal(f.calls.fetches.length, 0);
  }
});
test('records return only this account server-marked platform remote requests', async () => {
  const f = backend();
  for (const row of [
    { _id: 'ok', _openid: OPENID, source: 'miniprogram', method: 'remote', status: 'command_accepted', success: true, deviceName: '合成门', createdAt: 2000 },
    { _id: 'rejected', _openid: OPENID, source: 'miniprogram', method: 'remote', status: 'device_rejected', success: false, createdAt: 1900 },
    { _id: 'legacy', _openid: OPENID, method: 'remote', success: true, createdAt: 1800 },
    { _id: 'face', _openid: OPENID, source: 'device', method: 'face', success: true, createdAt: 1700 },
    { _id: 'other', _openid: 'synthetic-other-user', source: 'miniprogram', method: 'remote', success: true, createdAt: 1600 },
  ]) await f.store.put('unlockRecords', row._id, row);
  const result = await f.records({ limit: 20 });
  assert.equal(result.code, 0); assert.deepEqual(result.data.records.map(row => row.id), ['ok', 'rejected']);
  assert.deepEqual(result.data.records.map(row => row.status), ['command_accepted', 'device_rejected']);
  assert.ok(result.data.records.every(row => row.physicalStateVerified === false));
  assert.equal(f.calls.writes.length, 0);
});
test('records reject unauthenticated reads and clamp externally supplied query limits', async () => {
  const f = backend();
  f.state.context = { OPENID: '', APPID };
  assert.equal((await f.records({ limit: 5000 })).code, 403);
  assert.equal(f.calls.recordQueries.length, 0);
  f.state.context = { OPENID, APPID };
  await f.records({ limit: 5000 });
  assert.equal(f.calls.recordQueries.at(-1).limit, 100);
  await f.records({ limit: -1 });
  assert.equal(f.calls.recordQueries.at(-1).limit, 10);
});

function pageFixture() {
  const state = { authenticated: true, epoch: 1, overview: {
    locks: [{ id: 'synthetic-room-door', deviceId: 'synthetic-room-door', name: '栖山苑 1203房门', houseId: 'synthetic-house-1', type: 'unit' }],
    residences: [{ houseId: 'synthetic-house-1', community: '栖山苑', roomNo: '1203', displayName: '栖山苑 · 1203房' }],
  } };
  const calls = { modals: [], commands: [] };
  const wx = { showModal: options => calls.modals.push(options), stopPullDownRefresh() {}, showToast() {} };
  const api = {
    isDemo: () => false, isAuthenticated: () => state.authenticated, getLoginEpoch: () => state.epoch,
    getProfile: async () => state.authenticated ? { _id: 'synthetic-user', authenticated: true, houses: ['synthetic-house-1'] } : null,
    getDefaultGate: () => ({ name: '栖山苑大门', deviceId: '' }),
    getAccessOverview: async () => copy(state.overview), listUnlockRecords: async () => [],
    unlockDevice: async lock => { calls.commands.push(copy(lock)); return { message: '合成指令已接受' }; },
  };
  const gate = load('miniprogram/utils/require-login.js', {}, { wx });
  let definition;
  load('miniprogram/pages/unlock/index.js', { '../../services/api': api, '../../utils/require-login': gate,
    '../../utils/access-cards': load('miniprogram/utils/access-cards.js', {}),
    '../../utils/layout': { getNavigationLayout: () => ({ statusBarHeight: 20, navHeight: 44, navSideWidth: 104 }) } }, {
    wx, getApp: () => ({ globalData: { statusBarHeight: 20 } }), Page: value => { definition = value; },
  });
  const page = { ...definition, data: copy(definition.data), setData(patch) { Object.assign(this.data, patch); }, getTabBar: () => ({ setData() {} }) };
  return { page, state, calls };
}
test('the residence UI uses cloud-owned room display data and retains only real authorized locks', async () => {
  const f = pageFixture(); await f.page.onLoad({});
  assert.equal(f.page.data.community, '栖山苑'); assert.match(f.page.data.residenceSummary, /1203/);
  assert.deepEqual(f.page.data.locks, f.state.overview.locks);
  assert.equal(f.page.data.locks.some(row => /道闸/.test(row.name)), false);
  assert.equal(f.calls.commands.length, 0);
});
test('customer cards have one permission-bound action path and unavailable barrier has no executable ID', () => {
  const template = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/unlock/index.wxml'), 'utf8');
  assert.doesNotMatch(template, /bindtap="primaryUnlock"/);
  assert.doesNotMatch(template, /class="unlock-hero"/);
  assert.match(template, /accessCards/);
  assert.match(template, /data-card-key="\{\{item\.key\}\}"/);
  const action = template.match(/<button\b[^>]*\bbindtap="onUnlock"[^>]*>/)?.[0];
  assert.ok(action); assert.match(action, /wx:if="\{\{item\.canOpen\}\}"/);
  const unavailable = template.match(/<text\b[^>]*\bwx:else\b[^>]*>无权限<\/text>/)?.[0];
  assert.ok(unavailable); assert.doesNotMatch(unavailable, /bindtap=|data-card-key=|<button/);
  const helper = load('miniprogram/utils/access-cards.js', {});
  const barrier = helper.buildAccessCards({ locks: [], residences: [], defaultGate: { name: '栖山苑大门', deviceId: '' } }).find(card => card.kind === 'barrier');
  assert.ok(barrier); assert.equal(barrier.name, '栖山苑道闸');
  assert.equal(barrier.canOpen, false); assert.equal(barrier.deviceId, ''); assert.equal(barrier.actionLabel, '无权限');
  assert.equal((template.match(/bindtap="onUnlock"/g) || []).length, 1);
  assert.doesNotMatch(template, /待配置|>\s*远程开门\s*</); assert.match(template, /开门记录/);
});
test('the unified row operation requires confirmation and dispatches exactly once', async () => {
  const f = pageFixture(); await f.page.onLoad({});
  await f.page.onUnlock({ currentTarget: { dataset: { id: 'synthetic-room-door' } } });
  assert.equal(f.calls.commands.length, 0); assert.equal(f.calls.modals.length, 1);
  await f.calls.modals[0].success({ confirm: true });
  assert.equal(f.calls.commands.length, 1); assert.equal(f.calls.commands[0].deviceId, 'synthetic-room-door');
});
test('missing room metadata has an explicit label rather than a guessed room number', async () => {
  const f = pageFixture(); f.state.overview.residences = []; f.state.overview.residencesUnavailable = true;
  await f.page.onLoad({}); assert.match(f.page.data.residenceSummary, /房间/); assert.doesNotMatch(f.page.data.residenceSummary, /1203/);
});
test('getDevices store never sends an empty where({}) to CloudBase', async () => {
  const wheres = [];
  const db = {
    collection() {
      const query = {
        filterSet: false,
        where(filter) {
          wheres.push(filter);
          if (!filter || Object.keys(filter).length === 0) throw new Error('CloudBase rejects empty where({})');
          this.filterSet = true;
          return this;
        },
        limit() { return this; },
        async get() { return { data: [{ _id: 'dev-1', deviceId: 'dev-1' }] }; },
      };
      return query;
    },
    async runTransaction(work) { return work(db); },
  };
  const store = require('../cloudfunctions/getDevices/lib/store').createCloudStore(db);
  const all = await store.find('devices', {}, 10);
  assert.equal(all.length, 1);
  assert.equal(wheres.length, 0, 'an empty filter must not call where()');
  const filtered = await store.find('devices', { platform: 'ttlock' }, 10);
  assert.equal(filtered.length, 1);
  assert.deepEqual(wheres, [{ platform: 'ttlock' }]);
});
test('cloud store treats a -1 does-not-exist document error as a missing optional document', async () => {
  const db = {
    collection() { return { doc() { return { async get() {
      const error = new Error('document.get:fail document with _id main does not exist');
      error.code = -1;
      throw error;
    } }; } }; },
    async runTransaction(work) { return work(db); },
  };
  const store = require('../cloudfunctions/getDevices/lib/store').createCloudStore(db);
  assert.equal(await store.get('resident_face_config', 'main'), null);
});
