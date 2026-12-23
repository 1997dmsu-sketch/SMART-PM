'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// The npm test command and focused runs must preload this before business code.
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload tests/support/d-network-guard.cjs before this suite');
const ROOT = path.resolve(__dirname, '..');
let networkWindow;
let suiteNetworkWindow;
test.before(() => { suiteNetworkWindow = guard.assertLoadTimeClean(); });
test.beforeEach(() => { networkWindow = guard.snapshot(); });
test.afterEach(() => guard.assertNoViolations(networkWindow, 'default gate synthetic suite'));
test.after(context => {
  guard.assertNoViolations(suiteNetworkWindow, 'default gate complete suite');
  const { blocked, forwarded } = guard.snapshot();
  context.diagnostic(`network guard: blocked=${blocked}, forwarded=${forwarded}`);
});

const copy = value => structuredClone(value);
const { createMemoryStore } = require('../cloudfunctions/unlock/lib/store');
const { deviceTarget } = require('../cloudfunctions/unlock/lib/access-policy');
const { createMain: unlockMain } = require('../cloudfunctions/unlock');
const { createMain: devicesMain } = require('../cloudfunctions/getDevices');
const { createProvider } = require('../cloudfunctions/unlock/lib/provider');
function load(relative, imports = {}, globals = {}) {
  const filename = path.join(ROOT, relative);
  const module = { exports: {} };
  const bindings = {
    require(name) {
      assert.ok(Object.hasOwn(imports, name), `Unexpected import in ${relative}: ${name}`);
      return imports[name];
    },
    module, exports: module.exports, ...globals,
  };
  const keys = Object.keys(bindings);
  vm.runInThisContext(`(function(${keys.join(',')}){${fs.readFileSync(filename, 'utf8')}\n})`, { filename })(...Object.values(bindings));
  return module.exports;
}

const USER = { _id: 'synthetic-existing-user', role: 'user', houses: ['synthetic-house'], points: 0 };
const ADMIN = { _id: 'synthetic-existing-admin', role: 'admin', houses: [], points: 0 };
const NEW_USER = { _id: 'synthetic-new-user', role: 'user', houses: [], points: 0 };
const DEFAULT_ID = 'synthetic-default-door';
const door = (id = DEFAULT_ID, name = '合成授权大门') => ({ id, deviceId: id, name, address: '合成地址' });
const privateTotal = calls => Object.values(calls.private).reduce((sum, count) => sum + count, 0);

function fixture({ runtime = {}, locks = [] } = {}) {
  // Load the actual release settings into an isolated object; never alter require.cache.
  const config = { ...load('miniprogram/config/runtime.js'), cloudEnv: 'synthetic-env', ...copy(runtime) };
  const state = { user: copy(USER), locks: copy(locks), devices: [] };
  const calls = { cloud: [], private: {}, unlockArguments: [], modals: [], toasts: [], sheets: [], storageRead: 0, storageWrite: 0 };
  const count = key => { calls.private[key] = (calls.private[key] || 0) + 1; };
  const wx = {
    cloud: { async callFunction(request) {
      calls.cloud.push(copy(request));
      if (['accountLogin', 'phoneLogin'].includes(request.name)) return { result: { code: 0, userInfo: copy(state.user) } };
      if (request.name === 'getDevices') return { result: { code: 0, data: { devices: copy(state.devices) } } };
      throw new Error('UNEXPECTED_SYNTHETIC_CLOUD_OPERATION');
    } },
    showModal(options) {
      calls.modals.push(options);
      if (options.title === '请先登录') queueMicrotask(() => {
        options.success?.({ confirm: false });
        options.complete?.();
      });
    },
    showToast(options) { calls.toasts.push(options); },
    showActionSheet(options) { calls.sheets.push(options); },
    stopPullDownRefresh() {},
    getStorageSync() { calls.storageRead++; },
    setStorageSync() { calls.storageWrite++; },
    removeStorageSync() { calls.storageWrite++; },
    switchTab() { throw new Error('UNEXPECTED_SYNTHETIC_NAVIGATION'); },
  };
  const realApi = load('miniprogram/services/api.js', {
    '../config/runtime': config,
    './demo': load('miniprogram/services/demo.js'),
  }, { wx });
  const api = {
    ...realApi,
    async getAccessOverview() { count('listLocks'); return { locks: copy(state.locks), residences: [], residencesUnavailable: false }; },
    async listLocks() { count('listLocks'); return copy(state.locks); },
    async listUnlockRecords() { count('listUnlockRecords'); return []; },
    async listFamily() { count('listFamily'); return []; },
    async unlockDevice(lock) {
      count('unlockDevice'); calls.unlockArguments.push(copy(lock));
      return { message: 'SYNTHETIC_EXECUTOR_ONLY' };
    },
  };
  const loginGate = load('miniprogram/utils/require-login.js', {}, { wx });
  let definition;
  const app = { globalData: { statusBarHeight: 20, openFamily: false } };
  load('miniprogram/pages/unlock/index.js', {
    '../../services/api': api,
    '../../utils/require-login': loginGate,
    '../../utils/access-cards': load('miniprogram/utils/access-cards.js'),
    '../../utils/layout': { getNavigationLayout: () => ({ statusBarHeight: 20, navHeight: 44, navSideWidth: 104 }) },
  }, { wx, Page(value) { definition = value; }, getApp: () => app });
  const page = {
    ...definition, data: copy(definition.data),
    setData(patch) { Object.assign(this.data, patch); },
    getTabBar: () => ({ setData() {} }),
  };
  async function login(user = USER, method = 'password') {
    state.user = copy(user);
    if (method === 'phone') return realApi.loginWithPhone('synthetic-phone-code');
    return realApi.loginWithPassword({ username: 'synthetic.user', password: 'Synthetic-password-7856' });
  }
  const confirmations = () => calls.modals.filter(modal => modal.title === '确认开门');
  return { config, state, calls, realApi, api, page, login, confirmations };
}

test('release default is shared by existing and future accounts without changing profiles, roles or storage', async () => {
  const f = fixture();
  const expected = { name: '栖山苑大门', deviceId: '' };
  assert.equal(f.config.mode, 'live');
  assert.equal(f.config.allowDeviceOperations, true);
  assert.equal(f.config.allowResidentFaceOperations, true);
  assert.equal(f.realApi.residentFaceEnabled(), true);
  assert.equal(f.config.checkinFaceTestEntry, false);
  await assert.rejects(f.realApi.getCheckinFaceConfig(), /暂未开放/);
  await assert.rejects(f.realApi.uploadTestFace({}), /暂未开放/);
  assert.equal(f.config.allowLockCredentialOperations, false);
  assert.equal(f.realApi.lockCredentialEnabled(), false);
  assert.deepEqual(f.realApi.getDefaultGate(), expected);
  const sourceUsers = [copy(USER), copy(ADMIN), copy(NEW_USER)];
  const before = copy(sourceUsers);
  for (const [index, user] of sourceUsers.entries()) {
    await f.login(user, index === 2 ? 'phone' : 'password');
    const profile = await f.realApi.getProfile();
    const gate = f.realApi.getDefaultGate();
    assert.deepEqual(gate, expected);
    assert.notEqual(gate, f.config.defaultGate);
    gate.name = '合成页面修改'; gate.deviceId = 'synthetic-untrusted-id';
    assert.deepEqual(f.realApi.getDefaultGate(), expected, 'a returned object cannot change the next account preference');
    assert.deepEqual(await f.realApi.getProfile(), profile);
    assert.equal(profile.role, user.role);
    assert.deepEqual(profile.houses, user.houses);
    f.realApi.logout();
  }
  assert.deepEqual(sourceUsers, before);
  assert.deepEqual(f.config.defaultGate, expected);
  assert.deepEqual(f.calls.cloud.map(request => request.name), ['accountLogin', 'accountLogin', 'phoneLogin']);
  assert.equal(f.calls.storageRead + f.calls.storageWrite, 0);
  assert.equal(privateTotal(f.calls), 0);
});

test('0.2.15 live runtime keeps face enrollment and remote opening open while credential reads and writes stay closed before dispatch', async () => {
  const f = fixture();
  assert.equal(f.config.mode, 'live');
  assert.equal(f.config.allowDeviceOperations, true);
  assert.equal(f.config.allowResidentFaceOperations, true);
  assert.equal(f.config.residentFaceProtocol, 'profile-v1');
  assert.equal(f.config.allowLockCredentialOperations, false);
  assert.equal(f.config.checkinFaceTestEntry, false);
  assert.equal(f.config.testPropertyPreset, false);
  assert.equal(f.realApi.residentFaceEnabled(), true);
  assert.equal(f.realApi.lockCredentialEnabled(), false);

  const gate = { deviceId: 'synthetic-face-gate', name: '合成人脸门禁', location: '合成南门', platform: 'hikvision',
    type: 'main', houseId: 'public', canEnrollFace: true, supportRemote: true, status: 'online' };
  const door = { deviceId: 'synthetic-credential-door', name: '合成房门', location: '合成1203', platform: 'ttlock',
    type: 'unit', houseId: 'synthetic-house', canManagePassword: true, supportRemote: true, status: 'online' };
  f.state.devices = [gate, door];
  await f.login();

  const overview = await f.realApi.getAccessOverview();
  const byId = id => overview.locks.find(lock => lock.deviceId === id);
  assert.equal(byId('synthetic-face-gate').canEnrollFace, true, 'face eligibility is not withdrawn by the credential switch');
  assert.equal(byId('synthetic-face-gate').supportRemote, true);
  assert.equal(byId('synthetic-credential-door').canManagePassword, false, 'the live runtime hides the credential capability');
  assert.equal(byId('synthetic-credential-door').supportRemote, true);

  f.state.locks = overview.locks;
  await f.page.onShow();
  assert.deepEqual(Array.from(f.page.data.faceGates, lock => lock.deviceId), ['synthetic-face-gate']);
  assert.deepEqual(f.page.data.passwordDoors, [], 'the unlock page shows no credential entry');
  assert.equal(f.page.data.accessCards.some(card => card.canOpen), true);

  const cloudBefore = f.calls.cloud.length;
  await assert.rejects(f.realApi.listLockCredentials('synthetic-credential-door'), /暂未开放/);
  await assert.rejects(f.realApi.getLockCredentialStatus('synthetic-command'), /暂未开放/);
  await assert.rejects(f.realApi.changeLockCredential({ action: 'change', deviceId: 'synthetic-credential-door',
    credentialId: 'synthetic-credential', revision: 1, requestId: 'synthetic-request', pin: '123456' }), /暂未开放/);
  assert.equal(f.calls.cloud.length, cloudBefore, 'credential calls must not dispatch while the switch is off');

  await f.page.manageLockPassword({ currentTarget: { dataset: { id: 'synthetic-credential-door' } } });
  assert.equal(f.calls.toasts.at(-1).title, '房门改密暂未开放');
  assert.equal(f.calls.cloud.length, cloudBefore);
});

test('onLoad and onShow reapply the real shared preference without adding authorized locks', async () => {
  const f = fixture({ locks: [door('synthetic-other-door')] });
  for (const [index, user] of [USER, ADMIN, NEW_USER].entries()) {
    await f.login(user, index === 2 ? 'phone' : 'password');
    const profile = await f.realApi.getProfile();
    await (index === 0 ? f.page.onLoad({}) : f.page.onShow());
    assert.deepEqual(f.page.data.defaultGate, { name: '栖山苑大门', deviceId: '' });
    assert.deepEqual(f.page.data.locks, f.state.locks);
    assert.deepEqual(await f.realApi.getProfile(), profile);
    f.page.data.defaultGate.name = 'synthetic local change';
    f.realApi.logout();
  }
  assert.equal(f.calls.storageRead + f.calls.storageWrite, 0);
  assert.equal(f.calls.private.unlockDevice || 0, 0);
});

test('guest can see the preference but all load and open actions retain the real login gate', async () => {
  const f = fixture({ locks: [door()] });
  await f.page.onLoad({});
  assert.deepEqual(f.page.data.defaultGate, { name: '栖山苑大门', deviceId: '' });
  f.page.data.locks = [door()];
  await f.page.onShow();
  await f.page.primaryUnlock();
  await f.page.onUnlock({ currentTarget: { dataset: { id: DEFAULT_ID } } });
  await f.page.openFamily();
  assert.deepEqual(f.page.data.locks, []);
  assert.equal(privateTotal(f.calls), 0);
  assert.equal(f.calls.cloud.length, 0);
  assert.equal(f.calls.storageRead + f.calls.storageWrite, 0);
  assert.equal(f.confirmations().length, 0);
  assert.ok(f.calls.modals.some(modal => modal.title === '请先登录'));
});

test('unknown real device ID never falls back to a same-name authorized door', async () => {
  const f = fixture({ locks: [door('synthetic-same-name-door', '栖山苑大门')] });
  await f.login(); await f.page.onLoad({});
  await f.page.primaryUnlock();
  assert.equal(f.page.data.defaultGate.deviceId, '');
  assert.deepEqual(f.page.data.locks, f.state.locks);
  assert.equal(f.calls.toasts.length, 1);
  assert.equal(f.calls.sheets.length, 0);
  assert.equal(f.confirmations().length, 0);
  assert.equal(f.calls.private.unlockDevice || 0, 0);
});

test('missing, ambiguous or partly matching IDs cannot open the default or fall back to another door', async () => {
  const cases = [
    [],
    [door('synthetic-other-door')],
    [door('synthetic-same-name-door', '栖山苑大门')],
    [{ ...door(), deviceId: 'synthetic-other-door' }],
    [{ ...door(), id: 'synthetic-other-door' }],
    [{ id: DEFAULT_ID, name: '栖山苑大门' }],
    [{ deviceId: DEFAULT_ID, name: '栖山苑大门' }],
    [door(), door(DEFAULT_ID, '合成重复记录')],
  ];
  for (const locks of cases) {
    const f = fixture({ runtime: { defaultGate: { name: '栖山苑大门', deviceId: DEFAULT_ID } }, locks });
    await f.login(); await f.page.onLoad({});
    await f.page.primaryUnlock();
    assert.deepEqual(f.page.data.locks, locks);
    assert.equal(f.calls.toasts.length, 1);
    assert.equal(f.calls.sheets.length, 0);
    assert.equal(f.confirmations().length, 0);
    assert.equal(f.calls.private.unlockDevice || 0, 0);
  }
});

test('a unique exact authorized ID still requires confirmation; cancel is zero and confirm calls only the fake executor once', async () => {
  const target = door(DEFAULT_ID, '合成设备名称无需与偏好相同');
  const f = fixture({ runtime: { defaultGate: { name: '栖山苑大门', deviceId: DEFAULT_ID } }, locks: [door('synthetic-other-door'), target] });
  await f.login(); await f.page.onLoad({});
  await f.page.primaryUnlock();
  assert.equal(f.confirmations().length, 1);
  assert.match(f.confirmations()[0].content, /栖山苑大门/);
  assert.equal(f.calls.private.unlockDevice || 0, 0);
  await f.confirmations()[0].success({ confirm: false });
  assert.equal(f.calls.private.unlockDevice || 0, 0);
  await f.page.primaryUnlock();
  assert.equal(f.confirmations().length, 2);
  await f.confirmations()[1].success({ confirm: true });
  assert.equal(f.calls.private.unlockDevice, 1);
  assert.deepEqual(f.calls.unlockArguments, [target]);
  assert.equal(f.page.data.pendingId, '');
});

test('logout while default confirmation is open blocks execution and clears private data', async () => {
  const f = fixture({ runtime: { defaultGate: { name: '栖山苑大门', deviceId: DEFAULT_ID } }, locks: [door()] });
  await f.login(); await f.page.onLoad({});
  await f.page.primaryUnlock();
  const modal = f.confirmations()[0];
  assert.ok(modal);
  f.realApi.logout();
  await modal.success({ confirm: true });
  assert.equal(f.calls.private.unlockDevice || 0, 0);
  assert.deepEqual(f.page.data.locks, []);
  assert.equal(f.page.data.pendingId, '');
});

test('an old default confirmation cannot cross a new epoch for the same or another account', async () => {
  for (const replacement of [USER, NEW_USER]) {
    const f = fixture({ runtime: { defaultGate: { name: '栖山苑大门', deviceId: DEFAULT_ID } }, locks: [door()] });
    await f.login(); await f.page.onLoad({});
    await f.page.primaryUnlock();
    const modal = f.confirmations()[0];
    assert.ok(modal);
    const previousEpoch = f.realApi.getLoginEpoch();
    f.realApi.logout(); await f.login(replacement);
    assert.notEqual(f.realApi.getLoginEpoch(), previousEpoch);
    await modal.success({ confirm: true });
    assert.equal(f.calls.private.unlockDevice || 0, 0);
    assert.deepEqual(f.page.data.locks, []);
    assert.equal(f.page.data.pendingId, '');
  }
});

test('explicit selection of another authorized row retains the existing confirmation flow', async () => {
  const selected = door('synthetic-explicit-other-door', '合成其他已授权门');
  const f = fixture({ locks: [door('synthetic-first-door'), selected] });
  await f.login(); await f.page.onLoad({});
  await f.page.onUnlock({ currentTarget: { dataset: { id: selected.id } } });
  assert.equal(f.calls.private.unlockDevice || 0, 0);
  assert.equal(f.confirmations().length, 1);
  assert.match(f.confirmations()[0].content, /确认打开“门锁”/);
  await f.confirmations()[0].success({ confirm: true });
  assert.deepEqual(f.calls.unlockArguments, [selected]);
});

test('real API reads authorized devices and an explicitly closed operations switch blocks writes', async () => {
  const f = fixture({ runtime: { allowDeviceOperations: false } });
  await f.login();
  f.state.devices = [{ deviceId: 'synthetic-authorized-door', name: '合成授权设备', location: '合成地址' }];
  const before = f.calls.cloud.length;
  assert.deepEqual(await f.realApi.listLocks(), [{ ...f.state.devices[0], id: 'synthetic-authorized-door', address: '合成地址', status: undefined }]);
  assert.deepEqual(f.calls.cloud.slice(before).map(request => request.name), ['getDevices']);
  f.state.devices = [];
  assert.deepEqual(await f.realApi.listLocks(), []);
  const beforeUnlock = f.calls.cloud.length;
  await assert.rejects(f.realApi.unlockDevice(door()), /暂时无法开门/);
  assert.equal(f.calls.cloud.length, beforeUnlock);
  assert.equal(f.config.allowDeviceOperations, false);
  f.realApi.logout();
  await assert.rejects(f.realApi.listLocks(), error => error.code === 'AUTH_REQUIRED');
  assert.equal(f.calls.cloud.length, beforeUnlock);
});

function countingStore(raw, calls) {
  return {
    async get(collection, id) { calls.reads += 1; return raw.get(collection, id); },
    async find(collection, filter, limit) { calls.reads += 1; return raw.find(collection, filter, limit); },
    async put(collection, id, value) { calls.writes += 1; return raw.put(collection, id, value); },
    async transaction(work) {
      return raw.transaction(async tx => work({
        async get(collection, id) { calls.reads += 1; return tx.get(collection, id); },
        async put(collection, id, value) { calls.writes += 1; return tx.put(collection, id, value); },
      }));
    },
  };
}

function backendFixture() {
  const state = { context: { OPENID: 'synthetic-openid-user', APPID: 'synthetic-app' }, now: 1000, ids: 0 };
  const user = { _id: 'synthetic-user-doc', _openid: 'synthetic-openid-user', wechatAppId: 'synthetic-app', role: 'user', phone: '13000000000', phoneBoundAt: 10, houses: [] };
  const admin = { _id: 'synthetic-admin-doc', _openid: 'synthetic-openid-admin', wechatAppId: 'synthetic-app', role: 'admin', phone: '13000000000', phoneBoundAt: 10, houses: [] };
  const newcomer = { _id: 'synthetic-new-user-doc', _openid: 'synthetic-openid-new-user', wechatAppId: 'synthetic-app', role: 'user', phone: '13000000000', phoneBoundAt: 10, houses: [] };
  const main = { _id: 'synthetic-public-doc', deviceId: 'synthetic-public-door', type: 'main', platform: 'hikvision', houseId: 'public', relayKey: 'relay', doorNo: 1, expectedModel: 'DS-K1T671BM', bindingRevision: 1, deviceName: '栖山苑大门' };
  const unit = { _id: 'synthetic-bound-doc', deviceId: 'synthetic-bound-door', type: 'unit', platform: 'ttlock', houseId: 'synthetic-house', lockId: 102, gatewayId: 5, deviceName: '房产门', status: 'online' };
  const other = { _id: 'synthetic-other-doc', deviceId: 'synthetic-other-door', type: 'unit', platform: 'ttlock', houseId: 'synthetic-other-house', lockId: 103, gatewayId: 5, deviceName: '他人房门' };
  const unbound = { _id: 'synthetic-default-doc', deviceId: DEFAULT_ID, type: 'unit', platform: 'ttlock', houseId: 'synthetic-unbound-house', lockId: 104, gatewayId: 5, deviceName: '栖山苑大门' };
  const seed = {
    users: [user, admin, newcomer],
    devices: [main, unit, other, unbound],
    rooms: [
      { _id: 'synthetic-house', houseId: 'synthetic-house', communityId: 'qsy', community: '栖山苑', roomNo: '1203' },
      { _id: 'synthetic-other-house', houseId: 'synthetic-other-house', communityId: 'other', community: '合成其他项目', roomNo: '9999' },
    ],
    resident_leases: [
      { _id: 'lease-1', userId: user._id, roomId: 'synthetic-house', houseId: 'synthetic-house', communityId: 'qsy', status: 'active', qualification: 'signed', revision: 1, validFrom: 500, validTo: 3000, contractId: 'contract-1', contractRevision: 1 },
    ],
    tenancy_contracts: [
      { _id: 'contract-1', leaseId: 'lease-1', userId: user._id, roomId: 'synthetic-house', houseId: 'synthetic-house', communityId: 'qsy', status: 'confirmed', qualification: 'signed', revision: 1, validFrom: 500, validTo: 3000, signedAt: 400, evidenceRef: 'synthetic-contract-evidence' },
    ],
    resident_access_heads: [
      { _id: user._id, userId: user._id, revision: 1, leaseIds: ['lease-1'] },
      { _id: admin._id, userId: admin._id, revision: 1, leaseIds: [] },
      { _id: newcomer._id, userId: newcomer._id, revision: 1, leaseIds: [] },
    ],
    resident_device_bindings: [
      { _id: main._id, schemaVersion: 1, enabled: true, revision: 1, deviceDocId: main._id, deviceId: main.deviceId, scope: 'main', roomId: null, houseId: 'public', communityId: 'qsy', target: deviceTarget(main) },
      { _id: unit._id, schemaVersion: 1, enabled: true, revision: 1, deviceDocId: unit._id, deviceId: unit.deviceId, scope: 'unit', roomId: 'synthetic-house', houseId: 'synthetic-house', communityId: 'qsy', target: deviceTarget(unit) },
      { _id: other._id, schemaVersion: 1, enabled: true, revision: 1, deviceDocId: other._id, deviceId: other.deviceId, scope: 'unit', roomId: 'synthetic-other-house', houseId: 'synthetic-other-house', communityId: 'other', target: deviceTarget(other) },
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
  const calls = { reads: 0, writes: 0, fetches: 0 };
  const raw = createMemoryStore(seed);
  const store = countingStore(raw, calls);
  const cloud = { getWXContext: () => state.context };
  const provider = createProvider({ store, now: () => state.now, fetch: async () => { calls.fetches += 1; throw new Error('UNEXPECTED_SYNTHETIC_DEVICE_REQUEST'); } });
  const getDevices = devicesMain({ cloud, store, now: () => state.now });
  const unlock = unlockMain({ cloud, store, provider, now: () => state.now, randomId: () => `command-${++state.ids}` });
  return { state, calls, getDevices, unlock };
}

test('lease-authorized getDevices shows only own unit plus community gate, and unauthorized unlock performs no fetch or write', async () => {
  const f = backendFixture();
  // A resident with a valid lease sees only their own unit and their community main gate,
  // never another resident's device and never the unbound DEFAULT_ID. Discovery never writes.
  const view = await f.getDevices({});
  assert.equal(view.code, 0);
  assert.deepEqual(view.data.devices.map(device => device.deviceId).sort(), ['synthetic-bound-door', 'synthetic-public-door']);
  assert.ok(!view.data.devices.some(device => device.deviceId === DEFAULT_ID));
  assert.equal(f.calls.writes, 0);
  // An admin without a valid lease does not bypass the lease: they see nothing.
  f.state.context = { OPENID: 'synthetic-openid-admin', APPID: 'synthetic-app' };
  const adminView = await f.getDevices({});
  assert.equal(adminView.code, 0); assert.deepEqual(adminView.data.devices, []);
  // Unlocking the unbound DEFAULT_ID is denied with no provider fetch and no write.
  f.state.context = { OPENID: 'synthetic-openid-user', APPID: 'synthetic-app' };
  const fetchesBefore = f.calls.fetches; const writesBefore = f.calls.writes;
  const denied = await f.unlock({ deviceId: DEFAULT_ID, requestId: 'r' });
  assert.notEqual(denied.code, 0);
  assert.equal(f.calls.fetches, fetchesBefore); assert.equal(f.calls.writes, writesBefore);
  // An empty identity is rejected before any database read.
  const readsBefore = f.calls.reads;
  f.state.context = { OPENID: '', APPID: 'synthetic-app' };
  assert.notEqual((await f.getDevices({})).code, 0);
  assert.equal(f.calls.reads, readsBefore);
});
