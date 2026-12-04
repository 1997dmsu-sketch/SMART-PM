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
  assert.equal(f.config.allowDeviceOperations, false);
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

test('real API still reads getDevices without inserting the preference and keeps release device operations disabled', async () => {
  const f = fixture();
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

function backendFixture() {
  const state = {
    openid: 'synthetic-openid-user',
    users: [
      { ...copy(USER), _openid: 'synthetic-openid-user' },
      { ...copy(ADMIN), _openid: 'synthetic-openid-admin' },
      { ...copy(NEW_USER), _openid: 'synthetic-openid-new-user' },
    ],
    devices: [
      { _id: 'synthetic-public', deviceId: 'synthetic-public-door', deviceName: '合成公共门', houseId: 'public', sortOrder: 1 },
      { _id: 'synthetic-bound', deviceId: 'synthetic-bound-door', deviceName: '合成房产门', houseId: 'synthetic-house', sortOrder: 2 },
      { _id: 'synthetic-default', deviceId: DEFAULT_ID, deviceName: '栖山苑大门', houseId: 'synthetic-unbound-house', sortOrder: 3 },
    ],
  };
  const calls = { fetch: 0, writes: 0, collections: [] };
  const matches = (row, filter) => Object.entries(filter).every(([key, value]) => {
    if (key === '$or') return value.some(branch => matches(row, branch));
    if (value && Object.hasOwn(value, 'syntheticIn')) return value.syntheticIn.includes(row[key]);
    return row[key] === value;
  });
  const db = {
    command: { in: values => ({ syntheticIn: copy(values) }) },
    collection(name) {
      calls.collections.push(name);
      assert.ok(['users', 'devices'].includes(name), 'Denied requests must not access token or log collections');
      function query(filter = {}, ordering) {
        return {
          where: next => query(next, ordering),
          orderBy: (field, direction) => query(filter, { field, direction }),
          async get() {
            const rows = state[name].filter(row => matches(row, filter)).map(copy);
            if (ordering) rows.sort((a, b) => (a[ordering.field] - b[ordering.field]) * (ordering.direction === 'desc' ? -1 : 1));
            return { data: rows };
          },
          add() { calls.writes++; throw new Error('UNEXPECTED_SYNTHETIC_WRITE'); },
          doc() { return { update() { calls.writes++; throw new Error('UNEXPECTED_SYNTHETIC_WRITE'); } }; },
        };
      }
      return query();
    },
  };
  const cloud = { init() {}, database: () => db, getWXContext: () => ({ OPENID: state.openid }) };
  const quietConsole = { error() {}, warn() {} };
  const getDevices = load('cloudfunctions/getDevices/index.js', { 'wx-server-sdk': cloud }, { console: quietConsole }).main;
  const unlock = load('cloudfunctions/unlock/index.js', {
    'wx-server-sdk': cloud,
    'node-fetch': async () => { calls.fetch++; throw new Error('UNEXPECTED_SYNTHETIC_DEVICE_REQUEST'); },
    crypto: require('node:crypto'),
  }, { console: quietConsole, URLSearchParams });
  return { state, calls, getDevices, unlock: unlock.main };
}

test('real getDevices retains public/house/admin filtering and default display creates no backend permissions', async () => {
  const f = backendFixture();
  const before = copy({ users: f.state.users, devices: f.state.devices });
  for (const [openid, expected] of [
    ['synthetic-openid-user', ['synthetic-public-door', 'synthetic-bound-door']],
    ['synthetic-openid-admin', ['synthetic-public-door', 'synthetic-bound-door', DEFAULT_ID]],
    ['synthetic-openid-new-user', ['synthetic-public-door']],
    ['synthetic-openid-without-user-record', ['synthetic-public-door']],
  ]) {
    f.state.openid = openid;
    const result = await f.getDevices({ defaultGate: { name: '栖山苑大门', deviceId: DEFAULT_ID } });
    assert.equal(result.code, 0);
    assert.deepEqual(result.data.devices.map(device => device.deviceId), expected);
  }
  f.state.openid = 'synthetic-openid-user';
  const denied = await f.unlock({ deviceId: DEFAULT_ID, defaultGate: { name: '栖山苑大门', deviceId: DEFAULT_ID } });
  assert.equal(denied.code, 403);
  f.state.openid = '';
  assert.equal((await f.unlock({ deviceId: 'synthetic-public-door' })).code, 403);
  assert.equal(f.calls.fetch, 0);
  assert.equal(f.calls.writes, 0);
  assert.deepEqual({ users: f.state.users, devices: f.state.devices }, before);
});
