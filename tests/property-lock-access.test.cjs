'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const guard = globalThis.__DSH_D_NETWORK_GUARD__ || require('./support/d-network-guard.cjs');
const baseline = guard.assertLoadTimeClean();
test.after(() => guard.assertNoViolations(baseline, 'property lock access tests stay local'));

function lock(deviceId, extra = {}) {
  return { id: deviceId, deviceId, name: 'synthetic ' + deviceId, address: 'synthetic-address',
    status: 'online', platform: 'ttlock', type: 'unit', houseId: 'house-1', supportRemote: true, ...extra };
}
const event = dataset => ({ currentTarget: { dataset } });
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  const state = {
    authenticated: true,
    demo: false,
    epoch: 1,
    userId: 'synthetic-user',
    faceEnabled: true,
    credentialEnabled: true,
    overviewLocks: [],
    getOverview: null
  };
  const calls = { private: {}, modals: [], toasts: [], navigation: [], storageRead: 0, storageWrite: 0 };
  const count = name => { calls.private[name] = (calls.private[name] || 0) + 1; };
  const api = {
    isDemo: () => state.demo,
    isAuthenticated: () => state.authenticated,
    getLoginEpoch: () => state.authenticated ? state.epoch : null,
    getProfile: async () => state.authenticated ? { authenticated: true, _id: state.userId } : null,
    propertyDetailsEnabled: () => false,
    residentFaceEnabled: () => state.faceEnabled,
    lockCredentialEnabled: () => state.credentialEnabled,
    getProperty: async () => { count('getProperty'); return { id: 'property-1', name: 'synthetic property', rooms: [] }; },
    getAccessOverview: async () => {
      count('getAccessOverview');
      return state.getOverview ? state.getOverview() : { locks: state.overviewLocks };
    },
    listMeters: async () => { count('listMeters'); throw Error('Meter API must stay unused'); },
    listLocks: async () => { count('listLocks'); throw Error('Account-wide lock list must stay unused'); }
  };
  const wx = {
    showModal(options) {
      calls.modals.push(options);
      if (options.title === '请先登录') queueMicrotask(() => {
        if (options.success) options.success({ confirm: false });
        if (options.complete) options.complete();
      });
    },
    showToast(options) { calls.toasts.push(options); },
    getStorageSync() { calls.storageRead++; return ''; },
    setStorageSync() { calls.storageWrite++; },
    navigateTo(options) { calls.navigation.push(options.url); },
    switchTab(options) { calls.navigation.push(options.url); },
    navigateBack() { calls.navigation.push('back'); },
    stopPullDownRefresh() {},
    showActionSheet() {}
  };
  function load(file, requires = {}, globals = {}) {
    const module = { exports: {} };
    const keys = [...Object.keys(globals), 'require', 'module', 'exports', 'wx'];
    const values = [...Object.values(globals), id => {
      if (Object.prototype.hasOwnProperty.call(requires, id)) return requires[id];
      throw new Error('unexpected import ' + id);
    }, module, module.exports, wx];
    vm.runInThisContext(`(function(${keys.join(',')}){${fs.readFileSync(file, 'utf8')}\n})`, { filename: file })(...values);
    return module.exports;
  }
  const gate = load(path.join(ROOT, 'miniprogram/utils/require-login.js'));
  let definition;
  load(path.join(ROOT, 'miniprogram/pages/property/index.js'), {
    '../../services/api': api,
    '../../utils/require-login': gate,
    '../../utils/access-cards': require('../miniprogram/utils/access-cards'),
    '../../utils/layout': { getNavigationLayout: () => ({ statusBarHeight: 20, navHeight: 44, navSideWidth: 104 }) }
  }, {
    Page: value => { definition = value; },
    getApp: () => ({ globalData: { statusBarHeight: 20 } }),
    getCurrentPages: () => [{ route: 'pages/property/index', options: {} }]
  });
  const page = { ...definition, data: structuredClone(definition.data), setData(values) { Object.assign(this.data, values); } };
  return { page, api, state, calls };
}

test('property template removes device tabs, meter views and add-device entry; entries are permission-gated', () => {
  const markup = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/property/index.wxml'), 'utf8');
  const script = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/property/index.js'), 'utf8');
  const style = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/property/index.wxss'), 'utf8');
  const source = markup + script + style;
  for (const banned of [/device-tabs/, /deviceTabs/, /deviceType/, /changeDeviceType/, /电表/, /水表/,
    /listMeters/, /meterReadingsEnabled/, /listLocks/, /添加设备/, /add-device/, /下方门锁栏/]) {
    assert.doesNotMatch(source, banned);
  }
  assert.match(markup, /wx:if="\{\{loading \|\| error \|\| locks\.length\}\}"/);
  assert.match(markup, /bindtap="loadLocks"/);
  assert.match(markup, /wx:if="\{\{item\.canOpen\}\}"[^>]*bindtap="openLock"/);
  assert.match(markup, /wx:if="\{\{item\.canEnrollFace\}\}"[^>]*data-id="\{\{item\.deviceId\}\}"[^>]*bindtap="openResidentFace"/);
  assert.match(markup, /wx:if="\{\{item\.canManagePassword\}\}"[^>]*data-id="\{\{item\.deviceId\}\}"[^>]*bindtap="openRoomPassword"/);
  assert.doesNotMatch(markup, /租期密码/);
  assert.match(markup, /bindtap="openRoomPassword">房门改密<\/button>/);
  assert.match(markup, /item\.id !== 'unlock' \|\| canOpenAny/);
  assert.match(script, /getAccessOverview/);
  assert.match(script, /resolveAuthorizedLock/);
  assert.match(script, /canOpenRemotely/);
});

test('empty lock permissions expose no lock area and no related entries', async () => {
  const f = fixture();
  await f.page.onShow();
  assert.equal(f.page.data.loading, false);
  assert.equal(f.page.data.error, '');
  assert.deepEqual(f.page.data.locks, []);
  assert.equal(f.page.data.canOpenAny, false);
  assert.equal(f.page.data.canEnrollFace, false);
  assert.equal(f.page.data.canManagePassword, false);
  assert.equal(f.calls.private.getAccessOverview, 1);
  assert.equal(f.calls.private.listMeters || 0, 0);
  assert.equal(f.calls.private.listLocks || 0, 0);
  assert.deepEqual(f.calls.navigation, []);
});

test('property loads only uniquely authorized lock records during the initial load', async () => {
  const f = fixture();
  const openable = lock('lock-1', { canManagePassword: true });
  const noRemote = lock('lock-2', { supportRemote: false });
  const duplicate = lock('lock-3');
  f.state.overviewLocks = [openable, noRemote, duplicate, { ...duplicate },
    { id: 'alias-4', deviceId: 'lock-4' }, { deviceId: 'lock-5' }, lock('bad id'), null, {}];
  await f.page.onLoad();
  assert.deepEqual(Array.from(f.page.data.locks, item => item.deviceId), ['lock-1', 'lock-2']);
  assert.equal(f.page.data.locks[0].canOpen, true);
  assert.equal(f.page.data.locks[0].canManagePassword, true);
  assert.equal(f.page.data.locks[1].canOpen, false);
  assert.equal(f.page.data.canOpenAny, true);
  assert.equal(f.calls.private.listMeters || 0, 0);
  assert.equal(f.calls.private.listLocks || 0, 0);
});

test('lock load failure clears old authorization and refreshing does not show stale locks', async () => {
  const f = fixture();
  f.state.overviewLocks = [lock('lock-1')];
  await f.page.onShow();
  assert.equal(f.page.data.locks.length, 1);
  let release;
  f.state.getOverview = () => new Promise(resolve => { release = resolve; });
  const pending = f.page.loadLocks();
  await tick();
  assert.equal(f.page.data.loading, true);
  assert.deepEqual(f.page.data.locks, []);
  assert.equal(f.page.data.canOpenAny, false);
  release({ locks: [lock('lock-old')] });
  await pending;
  assert.equal(f.page.data.locks[0].deviceId, 'lock-old');
  f.state.getOverview = async () => { throw Error('[getDevices] HTTP 403，错误码 -501000'); };
  await f.page.loadLocks();
  assert.equal(f.page.data.error, '门锁暂时无法加载，请重试');
  assert.deepEqual(f.page.data.locks, []);
  assert.equal(f.page.data.canOpenAny, false);
  assert.equal(f.page.data.canEnrollFace, false);
  assert.equal(f.page.data.canManagePassword, false);
  assert.equal(f.page.data.loading, false);
  f.state.getOverview = null;
  f.state.overviewLocks = [lock('lock-2', { supportRemote: false })];
  await f.page.loadLocks();
  assert.equal(f.page.data.error, '');
  assert.deepEqual(Array.from(f.page.data.locks, item => item.deviceId), ['lock-2']);
  assert.equal(f.page.data.canOpenAny, false);
});

test('late lock responses cannot restore authorization after logout, account switch or newer refresh', async () => {
  const loggedOut = fixture();
  let releaseLogout;
  loggedOut.state.getOverview = () => new Promise(resolve => { releaseLogout = resolve; });
  const oldLogout = loggedOut.page.loadLocks();
  await tick();
  assert.equal(loggedOut.calls.private.getAccessOverview, 1);
  loggedOut.state.authenticated = false;
  loggedOut.state.epoch += 1;
  await loggedOut.page.onShow();
  releaseLogout({ locks: [lock('stale-logout')] });
  await oldLogout;
  assert.deepEqual(loggedOut.page.data.locks, []);
  assert.equal(loggedOut.page.data.canOpenAny, false);

  const switched = fixture();
  let releaseSwitch;
  switched.state.getOverview = () => new Promise(resolve => { releaseSwitch = resolve; });
  const oldSwitch = switched.page.loadLocks();
  await tick();
  assert.equal(switched.calls.private.getAccessOverview, 1);
  switched.state.epoch += 2;
  switched.state.userId = 'synthetic-other-user';
  releaseSwitch({ locks: [lock('stale-switch')] });
  await oldSwitch;
  assert.deepEqual(switched.page.data.locks, []);
  assert.equal(switched.page.data.canOpenAny, false);

  const refreshed = fixture();
  let releaseRefresh;
  let first = true;
  refreshed.state.getOverview = () => {
    if (first) { first = false; return new Promise(resolve => { releaseRefresh = resolve; }); }
    return Promise.resolve({ locks: [lock('fresh-lock')] });
  };
  const oldRefresh = refreshed.page.loadLocks();
  await tick();
  assert.equal(refreshed.calls.private.getAccessOverview, 1);
  await refreshed.page.loadLocks();
  assert.deepEqual(Array.from(refreshed.page.data.locks, item => item.deviceId), ['fresh-lock']);
  releaseRefresh({ locks: [lock('stale-refresh')] });
  await oldRefresh;
  assert.deepEqual(Array.from(refreshed.page.data.locks, item => item.deviceId), ['fresh-lock']);
});

test('open-only locks show only the open entry and recheck authorization before navigation', async () => {
  const f = fixture();
  f.state.overviewLocks = [lock('open-1', { canEnrollFace: true, canManagePassword: false, supportRemote: true })];
  await f.page.onShow();
  const item = f.page.data.locks[0];
  assert.equal(item.canOpen, true);
  assert.equal(item.canEnrollFace, false);
  assert.equal(item.canManagePassword, false);
  assert.equal(f.page.data.canOpenAny, true);
  assert.equal(f.page.data.canEnrollFace, false);
  assert.equal(f.page.data.canManagePassword, false);

  await f.page.openLock(event({ id: 'open-1' }));
  assert.equal(f.calls.private.getAccessOverview, 2);
  assert.deepEqual(f.calls.navigation, ['/pages/unlock/index']);

  f.calls.navigation.length = 0;
  f.state.overviewLocks = [lock('open-2')];
  await f.page.openLock(event({ id: 'open-1' }));
  assert.equal(f.calls.private.getAccessOverview, 3);
  assert.deepEqual(f.calls.navigation, []);
  assert.deepEqual(Array.from(f.page.data.locks, value => value.deviceId), ['open-2']);
  assert.equal(f.calls.modals.at(-1).title, '暂无可开门门锁');

  f.state.overviewLocks = [lock('open-1', { supportRemote: false })];
  await f.page.loadLocks();
  assert.equal(f.page.data.canOpenAny, false);
  f.calls.navigation.length = 0;
  await f.page.openAction(event({ id: 'unlock', label: '开门' }));
  assert.deepEqual(f.calls.navigation, []);
  assert.equal(f.calls.modals.at(-1).title, '暂无可开门门锁');

  f.state.overviewLocks = [lock('open-1')];
  await f.page.loadLocks();
  f.calls.navigation.length = 0;
  await f.page.openAction(event({ id: 'unlock', label: '开门' }));
  assert.deepEqual(f.calls.navigation, ['/pages/unlock/index']);
});

test('gate face enrollment and room password entries use their own switches and eligibility', async () => {
  const f = fixture();
  const gate = lock('gate-1', { platform: 'hikvision', type: 'main', houseId: 'public',
    supportRemote: false, canEnrollFace: true, canManagePassword: true });
  const door = lock('door-1', { platform: 'ttlock', type: 'unit', houseId: 'house-1',
    supportRemote: false, canEnrollFace: true, canManagePassword: true });
  const wrongGate = lock('wrong-gate', { platform: 'ttlock', type: 'main', houseId: 'public',
    supportRemote: false, canEnrollFace: true, canManagePassword: true });
  const wrongDoor = lock('wrong-door', { platform: 'hikvision', type: 'unit', houseId: 'house-1',
    supportRemote: false, canEnrollFace: true, canManagePassword: true });
  f.state.overviewLocks = [gate, door, wrongGate, wrongDoor];
  await f.page.onShow();
  const byId = id => f.page.data.locks.find(item => item.deviceId === id);
  assert.equal(byId('gate-1').canOpen, false);
  assert.equal(byId('gate-1').canEnrollFace, true);
  assert.equal(byId('gate-1').canManagePassword, false);
  assert.equal(byId('door-1').canOpen, false);
  assert.equal(byId('door-1').canEnrollFace, false);
  assert.equal(byId('door-1').canManagePassword, true);
  assert.equal(byId('wrong-gate').canEnrollFace, false);
  assert.equal(byId('wrong-gate').canManagePassword, false);
  assert.equal(byId('wrong-door').canEnrollFace, false);
  assert.equal(byId('wrong-door').canManagePassword, false);
  assert.equal(f.page.data.canEnrollFace, true);
  assert.equal(f.page.data.canManagePassword, true);

  f.state.faceEnabled = false;
  await f.page.loadLocks();
  assert.equal(f.page.data.canEnrollFace, false);
  assert.equal(f.page.data.canManagePassword, true);
  let overviewCalls = f.calls.private.getAccessOverview;
  await f.page.openResidentFace();
  assert.equal(f.calls.private.getAccessOverview, overviewCalls);
  assert.match(f.calls.modals.at(-1).content, /暂未开放/);
  f.state.faceEnabled = true;
  f.state.credentialEnabled = false;
  await f.page.loadLocks();
  assert.equal(f.page.data.canEnrollFace, true);
  assert.equal(f.page.data.canManagePassword, false);
  overviewCalls = f.calls.private.getAccessOverview;
  await f.page.openRoomPassword();
  assert.equal(f.calls.private.getAccessOverview, overviewCalls);
  assert.match(f.calls.modals.at(-1).content, /暂未开放/);
  f.state.credentialEnabled = true;
  await f.page.loadLocks();

  await f.page.openResidentFace();
  assert.deepEqual(f.calls.navigation, ['/pages/resident-face/index?id=gate-1']);
  f.calls.navigation.length = 0;
  await f.page.openRoomPassword();
  assert.deepEqual(f.calls.navigation, ['/pages/lock-password/index?id=door-1']);

  f.state.overviewLocks = [gate, lock('gate-2', { platform: 'hikvision', type: 'main',
    houseId: 'public', supportRemote: false, canEnrollFace: true })];
  await f.page.loadLocks();
  f.calls.navigation.length = 0;
  await f.page.openResidentFace();
  assert.deepEqual(f.calls.navigation, ['/pages/unlock/index']);

  f.state.overviewLocks = [door, lock('door-2', { platform: 'ttlock', type: 'unit',
    houseId: 'house-1', supportRemote: false, canManagePassword: true })];
  await f.page.loadLocks();
  f.calls.navigation.length = 0;
  await f.page.openRoomPassword();
  assert.deepEqual(f.calls.navigation, ['/pages/unlock/index']);
});

test('face and password entries re-fetch, reject revoked or duplicate authorization and never leak late results', async () => {
  const f = fixture();
  const gate = lock('gate-1', { platform: 'hikvision', type: 'main', houseId: 'public',
    supportRemote: false, canEnrollFace: true });
  const door = lock('door-1', { platform: 'ttlock', type: 'unit', houseId: 'house-1',
    supportRemote: false, canManagePassword: true });
  f.state.overviewLocks = [gate, door];
  await f.page.onShow();

  f.calls.navigation.length = 0;
  f.state.overviewLocks = [door];
  await f.page.openResidentFace();
  assert.deepEqual(f.calls.navigation, []);
  assert.match(f.calls.modals.at(-1).content, /暂无可登记/);
  assert.deepEqual(Array.from(f.page.data.locks, item => item.deviceId), ['door-1']);

  f.state.overviewLocks = [gate];
  await f.page.openRoomPassword();
  assert.deepEqual(f.calls.navigation, []);
  assert.match(f.calls.modals.at(-1).content, /暂无可改密/);

  f.state.overviewLocks = [gate, { ...gate }];
  await f.page.openResidentFace();
  assert.deepEqual(f.calls.navigation, []);
  assert.match(f.calls.modals.at(-1).content, /暂无可登记/);

  f.state.overviewLocks = [gate];
  f.state.getOverview = async () => { f.state.epoch += 1; return { locks: [gate] }; };
  await f.page.openResidentFace();
  assert.deepEqual(f.calls.navigation, []);
  assert.deepEqual(f.page.data.locks, []);

  f.state.getOverview = async () => { throw Error('synthetic overview failure'); };
  await f.page.openRoomPassword();
  assert.deepEqual(f.calls.navigation, []);
  assert.match(f.calls.modals.at(-1).content, /暂时无法核对/);
  assert.deepEqual(f.page.data.locks, []);
  assert.equal(f.page.data.error, '门锁暂时无法加载，请重试');

  const late = fixture();
  late.state.overviewLocks = [gate];
  await late.page.onShow();
  let release;
  late.state.getOverview = () => new Promise(resolve => { release = resolve; });
  const pending = late.page.openResidentFace();
  await tick();
  assert.equal(late.calls.private.getAccessOverview, 2);
  late.state.epoch += 1;
  release({ locks: [gate] });
  await pending;
  assert.deepEqual(late.calls.navigation, []);
  assert.deepEqual(late.page.data.locks, []);
});

test('card face and password entries stay bound to the clicked device when another device remains eligible', async () => {
  const f = fixture();
  const gateA = lock('gate-a', { platform: 'hikvision', type: 'main', houseId: 'public',
    supportRemote: false, canEnrollFace: true });
  const gateB = lock('gate-b', { platform: 'hikvision', type: 'main', houseId: 'public',
    supportRemote: false, canEnrollFace: true });
  const doorA = lock('door-a', { supportRemote: false, canManagePassword: true });
  const doorB = lock('door-b', { supportRemote: false, canManagePassword: true });
  f.state.overviewLocks = [gateA, gateB, doorA, doorB];
  await f.page.onShow();

  f.calls.navigation.length = 0;
  f.state.overviewLocks = [gateB, doorA, doorB];
  await f.page.openResidentFace(event({ id: 'gate-a' }));
  assert.equal(f.calls.private.getAccessOverview, 2);
  assert.deepEqual(f.calls.navigation, []);
  assert.match(f.calls.modals.at(-1).content, /资格已失效/);

  await f.page.openResidentFace(event({ id: 'gate-b' }));
  assert.deepEqual(f.calls.navigation, ['/pages/resident-face/index?id=gate-b']);
  f.calls.navigation.length = 0;
  await f.page.openResidentFace(event({ id: 'gate-a' }));
  assert.deepEqual(f.calls.navigation, []);

  f.calls.navigation.length = 0;
  f.state.overviewLocks = [gateB, doorA, doorB];
  await f.page.openRoomPassword(event({ id: 'door-b' }));
  assert.deepEqual(f.calls.navigation, ['/pages/lock-password/index?id=door-b']);

  f.calls.navigation.length = 0;
  f.state.overviewLocks = [gateA, gateB, doorB];
  await f.page.openRoomPassword(event({ id: 'door-a' }));
  assert.equal(f.calls.private.getAccessOverview, 6);
  assert.deepEqual(f.calls.navigation, []);
  assert.match(f.calls.modals.at(-1).content, /资格已失效/);

  f.calls.navigation.length = 0;
  f.state.overviewLocks = [gateA, gateB, doorA, doorB];
  await f.page.openResidentFace(event({ id: 'gate-a' }));
  assert.deepEqual(f.calls.navigation, ['/pages/resident-face/index?id=gate-a']);
  f.calls.navigation.length = 0;
  await f.page.openRoomPassword(event({ id: 'door-b' }));
  assert.deepEqual(f.calls.navigation, ['/pages/lock-password/index?id=door-b']);
});

test('0.2.15 live runtime keeps gate face enrollment but hides and blocks the credential entry on the property page', async () => {
  const runtime = require('../miniprogram/config/runtime');
  assert.equal(runtime.mode, 'live');
  assert.equal(runtime.allowDeviceOperations, true);
  assert.equal(runtime.allowResidentFaceOperations, true);
  assert.equal(runtime.allowLockCredentialOperations, false);
  assert.equal(runtime.residentFaceProtocol, 'profile-v1');
  assert.equal(runtime.checkinFaceTestEntry, false);
  const f = fixture();
  f.state.faceEnabled = runtime.allowResidentFaceOperations === true;
  f.state.credentialEnabled = runtime.allowLockCredentialOperations !== false;
  const gate = lock('gate-1', { platform: 'hikvision', type: 'main', houseId: 'public',
    supportRemote: false, canEnrollFace: true });
  const door = lock('door-1', { platform: 'ttlock', type: 'unit', houseId: 'house-1',
    supportRemote: false, canManagePassword: true });
  f.state.overviewLocks = [gate, door];
  await f.page.onShow();
  const byId = id => f.page.data.locks.find(item => item.deviceId === id);
  assert.equal(byId('gate-1').canEnrollFace, true);
  assert.equal(byId('door-1').canManagePassword, false);
  assert.equal(f.page.data.canEnrollFace, true);
  assert.equal(f.page.data.canManagePassword, false);
  const overviewCalls = f.calls.private.getAccessOverview;
  await f.page.openRoomPassword(event({ id: 'door-1' }));
  assert.equal(f.calls.private.getAccessOverview, overviewCalls, 'disabled credentials never re-read or dispatch');
  assert.match(f.calls.modals.at(-1).content, /暂未开放/);
  assert.deepEqual(f.calls.navigation, []);
  await f.page.openResidentFace(event({ id: 'gate-1' }));
  assert.deepEqual(f.calls.navigation, ['/pages/resident-face/index?id=gate-1']);
});

test('guest lock entries require login and perform no permission reads or navigation', async () => {
  const f = fixture();
  f.state.authenticated = false;
  f.state.overviewLocks = [
    lock('gate-1', { platform: 'hikvision', type: 'main', houseId: 'public', canEnrollFace: true }),
    lock('door-1', { canManagePassword: true })
  ];
  const attempts = [
    ['openResidentFace', undefined],
    ['openRoomPassword', undefined],
    ['openAction', event({ id: 'unlock', label: '开门' })],
    ['openLock', event({ id: 'door-1' })]
  ];
  for (const [method, arg] of attempts) {
    f.calls.navigation.length = 0;
    const loginModals = f.calls.modals.filter(modal => modal.title === '请先登录').length;
    await f.page[method](arg);
    assert.equal(f.calls.private.getAccessOverview || 0, 0, method);
    assert.deepEqual(f.calls.navigation, [], method);
    assert.equal(f.calls.modals.filter(modal => modal.title === '请先登录').length, loginModals + 1, method);
  }
  assert.deepEqual(f.page.data.locks, []);
});
