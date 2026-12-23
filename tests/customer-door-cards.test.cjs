'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ROOT = path.resolve(__dirname, '..');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the existing network guard before business modules');
let suiteBaseline;
let testBaseline;
test.before(() => { suiteBaseline = guard.assertLoadTimeClean(); });
test.beforeEach(() => { testBaseline = guard.snapshot(); });
test.afterEach(() => guard.assertNoViolations(testBaseline, 'customer door cards synthetic case'));
test.after(() => guard.assertNoViolations(suiteBaseline, 'customer door cards complete suite'));

function load(relative, imports = {}, globals = {}) {
  const module = { exports: {} };
  const args = { require(name) {
    assert.ok(Object.hasOwn(imports, name), `Unexpected import in ${relative}: ${name}`);
    return imports[name];
  }, module, exports: module.exports, ...globals };
  const file = path.join(ROOT, relative);
  vm.runInThisContext(`(function(${Object.keys(args).join(',')}){${fs.readFileSync(file, 'utf8')}\n})`, { filename: file })(...Object.values(args));
  return module.exports;
}

const helper = load('miniprogram/utils/access-cards.js');
const clone = value => structuredClone(value);
const GATE = 'synthetic-gate';
const ROOM = 'synthetic-room-door';
const HOUSE = 'synthetic-owned-house';
const OTHER = 'synthetic-other-house';
const rawGate = extra => ({ id: GATE, deviceId: GATE, type: 'main', houseId: 'public', name: '合成已授权大门', ...extra });
const rawRoom = extra => ({ id: ROOM, deviceId: ROOM, type: 'unit', houseId: HOUSE, name: '合成已授权房间', ...extra });
const residence = extra => ({ houseId: HOUSE, community: '栖山苑', roomNo: '1203', displayName: '栖山苑 · 1203房', ...extra });
const kind = (cards, name) => { const found = cards.filter(card => card.kind === name); assert.equal(found.length, 1, `Exactly one ${name} card expected`); return found[0]; };
const cards = input => helper.buildAccessCards({ locks: [], residences: [], defaultGate: { name: '栖山苑大门', deviceId: '' }, ...input });

test('customer defaults show gate and own-room cards without fabricating executable device IDs', () => {
  const result = cards();
  assert.equal(kind(result, 'gate').name, '栖山苑大门');
  assert.match(kind(result, 'room').name, /我的房间/);
  for (const card of result) {
    assert.equal(card.canOpen, false); assert.equal(card.deviceId, ''); assert.equal(card.actionLabel, '无权限');
    assert.doesNotMatch(JSON.stringify(card), /待配置|远程开门/);
  }
});

test('verified public main door and own residence map only to their distinct authorized raw IDs', () => {
  const result = cards({ locks: [rawGate(), rawRoom()], residences: [residence()] });
  assert.equal(kind(result, 'gate').deviceId, GATE); assert.equal(kind(result, 'gate').canOpen, true);
  assert.equal(kind(result, 'room').deviceId, ROOM); assert.equal(kind(result, 'room').canOpen, true);
  assert.match(kind(result, 'room').name, /栖山苑/); assert.match(kind(result, 'room').name, /1203/);
  assert.equal(kind(result, 'room').houseId, HOUSE);
});

test('a same-name record without explicit public gate metadata never grants the default gate', () => {
  const result = cards({ locks: [rawRoom({ name: '栖山苑大门' }), rawGate({ id: 'synthetic-name-only', deviceId: 'synthetic-name-only', type: 'unit' })] });
  assert.equal(kind(result, 'gate').canOpen, false); assert.equal(kind(result, 'gate').deviceId, '');
});

test('configured gate ID wins only on an exact authorized match and never falls back when absent', () => {
  const configured = { name: '栖山苑大门', deviceId: 'synthetic-configured-gate' };
  const missing = cards({ defaultGate: configured, locks: [rawGate()] });
  assert.equal(kind(missing, 'gate').canOpen, false); assert.equal(kind(missing, 'gate').deviceId, '');
  const matched = cards({ defaultGate: configured, locks: [rawGate({ id: configured.deviceId, deviceId: configured.deviceId, name: '合成名称无须相同' })] });
  assert.equal(kind(matched, 'gate').canOpen, true); assert.equal(kind(matched, 'gate').deviceId, configured.deviceId);
});

test('duplicate public gate records or duplicate raw identifiers are never executable', () => {
  for (const locks of [[rawGate(), rawGate()], [rawGate(), rawGate({ id: 'synthetic-second-gate', deviceId: 'synthetic-second-gate' })]]) {
    const result = cards({ locks }); assert.equal(kind(result, 'gate').canOpen, false); assert.equal(kind(result, 'gate').deviceId, '');
  }
});

test('the resolver returns the unique raw authorized record rather than a caller-built device', () => {
  const record = rawRoom();
  assert.strictEqual(helper.resolveAuthorizedLock([record], ROOM), record);
  assert.equal(helper.resolveAuthorizedLock([record], 'synthetic-other-id'), null);
});

test('missing, partial, inconsistent and duplicate identifier records fail closed in the resolver', () => {
  for (const locks of [[], [{ id: ROOM }], [{ deviceId: ROOM }], [rawRoom({ id: 'synthetic-mismatch' })], [rawRoom({ deviceId: 'synthetic-mismatch' })], [rawRoom(), rawRoom()]]) {
    assert.equal(helper.resolveAuthorizedLock(locks, ROOM), null);
  }
});

test('empty, non-string, control-character and path-shaped selectors cannot resolve a door', () => {
  for (const selector of ['', undefined, null, 123, {}, `${ROOM}\n`, `../${ROOM}`, `${ROOM}/other`]) {
    assert.equal(helper.resolveAuthorizedLock([rawRoom()], selector), null);
  }
});

test('other private devices are neither labelled as my room nor leaked without own membership', () => {
  const result = cards({ locks: [rawRoom({ houseId: OTHER, name: '合成他人 9999房门' })] });
  assert.equal(kind(result, 'room').canOpen, false); assert.equal(kind(result, 'room').deviceId, '');
  assert.doesNotMatch(JSON.stringify(result), /9999|合成他人|synthetic-other-house/);
});

test('explicit own string house membership can match its private door but never supplies a guessed room number', () => {
  const opaque = 'ROOM-1204';
  const result = cards({ locks: [rawRoom({ houseId: opaque, name: '合成误导 9999房门' }), rawRoom({ id: 'synthetic-other', deviceId: 'synthetic-other', houseId: OTHER })], ownHouseIds: [opaque] });
  const room = kind(result, 'room'); assert.equal(room.canOpen, true); assert.equal(room.deviceId, ROOM);
  assert.match(room.name, /我的房间/); assert.doesNotMatch(room.name, /1204|9999|ROOM-/);
});

test('room number comes from explicit residence metadata rather than opaque ID, device name or display summary', () => {
  const result = cards({ locks: [rawRoom({ houseId: 'ROOM-9999', name: '合成误导 8888房门' })], residences: [residence({ houseId: 'ROOM-9999', roomNo: '1203', displayName: '合成误导 7777房' })] });
  const room = kind(result, 'room'); assert.equal(room.canOpen, true); assert.match(room.name, /1203/);
  assert.doesNotMatch(room.name, /9999|8888|7777/);
});

test('missing explicit room number keeps a verified binding but displays a generic own-room name', () => {
  const r = residence(); delete r.roomNo; delete r.displayName;
  const room = kind(cards({ locks: [rawRoom({ name: '合成误导 1204房门' })], residences: [r] }), 'room');
  assert.equal(room.canOpen, true); assert.equal(room.deviceId, ROOM); assert.match(room.name, /我的房间/); assert.doesNotMatch(room.name, /1204/);
});

test('ambiguous residence records and multiple private devices for one house do not choose the first', () => {
  for (const input of [
    { locks: [rawRoom()], residences: [residence(), residence({ roomNo: '1204' })] },
    { locks: [rawRoom(), rawRoom({ id: 'synthetic-room-two', deviceId: 'synthetic-room-two' })], residences: [residence()] },
  ]) {
    const room = kind(cards(input), 'room'); assert.equal(room.canOpen, false); assert.equal(room.deviceId, '');
  }
});

test('structured profile houses retain only explicit owned IDs and room fields', () => {
  const profile = { houses: [{ houseId: HOUSE, roomNo: '1203', community: '栖山苑' }] };
  const normalized = helper.getProfileResidences(profile);
  assert.deepEqual(normalized.ownHouseIds, [HOUSE]);
  const room = kind(cards({ locks: [rawRoom()], ...normalized }), 'room');
  assert.equal(room.deviceId, ROOM); assert.match(room.name, /1203/);
  assert.equal(helper.getProfileResidences({ houses: [HOUSE] }).residences.length, 0, 'opaque IDs are not display-number evidence');
});

test('public garage metadata and barrier labels never impersonate a bound Qishanyuan barrier', () => {
  const fake = rawGate({ id: 'synthetic-barrier', deviceId: 'synthetic-barrier', name: '栖山苑道闸', address: '幸福花园B1层东入口', type: 'unit' });
  for (const type of ['unit', 'garage', 'barrier', 'parking', 'parking_gate', 'vehicle_gate']) {
    const barrier = kind(cards({ locks: [{ ...fake, type }] }), 'barrier');
    assert.equal(barrier.canOpen, false); assert.equal(barrier.deviceId, ''); assert.equal(barrier.actionLabel, '无权限');
    assert.equal(barrier.address, '栖山苑'); assert.doesNotMatch(JSON.stringify(barrier), /幸福花园|synthetic-barrier/);
  }
});

test('card presentation does not mutate source locks, residences or configured gate', () => {
  const input = { locks: [rawGate(), rawRoom()], residences: [residence()], defaultGate: { name: '栖山苑大门', deviceId: '' } };
  const before = clone(input); const result = helper.buildAccessCards(input);
  assert.deepEqual(input, before); kind(result, 'room').name = '合成页面修改'; assert.deepEqual(input, before);
});

function pageFixture(overrides = {}) {
  const state = { authenticated: true, epoch: 1, locks: [rawGate(), rawRoom()], residences: [residence()], ownHouseIds: [HOUSE], ...overrides };
  const calls = { modals: [], toasts: [], commands: [], reads: 0 };
  const wx = { showModal(options) { calls.modals.push(options); if (options.title === '请先登录') queueMicrotask(() => options.success?.({ confirm: false })); }, showToast(options) { calls.toasts.push(options); }, stopPullDownRefresh() {}, showActionSheet() {} };
  const api = {
    isDemo: () => false, isAuthenticated: () => state.authenticated, getLoginEpoch: () => state.authenticated ? state.epoch : null,
    getProfile: async () => state.authenticated ? { _id: 'synthetic-user', authenticated: true, houses: clone(state.ownHouseIds) } : null,
    getDefaultGate: () => ({ name: '栖山苑大门', deviceId: '' }),
    getAccessOverview: async () => { calls.reads++; return { locks: clone(state.locks), residences: clone(state.residences), residencesUnavailable: false }; },
    listUnlockRecords: async () => [], listFamily: async () => [],
    unlockDevice: async lock => { calls.commands.push(lock); return { msg: '合成指令已接受，物理状态未验证' }; },
  };
  const login = load('miniprogram/utils/require-login.js', {}, { wx }); let definition;
  load('miniprogram/pages/unlock/index.js', { '../../services/api': api, '../../utils/require-login': login, '../../utils/access-cards': helper,
    '../../utils/layout': { getNavigationLayout: () => ({ statusBarHeight: 20, navHeight: 44, navSideWidth: 104 }) } },
  { wx, Page: value => { definition = value; }, getApp: () => ({ globalData: { statusBarHeight: 20, openFamily: false } }) });
  const page = { ...definition, data: clone(definition.data), setData(values) { Object.assign(this.data, values); }, getTabBar: () => ({ setData() {} }) };
  const confirmations = () => calls.modals.filter(m => m.title === '确认开门');
  return { page, state, api, calls, confirmations };
}

test('real page loads customer gate and explicit own-room cards while keeping raw authorization separate', async () => {
  const f = pageFixture(); await f.page.onLoad({});
  assert.equal(kind(f.page.data.accessCards, 'gate').name, '栖山苑大门');
  assert.match(kind(f.page.data.accessCards, 'room').name, /1203/);
  assert.deepEqual(f.page.data.locks, f.state.locks); assert.equal(f.calls.commands.length, 0);
});

test('remote capability is independent of the device inventory and other resident actions', async () => {
  const gate = rawGate({ platform: 'hikvision', supportRemote: false, canEnrollFace: true });
  const f = pageFixture({ locks: [gate, rawRoom({ supportRemote: true })] });
  f.api.getDefaultGate = () => ({ deviceId: GATE });
  await f.page.onLoad({});
  const card = kind(f.page.data.accessCards, 'gate');
  assert.equal(card.canOpen, false); assert.equal(card.actionLabel, '无权限'); assert.equal(card.deviceId, '');
  assert.equal(kind(f.page.data.accessCards, 'room').canOpen, true);
  assert.deepEqual(f.page.data.locks, f.state.locks);
  assert.deepEqual(f.page.data.faceGates, [gate]);
  await f.page.primaryUnlock();
  await f.page.onUnlock({ currentTarget: { dataset: { cardKey: card.key } } });
  await f.page.onUnlock({ currentTarget: { dataset: { id: GATE } } });
  await f.page.requestUnlock({ ...gate, supportRemote: true });
  assert.equal(f.confirmations().length, 0); assert.equal(f.calls.commands.length, 0);
});

test('legacy lists without a flag retain their binding; invalid flags do not authorize a remote action', () => {
  assert.equal(kind(cards({ locks: [rawGate()] }), 'gate').canOpen, true);
  for (const supportRemote of [false, null, 0, 'false', 'true', undefined]) {
    const result = cards({ locks: [rawGate({ supportRemote }), rawRoom({ supportRemote })], residences: [residence()] });
    assert.equal(result.some(card => card.canOpen || card.deviceId), false);
  }
});

test('revoking or removing remote permission during confirmation prevents sending', async () => {
  for (const revoke of [lock => { lock.supportRemote = false; }, lock => { delete lock.supportRemote; }]) {
    const f = pageFixture({ locks: [rawGate({ supportRemote: true })] });
    await f.page.onLoad({});
    await f.page.primaryUnlock();
    assert.equal(f.confirmations().length, 1);
    revoke(f.page.data.locks[0]);
    await f.confirmations()[0].success({ confirm: true });
    assert.equal(f.calls.commands.length, 0); assert.equal(f.page.data.confirming, false);
    assert.equal(f.calls.toasts.at(-1).title, '开门失败');
  }
});

test('real page never relabels a legacy public garage as an executable Qishanyuan barrier', async () => {
  const garage = { id: 'synthetic-legacy-garage', deviceId: 'synthetic-legacy-garage', type: 'garage', houseId: 'public', name: '地下车库入口', address: '幸福花园B1层东入口' };
  const f = pageFixture({ locks: [rawGate(), rawRoom(), garage] }); await f.page.onLoad({});
  const barrier = kind(f.page.data.accessCards, 'barrier');
  assert.equal(barrier.name, '栖山苑道闸'); assert.equal(barrier.canOpen, false); assert.equal(barrier.deviceId, '');
  assert.equal(barrier.address, '栖山苑'); assert.equal(barrier.actionLabel, '无权限');
  assert.doesNotMatch(JSON.stringify(barrier), /幸福花园|synthetic-legacy-garage/);
  assert.deepEqual(f.page.data.locks, f.state.locks, 'authorized raw inventory stays unchanged');
  assert.equal(f.calls.commands.length, 0);
});

test('the unavailable barrier card cannot confirm or send even beside an authorized public garage', async () => {
  const garage = { id: 'synthetic-legacy-garage', deviceId: 'synthetic-legacy-garage', type: 'garage', houseId: 'public', name: '合成历史道闸', address: '幸福花园B1层东入口' };
  const f = pageFixture({ locks: [rawGate(), rawRoom(), garage] }); await f.page.onLoad({});
  const barrier = kind(f.page.data.accessCards, 'barrier');
  await f.page.onUnlock({ currentTarget: { dataset: { cardKey: barrier.key, id: garage.id } } });
  assert.equal(f.confirmations().length, 0); assert.equal(f.calls.commands.length, 0);
  assert.equal(f.calls.toasts.at(-1).title, '开门失败');
  assert.equal(kind(f.page.data.accessCards, 'gate').deviceId, GATE);
  assert.equal(kind(f.page.data.accessCards, 'room').deviceId, ROOM);
});

test('legacy overview without residence DTO uses only the same-user profile house membership in the real page', async () => {
  const f = pageFixture({ locks: [rawGate(), rawRoom({ name: '合成误导 1204房门' }), rawRoom({ id: 'synthetic-other', deviceId: 'synthetic-other', houseId: OTHER, name: '合成他人 9999房门' })], residences: [], ownHouseIds: [HOUSE] });
  f.api.getAccessOverview = async () => { f.calls.reads++; return { locks: clone(f.state.locks) }; };
  await f.page.onLoad({});
  const room = kind(f.page.data.accessCards, 'room');
  assert.equal(room.canOpen, true); assert.equal(room.deviceId, ROOM); assert.equal(room.houseId, HOUSE);
  assert.match(room.name, /我的房间/); assert.doesNotMatch(room.name, /1204|9999|ROOM-/);
  assert.doesNotMatch(JSON.stringify(f.page.data.accessCards), /合成他人|9999|synthetic-other-house/);
  assert.equal(f.calls.commands.length, 0);
});

test('an old profile response cannot fill the real page cards after logout and a new login epoch', async () => {
  const f = pageFixture(); const originalProfile = f.api.getProfile;
  let finishProfile; let markEntered; let deferredOnce = false;
  const entered = new Promise(resolve => { markEntered = resolve; });
  f.api.getProfile = () => {
    // Initial real login checks finish normally. Hold only the extra display-profile
    // request started after the actual authorized overview request is assembled.
    if (f.calls.reads > 0 && !deferredOnce) {
      deferredOnce = true;
      return new Promise(resolve => { finishProfile = resolve; markEntered(); });
    }
    return originalProfile();
  };
  const pending = f.page.onLoad({}); await entered;
  f.state.authenticated = false; f.state.epoch++;
  f.state.authenticated = true; f.state.epoch++; f.state.ownHouseIds = [OTHER];
  finishProfile({ _id: 'synthetic-user', authenticated: true, houses: [HOUSE] });
  await pending;
  assert.deepEqual(f.page.data.locks, []);
  assert.equal(f.page.data.accessCards.some(card => card.canOpen || card.deviceId), false);
  assert.doesNotMatch(JSON.stringify(f.page.data.accessCards), /1203|synthetic-owned-house/);
  assert.equal(f.calls.commands.length, 0);
});

test('unavailable default cards cannot reach a confirmation or a fake executor', async () => {
  const f = pageFixture({ locks: [], residences: [], ownHouseIds: [] }); await f.page.onLoad({});
  for (const card of f.page.data.accessCards) await f.page.onUnlock({ currentTarget: { dataset: { cardKey: card.key } } });
  assert.equal(f.confirmations().length, 0); assert.equal(f.calls.commands.length, 0);
});

test('card selection requires explicit confirmation and sends the actual authorized raw record once', async () => {
  const f = pageFixture(); await f.page.onLoad({}); const room = kind(f.page.data.accessCards, 'room');
  await f.page.onUnlock({ currentTarget: { dataset: { cardKey: room.key } } });
  assert.equal(f.calls.commands.length, 0); assert.equal(f.confirmations().length, 1);
  await f.confirmations()[0].success({ confirm: false }); assert.equal(f.calls.commands.length, 0);
  await f.page.onUnlock({ currentTarget: { dataset: { cardKey: room.key } } });
  await f.confirmations()[1].success({ confirm: true });
  assert.equal(f.calls.commands.length, 1); assert.deepEqual(f.calls.commands[0], rawRoom());
});

test('a forged caller object cannot replace the actual raw authorized record sent by requestUnlock', async () => {
  const f = pageFixture(); await f.page.onLoad({});
  const forged = { id: ROOM, deviceId: ROOM, name: '合成伪造名称', houseId: OTHER, extra: 'synthetic-forged-field' };
  await f.page.requestUnlock(forged); assert.equal(f.confirmations().length, 1);
  await f.confirmations()[0].success({ confirm: true });
  assert.equal(f.calls.commands.length, 1); assert.notStrictEqual(f.calls.commands[0], forged);
  assert.deepEqual(f.calls.commands[0], rawRoom()); assert.equal(f.calls.commands[0].extra, undefined);
});

test('replacement, revocation or duplicate raw authorization while confirmation is open prevents sending', async () => {
  for (const replace of [locks => [], locks => locks.map(lock => lock.id === ROOM ? { ...lock, houseId: OTHER, name: '合成替换记录' } : lock), locks => [...locks, rawRoom()]]) {
    const f = pageFixture(); await f.page.onLoad({});
    await f.page.onUnlock({ currentTarget: { dataset: { cardKey: kind(f.page.data.accessCards, 'room').key } } });
    assert.equal(f.confirmations().length, 1); f.page.setData({ locks: replace(f.page.data.locks) });
    await f.confirmations()[0].success({ confirm: true }); assert.equal(f.calls.commands.length, 0);
    assert.deepEqual(f.calls.toasts, [{ title: '开门失败', icon: 'none' }]);
  }
});

test('logout clears private card bindings and an old card confirmation cannot cross a new login epoch', async () => {
  const f = pageFixture(); await f.page.onLoad({});
  await f.page.onUnlock({ currentTarget: { dataset: { cardKey: kind(f.page.data.accessCards, 'room').key } } });
  const modal = f.confirmations()[0]; assert.ok(modal); f.state.authenticated = false; f.state.epoch++;
  await f.page.onShow(); assert.deepEqual(f.page.data.locks, []);
  assert.equal(f.page.data.accessCards.some(card => card.canOpen || card.deviceId), false);
  assert.doesNotMatch(JSON.stringify(f.page.data.accessCards), /1203|synthetic-owned-house/);
  f.state.authenticated = true; f.state.epoch++;
  await modal.success({ confirm: true }); assert.equal(f.calls.commands.length, 0);
});

test('customer template has unified card actions and no visible remote or implementation-pending controls', () => {
  const template = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/unlock/index.wxml'), 'utf8');
  assert.match(template, /accessCards/); assert.match(template, /data-card-key=/); assert.match(template, /bindtap="onUnlock"/);
  assert.doesNotMatch(template, /待配置|默认大门暂不可操作|bindtap="primaryUnlock"|class="unlock-hero"|>\s*远程开门\s*</);
  assert.match(template, /无权限|actionLabel/);
});

test('an explicitly disabled operations guard stops the real API before a synthetic open cloud call', async () => {
  const config = { ...load('miniprogram/config/runtime.js'), allowDeviceOperations: false };
  const calls = [];
  const wx = { cloud: { async callFunction(request) { calls.push(request); assert.equal(request.name, 'phoneLogin'); return { result: { code: 0, userInfo: { _id: 'synthetic-user', role: 'user', houses: [HOUSE], points: 0 } } }; } } };
  const api = load('miniprogram/services/api.js', { '../config/runtime': config, './demo': { conversations: [] } }, { wx });
  await api.loginWithPhone('synthetic-code'); const before = calls.length;
  await assert.rejects(api.unlockDevice(rawRoom()), /暂时无法开门|开门失败/);
  assert.equal(calls.length, before); assert.equal(config.allowDeviceOperations, false);
  const f = pageFixture(); await f.page.onLoad({});
  f.api.unlockDevice = lock => api.unlockDevice(lock);
  await f.page.onUnlock({ currentTarget: { dataset: { cardKey: kind(f.page.data.accessCards, 'room').key } } });
  assert.equal(f.confirmations().length, 1); await f.confirmations()[0].success({ confirm: true });
  assertFailureOnly(f);
  assert.equal(calls.length, before); assert.equal(f.page.data.pendingId, '');
});

function assertFailureOnly(f) {
  assert.equal(f.confirmations().length, 1);
  assert.deepEqual(f.calls.modals.slice(1), [{ title: '开门失败', showCancel: false }]);
  assert.deepEqual(f.calls.toasts, []);
  assert.equal(f.page.data.pendingId, '');
  assert.equal(f.page.data.confirming, false);
}

async function openOnce(type, unlock, getStatus) {
  const f = pageFixture({ locks: [rawGate({ platform: 'hikvision' }), rawRoom({ platform: 'ttlock' })] });
  await f.page.onLoad({});
  f.api.unlockDevice = async lock => { f.calls.commands.push(lock.id); return unlock(); };
  f.api.getDoorCommandStatus = getStatus;
  await f.page.onUnlock({ currentTarget: { dataset: { cardKey: kind(f.page.data.accessCards, type).key } } });
  await f.confirmations()[0].success({ confirm: true });
  assert.deepEqual(f.calls.commands, [type === 'gate' ? GATE : ROOM]);
  return f;
}

const command = status => ({ code: 0, data: { commandId: 'synthetic-command', status,
  physicalStateVerified: false, retryAllowed: false }, msg: 'HTTP 403', message: 'synthetic-internal-detail' });

for (const type of ['gate', 'room']) {
  for (const code of ['DEVICE_COMMAND_UNRESOLVED', 'PERMISSION_DENIED', 'EXECUTION_DISABLED',
    'COMMAND_EXPIRED', 'DOOR_SERVICE_UNAVAILABLE', 'PLATFORM_RESULT_UNKNOWN', 'UNEXPECTED_TRANSPORT_ERROR']) {
    test(type + ' hides the thrown error and code for ' + code, async () => {
      assertFailureOnly(await openOnce(type, () => {
        throw Object.assign(new Error('HTTP 403 ' + code), { code });
      }));
    });
  }
  for (const status of ['INVALID_COMMAND', 'DEVICE_REJECTED', 'EXPIRED', 'UNKNOWN_NO_RETRY',
    'REPLAY_REJECTED', 'INVALIDATED', 'REQUEST_FAILED', 'FUTURE_UNKNOWN']) {
    test(type + ' shows a single failure without server text for ' + status, async () => {
      assertFailureOnly(await openOnce(type, () => command(status)));
    });
  }
  test(type + ' hides missing, contradictory and message-only replies', async () => {
    for (const response of [null, {}, { code: 0, msg: 'HTTP 403' }, { message: 'DEVICE_REJECTED' },
      { ...command('COMMAND_ACCEPTED'), code: 403 }, { ...command('QUEUED'), code: 'EXECUTION_DISABLED' }]) {
      assertFailureOnly(await openOnce(type, () => response));
    }
  });
  test(type + ' preserves acceptance and the on-site check without showing server details', async () => {
    const f = await openOnce(type, () => command('COMMAND_ACCEPTED'));
    const modal = f.calls.modals.at(-1);
    assert.equal(modal.title, '指令已接受');
    assert.match(modal.content, /现场确认/);
    assert.doesNotMatch(modal.content, /HTTP|403|synthetic|开门成功|开门失败/);
  });
}

test('the gate fails closed if status checks are unavailable', async () => {
  assertFailureOnly(await openOnce('gate', () => command('QUEUED')));
});

test('a failed status check after queueing shows only the failure label', async () => {
  const polls = [];
  const f = await openOnce('gate', () => command('QUEUED'), async id => {
    polls.push(id);
    return command('INVALID_COMMAND').data;
  });
  assertFailureOnly(f);
  assert.deepEqual(polls, ['synthetic-command']);
});

test('room preparation retains an in-progress notice without showing server text', async () => {
  const f = await openOnce('room', () => command('PREPARED'));
  assert.equal(f.calls.modals.at(-1).title, '开门请求已提交');
  assert.equal(f.calls.modals.at(-1).content, '正在等待设备响应。');
});

test('a failed refresh cannot add a second failure notice', async () => {
  const f = pageFixture();
  await f.page.onLoad({});
  f.api.unlockDevice = async () => command('DEVICE_REJECTED');
  f.page.load = async () => { throw new Error('HTTP 403'); };
  await f.page.onUnlock({ currentTarget: { dataset: { cardKey: kind(f.page.data.accessCards, 'room').key } } });
  await f.confirmations()[0].success({ confirm: true });
  assertFailureOnly(f);
});

test('unlock history displays only safe status labels and preserves the source records', async () => {
  const f = pageFixture();
  const rows = ['请求已排队', '正在处理', '指令成功', '指令失败', '结果未确认', '设备拒绝', '请求已停止',
    '开门失败', 'DEVICE_REJECTED', 'HTTP 403', null].map((status, index) => ({
    id: String(index), name: '栖山苑大门', time: '12:00', status, success: index === 2 ? true : null,
    msg: 'HTTP 403', code: 'DEVICE_REJECTED',
  }));
  const original = clone(rows);
  f.api.listUnlockRecords = async () => rows;
  await f.page.onLoad({});
  assert.deepEqual(f.page.data.records.map(row => row.status),
    ['请求已排队', '正在处理', '指令成功', ...rows.slice(3).map(() => '开门失败')]);
  assert.deepEqual(f.page.data.records.filter(row => row.successful).map(row => row.id), ['2']);
  assert.deepEqual(f.page.data.records.map(row => row.success), rows.map(row => row.success));
  assert.doesNotMatch(JSON.stringify(f.page.data.records), /HTTP|403|DEVICE_REJECTED/);
  assert.deepEqual(rows, original);
});

test('stale door taps and direct compatibility calls give the same safe failure with no command', async () => {
  const f = pageFixture({ locks: [] }); await f.page.onLoad({});
  await f.page.primaryUnlock();
  await f.page.onUnlock({ currentTarget: { dataset: { cardKey:'gate' } } });
  await f.page.requestUnlock(rawRoom());
  assert.deepEqual(f.calls.toasts.map(t => t.title), ['开门失败','开门失败','开门失败']);
  assert.equal(f.calls.commands.length, 0);
  assert.equal(f.calls.modals.length, 0);
});
