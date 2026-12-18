'use strict';

// Actual login-return helper and Page sources in one synthetic mini-program
// domain. API, navigation and storage are explicit in-memory fakes; no cloud,
// HTTP, timers, device calls or persistent state are used by this fixture.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ROOT = path.resolve(__dirname, '..');
const USER = { _id: 'synthetic-login-return-user', authenticated: true, houses: ['synthetic-own-house'] };
const INPUT = { username: 'synthetic.resident', password: 'Synthetic-password-only' };
const UNLOCK = '/pages/unlock/index';
const PROFILE = '/pages/profile/index';
const PASSWORD = '/pages/account-login/index';

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function until(check) {
  for (let i = 0; i < 40; i++) { if (check()) return; await Promise.resolve(); }
  assert.ok(check(), 'synthetic lifecycle did not reach expected checkpoint');
}
function fixture(overrides = {}) {
  const state = { authenticated: false, epoch: 0, profile: null };
  let clock = 100000;
  let nextTabFails = false;
  class FixtureDate extends Date { static now() { return clock; } }
  const calls = { navigation: [], navigationFailures: [], modals: [], toasts: [], writes: [], reads: [], opens: 0, phones: [], passwords: [], cancels: 0 };
  const app = { globalData: { statusBarHeight: 20, openFamily: false } };
  let stack = [{ route: 'pages/unlock/index', options: {} }];
  const authorize = () => { state.epoch++; state.authenticated = true; state.profile = structuredClone(USER); };
  const api = {
    isDemo: () => false,
    isAuthenticated: () => state.authenticated,
    getLoginEpoch: () => state.authenticated ? state.epoch : null,
    getProfile: async () => state.profile && structuredClone(state.profile),
    loginWithPhone: async code => { calls.phones.push(code); authorize(); return state.profile; },
    loginWithPassword: async input => { calls.passwords.push({ ...input }); authorize(); return state.profile; },
    cancelPasswordLogin: () => { calls.cancels++; },
    logout: () => { state.epoch++; state.authenticated = false; state.profile = null; },
    getDefaultGate: () => ({ deviceId: 'synthetic-gate', name: '栖山苑大门' }),
    getAccessOverview: async () => ({ locks: [{ id: 'synthetic-gate', deviceId: 'synthetic-gate', houseId: 'public', type: 'main' }], residences: [] }),
    listLocks: async () => [], listUnlockRecords: async () => [], listFamily: async () => [],
    unlockDevice: async () => { calls.opens++; throw new Error('automatic device operation is forbidden'); },
    ...overrides,
  };
  const navigate = kind => options => {
    calls.navigation.push({ kind, url: options.url });
    if (kind === 'switchTab' && nextTabFails) {
      nextTabFails = false;
      calls.navigationFailures.push({ url: options.url, callbackType: typeof options.fail });
      if (typeof options.fail === 'function') options.fail({ errMsg: 'switchTab:fail synthetic navigation failure' });
      return;
    }
    const route = String(options.url || '').split('?')[0].replace(/^\//, '');
    if (kind === 'navigateTo') stack.push({ route, options: {} });
    else stack = [{ route, options: {} }];
    if (options.success) options.success();
  };
  const wx = {
    showModal: options => calls.modals.push(options),
    showToast: options => calls.toasts.push(options),
    switchTab: navigate('switchTab'), navigateTo: navigate('navigateTo'), redirectTo: navigate('redirectTo'), reLaunch: navigate('reLaunch'),
    navigateBack(options = {}) { calls.navigation.push({ kind: 'navigateBack' }); if (stack.length > 1) stack.pop(); else if (options.fail) options.fail(); },
    getStorageSync(key) { calls.reads.push(key); return undefined; },
    setStorageSync(key, value) { calls.writes.push({ key, value }); throw new Error('login-return storage is forbidden'); },
    setStorage() { throw new Error('login-return storage is forbidden'); },
    setClipboardData() { throw new Error('clipboard is forbidden'); },
    stopPullDownRefresh() {}, showActionSheet() {},
  };
  function load(relative, requires = {}, globals = {}) {
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, relative), 'utf8'), {
      module, exports: module.exports, wx, getCurrentPages: () => stack, getApp: () => app,
      Date: FixtureDate,
      require(id) { if (Object.hasOwn(requires, id)) return requires[id]; throw new Error('unexpected fixture dependency: ' + id); },
      ...globals,
    }, { filename: path.join(ROOT, relative) });
    return module.exports;
  }
  const gate = load('miniprogram/utils/require-login.js');
  const cards = load('miniprogram/utils/access-cards.js');
  function page(name) {
    let definition;
    load(`miniprogram/pages/${name}/index.js`, {
      '../../services/api': api, '../../utils/require-login': gate, '../../utils/access-cards': cards,
      '../../utils/layout': { getNavigationLayout: () => ({ statusBarHeight: 20, navHeight: 44, navSideWidth: 104 }) },
      '../../config/version': { version: 'synthetic-return', channel: 'synthetic' },
      '../../config/runtime': { allowDeviceOperations: false, checkinFaceTestEntry: true },
    }, { Page: value => { definition = value; } });
    return { ...definition, data: structuredClone(definition.data), setData(values) { Object.assign(this.data, values); }, getTabBar: () => ({ setData() {} }) };
  }
  async function answer(confirm = true) {
    await until(() => calls.modals.some(x => x.title === '请先登录'));
    const modal = calls.modals.findLast(x => x.title === '请先登录');
    if (modal.success) modal.success({ confirm, cancel: !confirm });
    if (modal.complete) modal.complete();
  }
  async function promptUnlock(confirm = true) {
    const unlock = page('unlock');
    const pending = unlock.onShow();
    await answer(confirm); await pending;
    return unlock;
  }
  async function promptRoute(route, options = {}, confirm = true) {
    stack = [{ route, options }];
    const pending = gate.requireLogin(api, '继续合成操作');
    await answer(confirm); assert.equal(await pending, false);
  }
  async function phone() {
    const profile = page('profile'); profile.onLoad(); if (profile.onShow) await profile.onShow();
    await profile.login({ detail: { code: 'synthetic-one-time-phone-code' } }); return profile;
  }
  async function password() {
    // Exercise the dormant component in isolation, outside the registered app routes.
    stack = [{ route: PASSWORD.slice(1), options: {} }];
    const login = page('account-login'); login.onLoad();
    login.onUsernameInput({ detail: { value: INPUT.username } }); login.onPasswordInput({ detail: { value: INPUT.password } });
    await login.submit(); return login;
  }
  return { api, state, calls, gate, page, authorize, answer, promptUnlock, promptRoute, phone, password,
    route(route, options = {}) { stack = [{ route: route.replace(/^\//, ''), options }]; },
    advance(milliseconds) { clock += milliseconds; },
    failNextTab() { nextTabFails = true; },
    current: () => stack.at(-1)?.route, stack: () => stack };
}
const last = f => f.calls.navigation.at(-1);
function noAutoplay(f) {
  assert.equal(f.calls.opens, 0, 'login return must never replay opening');
  assert.equal(f.calls.modals.filter(x => x.title === '确认开门').length, 0);
  assert.deepEqual(f.calls.reads, [], 'login return must not restore context from storage');
  assert.deepEqual(f.calls.writes, [], 'return context must remain private in-memory');
}

test('真实 unlock 登录提示经手机号登录回到原开门页，原动作不重放', async () => {
  const f = fixture(); await f.promptUnlock();
  assert.deepEqual(last(f), { kind: 'switchTab', url: PROFILE });
  await f.phone();
  assert.deepEqual(last(f), { kind: 'switchTab', url: UNLOCK });
  assert.deepEqual(f.calls.phones, ['synthetic-one-time-phone-code']); noAutoplay(f);
});

test('独立模拟未注册密码页从 unlock 提示登录回开门页，凭据只进入假认证调用', async () => {
  const f = fixture(); await f.promptUnlock(); await f.password();
  assert.deepEqual(last(f), { kind: 'switchTab', url: UNLOCK });
  assert.deepEqual(f.calls.passwords, [INPUT]);
  assert.ok(!JSON.stringify(f.calls.navigation).includes(INPUT.password));
  assert.ok(!JSON.stringify(f.calls.navigation).includes(INPUT.username)); noAutoplay(f);
});

test('登录返回只消费一次，后续直接登录不回放旧目的页', async () => {
  const f = fixture(); await f.promptUnlock(); await f.phone();
  const count = f.calls.navigation.length;
  f.api.logout(); f.route(PROFILE); await f.phone();
  assert.equal(f.calls.navigation.length, count, 'consumed context must not navigate again'); noAutoplay(f);
});

test('取消登录提示不跳页且不留下后续登录返回', async () => {
  const f = fixture(); await f.promptUnlock(false);
  assert.deepEqual(f.calls.navigation, []);
  f.route(PROFILE); await f.phone(); assert.deepEqual(f.calls.navigation, []); noAutoplay(f);
});

test('登录提示 fail 不留下目的页或自动操作', async () => {
  const f = fixture(); const pending = f.gate.requireLogin(f.api, '开门');
  await until(() => f.calls.modals.length === 1);
  f.calls.modals[0].fail({ errMsg: 'synthetic modal failure' }); await pending;
  f.route(PROFILE); await f.phone(); assert.deepEqual(f.calls.navigation, []); noAutoplay(f);
});

test('真实 switchTab fail 回调清除原来源，之后显式登录不返回旧开门页', async () => {
  const f = fixture(); f.failNextTab(); await f.promptUnlock();
  assert.deepEqual(f.calls.navigationFailures, [{ url: PROFILE, callbackType: 'function' }]);
  assert.equal(f.current(), 'pages/unlock/index', 'failed navigation must not change the synthetic route');
  assert.equal(f.state.authenticated, false);
  const count = f.calls.navigation.length;
  f.route(PROFILE); await f.phone();
  assert.equal(f.state.authenticated, true, 'subsequent phone login itself is legitimate');
  assert.equal(f.calls.navigation.length, count, 'the failed transition must clear its stale return target'); noAutoplay(f);
});

test('直接进入我的页手机号登录保持我的页', async () => {
  const f = fixture(); f.route(PROFILE); await f.phone();
  assert.deepEqual(f.calls.navigation, []); assert.equal(f.current(), 'pages/profile/index'); noAutoplay(f);
});

test('独立模拟密码登录仍返回我的页，没有旧来源时不猜开门页', async () => {
  const f = fixture(); f.route(PROFILE); await f.password();
  assert.deepEqual(last(f), { kind: 'switchTab', url: PROFILE }); noAutoplay(f);
});

test('手机号授权取消不登录、不返回，仍可稍后显式重试', async () => {
  const f = fixture(); await f.promptUnlock(); const profile = f.page('profile'); profile.onLoad();
  const count = f.calls.navigation.length; await profile.login({ detail: { errMsg: 'getPhoneNumber:fail user deny' } });
  assert.equal(f.calls.navigation.length, count); assert.deepEqual(f.calls.phones, []); noAutoplay(f);
});

test('手机号认证失败不返回、不自动重试或触发开门', async () => {
  let attempts = 0;
  const f = fixture({ loginWithPhone: async () => { attempts++; throw new Error('synthetic authentication failed'); } });
  await f.promptUnlock(); const count = f.calls.navigation.length; await f.phone();
  assert.equal(attempts, 1); assert.equal(f.calls.navigation.length, count); assert.equal(f.state.authenticated, false);
  f.api.loginWithPhone = async () => { attempts++; f.authorize(); return USER; };
  await f.phone();
  assert.equal(attempts, 2, 'second attempt is an explicit new login only');
  assert.equal(f.calls.navigation.length, count, 'failed attempt must clear the old destination even if retry succeeds'); noAutoplay(f);
});

test('密码认证失败不返回，原密码已清且无自动重试', async () => {
  let attempts = 0;
  const f = fixture({ loginWithPassword: async () => { attempts++; throw new Error('synthetic authentication failed'); } });
  await f.promptUnlock(); const login = await f.password();
  assert.equal(attempts, 1); assert.equal(login.data.password, '');
  assert.deepEqual(last(f), { kind: 'switchTab', url: PROFILE }); noAutoplay(f);
});

test('非 Tab 私有页仅恢复安全 id，来源 options 的机密与动作字段不进入 URL', async () => {
  const f = fixture();
  await f.promptRoute('pages/chat/index', { id: 'synthetic-chat_01', password: INPUT.password, token: 'synthetic-secret', action: 'open', employeeNo: 'synthetic-person' });
  await f.phone();
  assert.deepEqual(last(f), { kind: 'navigateTo', url: '/pages/chat/index?id=synthetic-chat_01' }); noAutoplay(f);
});

test('Tab 来源丢弃所有 query 字段，不把开门动作和身份写入导航', async () => {
  const f = fixture(); await f.promptRoute('pages/unlock/index', { family: '1', id: 'synthetic-device', token: 'synthetic-secret', password: INPUT.password });
  await f.phone(); assert.deepEqual(last(f), { kind: 'switchTab', url: UNLOCK }); noAutoplay(f);
});

test('未注册、外部、穿越和登录循环来源均不恢复', async () => {
  for (const route of ['https://synthetic.invalid/page', 'pages/../unlock/index', 'pages/not-registered/index', 'pages/account-login/index', 'pages/profile/index']) {
    const f = fixture(); await f.promptRoute(route, { id: 'synthetic-id' }); const count = f.calls.navigation.length;
    await f.phone(); assert.equal(f.calls.navigation.length, count, route); noAutoplay(f);
  }
});

test('私有页非法 id 不恢复为带注入 query 的目标', async () => {
  for (const id of ['../synthetic', 'synthetic&token=secret', 'synthetic\nvalue', '']) {
    const f = fixture(); await f.promptRoute('pages/chat/index', { id });
    const count = f.calls.navigation.length; await f.phone();
    assert.equal(f.calls.navigation.length, count, JSON.stringify(id)); noAutoplay(f);
  }
});

test('原来源在登录页外被切走，旧上下文不劫持后来的登录', async () => {
  const f = fixture(); await f.promptUnlock(); f.route('/pages/home/index');
  const count = f.calls.navigation.length; await f.phone();
  assert.equal(f.calls.navigation.length, count); noAutoplay(f);
});

test('密码页隐藏后的迟到成功不返回，私密输入与自动开门保持清空', async () => {
  const d = deferred(); const f = fixture({ loginWithPassword: () => d.promise }); await f.promptUnlock();
  f.route(PASSWORD);
  const login = f.page('account-login'); login.onLoad(); login.onUsernameInput({ detail: { value: INPUT.username } }); login.onPasswordInput({ detail: { value: INPUT.password } });
  const pending = login.submit(); const count = f.calls.navigation.length; login.onHide(); f.authorize(); d.resolve(USER); await pending;
  assert.equal(f.calls.navigation.length, count); assert.equal(login.data.password, ''); noAutoplay(f);
});

test('密码页卸载后的迟到成功不返回或复活旧表单', async () => {
  const d = deferred(); const f = fixture({ loginWithPassword: () => d.promise }); await f.promptUnlock();
  f.route(PASSWORD); const login = f.page('account-login'); login.onLoad(); login.onPasswordInput({ detail: { value: INPUT.password } });
  const pending = login.submit(); const count = f.calls.navigation.length; login.onUnload(); f.api.logout(); d.resolve(USER); await pending;
  assert.equal(f.calls.navigation.length, count); assert.equal(login.data.password, ''); noAutoplay(f);
});

test('手机号页隐藏后的迟到成功不返回或重放原操作', async () => {
  const d = deferred(); const f = fixture({ loginWithPhone: () => d.promise }); await f.promptUnlock();
  const profile = f.page('profile'); profile.onLoad(); if (profile.onShow) await profile.onShow();
  const pending = profile.login({ detail: { code: 'synthetic-delayed-phone-code' } });
  const count = f.calls.navigation.length; profile.onHide(); f.authorize(); d.resolve(USER); await pending;
  assert.equal(f.calls.navigation.length, count); noAutoplay(f);
});

test('手机号页卸载且退出登录后旧成功不跨登录时代返回', async () => {
  const d = deferred(); const f = fixture({ loginWithPhone: () => d.promise }); await f.promptUnlock();
  const profile = f.page('profile'); profile.onLoad(); if (profile.onShow) await profile.onShow();
  const pending = profile.login({ detail: { code: 'synthetic-cancelled-phone-code' } });
  const count = f.calls.navigation.length; profile.onUnload(); f.api.logout(); d.resolve(USER); await pending;
  assert.equal(f.calls.navigation.length, count); assert.equal(f.state.authenticated, false); noAutoplay(f);
});

test('未建立真实认证能力时假成功返回值不能触发返回', async () => {
  const f = fixture({ loginWithPhone: async () => USER }); await f.promptUnlock();
  const count = f.calls.navigation.length; await f.phone();
  assert.equal(f.calls.navigation.length, count); assert.equal(f.state.authenticated, false); noAutoplay(f);
});

test('登录返回 capability 同域独立单次，伪造及旧 attempt 不能消费新 attempt', async () => {
  const f = fixture(); await f.promptUnlock();
  const foreign = fixture(); await foreign.promptUnlock(); const foreignCapability = foreign.gate.beginLoginReturn(foreign.api);
  const old = f.gate.beginLoginReturn(f.api); const current = f.gate.beginLoginReturn(f.api);
  assert.ok(old && current); assert.notEqual(old, current);
  f.authorize(); const count = f.calls.navigation.length;
  assert.equal(f.gate.finishLoginReturn(f.api, {}), false);
  assert.equal(f.gate.finishLoginReturn(f.api, foreignCapability), false);
  assert.equal(f.gate.finishLoginReturn(f.api, old), false);
  assert.equal(f.calls.navigation.length, count);
  assert.equal(f.gate.finishLoginReturn(f.api, current), true);
  assert.deepEqual(last(f), { kind: 'switchTab', url: UNLOCK });
  assert.equal(f.gate.finishLoginReturn(f.api, current), false);
  assert.equal(f.calls.navigation.length, count + 1); noAutoplay(f);
});

test('超过五分钟的原路由上下文不再返回', async () => {
  const f = fixture(); await f.promptUnlock(); const capability = f.gate.beginLoginReturn(f.api);
  f.advance(300001); f.authorize(); const count = f.calls.navigation.length;
  assert.equal(f.gate.finishLoginReturn(f.api, capability), false);
  assert.equal(f.calls.navigation.length, count); noAutoplay(f);
});

test('显式清除登录返回后旧 capability 不复活原页', async () => {
  const f = fixture(); await f.promptUnlock(); const capability = f.gate.beginLoginReturn(f.api);
  f.gate.clearLoginReturn(); f.authorize(); const count = f.calls.navigation.length;
  assert.equal(f.gate.finishLoginReturn(f.api, capability), false);
  assert.equal(f.calls.navigation.length, count); noAutoplay(f);
});

test('开门页移除刷新图标并将查看全部靠右，保留已有下拉刷新与重试方法', () => {
  const template = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/unlock/index.wxml'), 'utf8');
  const source = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/unlock/index.js'), 'utf8');
  const styles = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/unlock/index.wxss'), 'utf8');
  assert.doesNotMatch(template, /refresh-button|unlock-refresh\.png/);
  assert.match(template, /bindtap="refresh"/, '失败重试入口仍保留');
  assert.match(source, /onPullDownRefresh\(\)\s*\{\s*return this\.load\(\)/);
  assert.match(source, /refresh\(\)\s*\{\s*return this\.load\(\)/);
  assert.match(template, /<view class="section-heading recent-heading">\s*<text>平台开门记录<\/text>\s*<view class="record-heading-action">\s*<button class="view-all" bindtap="showRecords">/);
  const action = styles.match(/\.record-heading-action\s*\{([^}]+)\}/);
  assert.ok(action, '记录标题栏的右侧容器有专属样式');
  assert.match(action[1], /margin-left\s*:\s*auto/);
  const viewAll = styles.match(/\.view-all\s*\{([^}]+)\}/);
  assert.ok(viewAll, '查看全部仍有专属样式');
  assert.match(viewAll[1], /width\s*:\s*100%/);
  assert.match(viewAll[1], /margin\s*:\s*0\s*[;}]/);
  assert.match(viewAll[1], /border\s*:\s*0\s*[;}]/);
  assert.match(viewAll[1], /justify-content\s*:\s*flex-end/);
});
