'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the existing independent network guard');
guard.assertLoadTimeClean();
const guardCheck = guard.selfTest();
assert.equal(guardCheck.forwarded, 0);
const networkBaseline = guard.snapshot();
test.after(() => guard.assertNoViolations(networkBaseline, 'door client synthetic suite'));
const ROOT = path.resolve(__dirname, '..');
const clone = value => structuredClone(value);
function load(relative, imports = {}, globals = {}) {
  const module = { exports: {} };
  const bindings = { module, exports: module.exports, require(name) {
    assert.ok(Object.hasOwn(imports, name), `Unexpected import ${name}`);
    return imports[name];
  }, ...globals };
  vm.runInThisContext(`(function(${Object.keys(bindings).join(',')}){${fs.readFileSync(path.join(ROOT, relative), 'utf8')}\n})`,
    { filename: path.join(ROOT, relative) })(...Object.values(bindings));
  return module.exports;
}
const JOB = 'synthetic-command-1';
const ID = 'synthetic-gate-1';
const queued = () => ({ commandId: JOB, status: 'QUEUED', expiresAt: Date.now() + 15000,
  physicalStateVerified: false, retryAllowed: false });
function apiFixture() {
  const config = { mode: 'live', cloudEnv: 'synthetic-env', allowDeviceOperations: true };
  const calls = [];
  let handler = async () => ({ code: 0, data: queued() });
  const wx = { getStorageSync() {}, setStorageSync() {}, removeStorageSync() {}, cloud: {
    async callFunction(request) {
      if (request.name === 'phoneLogin') return { result: { code: 0,
        userInfo: { _id: 'synthetic-user', role: 'user', houses: [] } } };
      calls.push(clone(request));
      return { result: await handler(request) };
    },
  } };
  const api = load('miniprogram/services/api.js', { '../config/runtime': config, './demo': { conversations: [] } }, { wx });
  return { config, calls, api, handler: value => { handler = value; },
    login: () => api.loginWithPhone('synthetic-phone-code') };
}
test('locked client sends no cloud request, including for a Hikvision DTO', async () => {
  const f = apiFixture(); await f.login(); f.config.allowDeviceOperations = false;
  await assert.rejects(f.api.unlockDevice({ deviceId: ID, platform: 'hikvision' }), /暂时无法开门/);
  assert.equal(f.calls.length, 0);
});
test('Hikvision request sends only the identifier and unique request ID, not supplied authority', async () => {
  const f = apiFixture(); await f.login();
  const reply = await f.api.unlockDevice({ deviceId: ID, platform: 'hikvision',
    doorNo: 9, username: 'SYNTHETIC_SUPPRESSED', password: 'SYNTHETIC_SUPPRESSED', approved: true });
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].name, 'doorCommand');
  assert.deepEqual(Object.keys(f.calls[0].data).sort(), ['action', 'deviceId', 'requestId']);
  assert.equal(f.calls[0].data.action, 'request'); assert.equal(f.calls[0].data.deviceId, ID);
  assert.match(f.calls[0].data.requestId, /^[A-Za-z0-9_-]{1,128}$/);
  assert.equal(reply.data.status, 'QUEUED'); assert.equal(reply.data.physicalStateVerified, false);
  assert.doesNotMatch(JSON.stringify(f.calls), /SYNTHETIC_SUPPRESSED|approved|doorNo/);
});
test('a queued reply cannot inject success, physical-open proof, or connection material', async () => {
  const f = apiFixture(); await f.login();
  f.handler(async () => ({ code: 0, data: { ...queued(), success: true, physicalStateVerified: true,
    password: 'SYNTHETIC_SUPPRESSED', retryAllowed: true } }));
  const reply = await f.api.unlockDevice({ deviceId: ID, platform: 'hikvision' });
  assert.equal(reply.data.status, 'QUEUED'); assert.equal(reply.data.physicalStateVerified, false);
  assert.equal(reply.data.retryAllowed, false); assert.equal(Object.hasOwn(reply.data, 'success'), false);
  assert.doesNotMatch(JSON.stringify(reply), /SYNTHETIC_SUPPRESSED/);
});
test('each explicit new command has a distinct request ID and no automatic request retry', async () => {
  const f = apiFixture(); await f.login();
  await f.api.unlockDevice({ deviceId: ID, platform: 'hikvision' });
  await f.api.unlockDevice({ deviceId: ID, platform: 'hikvision' });
  assert.notEqual(f.calls[0].data.requestId, f.calls[1].data.requestId);
  f.handler(async () => { throw new Error('SYNTHETIC_TRANSPORT'); });
  await assert.rejects(f.api.unlockDevice({ deviceId: ID, platform: 'hikvision' }));
  assert.equal(f.calls.length, 3); assert.ok(f.calls.every(call => call.name === 'doorCommand'));
});
test('concurrent duplicate requests are suppressed before the first reply', async () => {
  const f = apiFixture(); await f.login(); let finish;
  f.handler(() => new Promise(resolve => { finish = resolve; }));
  const first = f.api.unlockDevice({ deviceId: ID, platform: 'hikvision' });
  await assert.rejects(f.api.unlockDevice({ deviceId: ID, platform: 'hikvision' }), /重复/);
  assert.equal(f.calls.length, 1); finish({ code: 0, data: queued() }); await first;
});
test('logout while the command response is pending cannot expose the old response', async () => {
  const f = apiFixture(); await f.login(); let finish;
  f.handler(() => new Promise(resolve => { finish = resolve; }));
  const pending = f.api.unlockDevice({ deviceId: ID, platform: 'hikvision' });
  f.api.logout(); finish({ code: 0, data: queued() });
  await assert.rejects(pending, /登录/); assert.equal(f.calls.length, 1);
});
test('status queries preserve login generation and admit only one command ID', async () => {
  const f = apiFixture(); await f.login(); const epoch = f.api.getLoginEpoch();
  const reply = await f.api.getDoorCommandStatus(JOB, epoch);
  assert.equal(reply.commandId, JOB);
  assert.deepEqual(f.calls[0].data, { action: 'getStatus', commandId: JOB });
  await assert.rejects(f.api.getDoorCommandStatus(JOB, epoch + 1), /登录/);
  await assert.rejects(f.api.getDoorCommandStatus('../other'), /无效/);
  assert.equal(f.calls.length, 1);
});
for (const invalid of [null, { ...queued(), commandId: 'another-command' }, { ...queued(), status: 'OPENED' }]) {
  test(`malformed status response is rejected (${invalid && invalid.status || 'null'})`, async () => {
    const f = apiFixture(); await f.login(); f.handler(async () => ({ code: 0, data: invalid }));
    await assert.rejects(f.api.getDoorCommandStatus(JOB), /未确认/); assert.equal(f.calls.length, 1);
  });
}
test('ttlock unlock routes to the unlock function with deviceId and a server-owned requestId, never a client method', async () => {
  const f = apiFixture(); await f.login(); f.handler(async () => ({ code: 0 }));
  await f.api.unlockDevice({ deviceId: ID, platform: 'ttlock' });
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].name, 'unlock');
  assert.deepEqual(Object.keys(f.calls[0].data).sort(), ['deviceId', 'requestId']);
  assert.equal(f.calls[0].data.deviceId, ID);
  assert.match(f.calls[0].data.requestId, /^[A-Za-z0-9_-]{1,128}$/);
});
test('an unspecified legacy platform uses the same unlock route with deviceId and a server-owned requestId', async () => {
  const f = apiFixture(); await f.login(); f.handler(async () => ({ code: 0 }));
  await f.api.unlockDevice({ deviceId: ID });
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].name, 'unlock');
  assert.deepEqual(Object.keys(f.calls[0].data).sort(), ['deviceId', 'requestId']);
  assert.equal(f.calls[0].data.deviceId, ID);
  assert.match(f.calls[0].data.requestId, /^[A-Za-z0-9_-]{1,128}$/);
});
test('Tuya is out of scope and rejects before any cloud call', async () => {
  const f = apiFixture(); await f.login(); f.handler(async () => ({ code: 0 }));
  await assert.rejects(f.api.unlockDevice({ deviceId: ID, platform: 'tuya' }), /当前产品不支持该门锁平台/);
  assert.equal(f.calls.length, 0);
});
test('platform records keep queued/unknown separate from accepted despite bogus success flags', async () => {
  const f = apiFixture(); await f.login();
  f.handler(async () => ({ code: 0, data: { records: ['queued','executing','unknown_no_retry','command_accepted','device_rejected'].map((status, i) =>
    ({ id: String(i), source: 'miniprogram', method: 'remote', status, success: true })) } }));
  const rows = await f.api.listUnlockRecords();
  assert.deepEqual(rows.map(row => row.success), [null,null,null,true,false]);
  assert.deepEqual(rows.map(row => row.status), ['请求已排队','正在处理','开门失败','指令成功','开门失败']);
});

test('every failed door record shows the uniform label while preserving unknown vs negative evidence', async () => {
  const f = apiFixture(); await f.login();
  const states = ['device_rejected','replay_rejected','invalid_command','invalidated','expired','request_failed','unknown_no_retry','result_unknown'];
  f.handler(async () => ({ code: 0, data: { records: states.map(status => ({
    status, id: status, source: 'miniprogram', method: 'remote', success: true, msg: 'SYNTHETIC_ERROR',
  })) } }));
  const rows = await f.api.listUnlockRecords();
  assert.deepEqual(rows.map(r => r.status), states.map(() => '开门失败'));
  assert.deepEqual(rows.map(r => r.success), [false,false,false,false,false,false,null,null]);
});
for (const platform of ['hikvision','ttlock']) {
  test(platform + ' transport and backend errors never supply displayable codes or service text', async () => {
    const f = apiFixture(); await f.login();
    for (const handler of [
      async () => { throw Object.assign(new Error('SYNTHETIC_REASON'), { errCode: -403 }); },
      async () => ({ code:'DEVICE_COMMAND_UNRESOLVED', msg:'SYNTHETIC_REASON' }),
    ]) {
      f.handler(handler);
      await assert.rejects(f.api.unlockDevice({ deviceId: ID, platform }), e => e.message === '开门失败');
    }
    assert.equal(f.calls.length, 2);
  });
}

function pageFixture() {
  const state = { authenticated: true, epoch: 1 };
  const calls = { requests: 0, statuses: 0, reads: 0, modals: [] };
  const timers = new Map(); let timerId = 0; let statusHandler = async () => ({ ...queued(), status: 'COMMAND_ACCEPTED' });
  const clock = { set(fn, delay) { const id = ++timerId; timers.set(id, { fn, delay }); return id; },
    clear(id) { timers.delete(id); }, start(delay) { const entry = [...timers].find(([, item]) => item.delay === delay);
      assert.ok(entry, `Missing synthetic timer ${delay}`); timers.delete(entry[0]); return entry[1].fn(); },
    count: () => timers.size };
  const lock = { id: ID, deviceId: ID, platform: 'hikvision', houseId: 'public', type: 'main', name: '合成大门' };
  const api = { isDemo: () => false, isAuthenticated: () => state.authenticated,
    getLoginEpoch: () => state.authenticated ? state.epoch : null,
    getProfile: async () => state.authenticated ? { _id: 'synthetic-user', authenticated: true, houses: [] } : null,
    getDefaultGate: () => ({ name: '栖山苑大门', deviceId: ID }),
    getAccessOverview: async () => { calls.reads++; return { locks: [clone(lock)], residences: [] }; },
    listUnlockRecords: async () => [], listFamily: async () => [],
    unlockDevice: async () => { calls.requests++; return { code: 0, data: queued() }; },
    getDoorCommandStatus: async () => { calls.statuses++; return statusHandler(); } };
  const wx = { showModal(options) { calls.modals.push(options); }, showToast() {}, stopPullDownRefresh() {} };
  const helper = load('miniprogram/utils/access-cards.js');
  const login = load('miniprogram/utils/require-login.js', {}, { wx });
  let definition;
  load('miniprogram/pages/unlock/index.js', { '../../services/api': api, '../../utils/require-login': login,
    '../../utils/access-cards': helper,
    '../../utils/layout': { getNavigationLayout: () => ({ statusBarHeight: 20, navHeight: 44, navSideWidth: 104 }) } },
  { wx, Page: value => { definition = value; },
    getApp: () => ({ globalData: { statusBarHeight: 20 } }), setTimeout: clock.set, clearTimeout: clock.clear });
  const page = { ...definition, data: clone(definition.data), setData(values) { Object.assign(this.data, values); },
    getTabBar: () => ({ setData() {} }) };
  const begin = async () => {
    await page.onLoad({});
    await page.onUnlock({ currentTarget: { dataset: { cardKey: 'gate' } } });
    return calls.modals.find(row => row.title === '确认开门');
  };
  return { state, calls, api, page, clock, begin, setStatus: value => { statusHandler = value; } };
}
async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); }
test('queued UI keeps the action pending until a device-accepted terminal result', async () => {
  const f = pageFixture(); const confirm = await f.begin();
  const action = confirm.success({ confirm: true }); await flush();
  assert.equal(f.calls.requests, 1); assert.equal(f.page.data.pendingId, ID);
  assert.equal(f.calls.modals.length, 1); await f.clock.start(600); await action;
  assert.equal(f.calls.statuses, 1); assert.equal(f.calls.modals.at(-1).title, '指令已接受');
  assert.match(f.calls.modals.at(-1).content, /现场确认/); assert.equal(f.page.data.pendingId, '');
});
test('hiding the page before a status poll stops all subsequent polls and old result UI', async () => {
  const f = pageFixture(); const confirm = await f.begin(); const action = confirm.success({ confirm: true });
  await flush(); f.page.onHide(); await action;
  assert.equal(f.calls.requests, 1); assert.equal(f.calls.statuses, 0);
  assert.equal(f.calls.modals.length, 1); assert.equal(f.clock.count(), 0);
});
test('logout before the first timer sends no status query', async () => {
  const f = pageFixture(); const confirm = await f.begin(); const action = confirm.success({ confirm: true });
  await flush(); f.state.authenticated = false; await f.clock.start(600); await action;
  assert.equal(f.calls.statuses, 0); assert.equal(f.calls.modals.length, 1);
});
test('new login during an in-flight poll cannot render the old account result', async () => {
  const f = pageFixture(); let finish;
  f.setStatus(() => new Promise(resolve => { finish = resolve; }));
  const confirm = await f.begin(); const action = confirm.success({ confirm: true }); await flush();
  const poll = f.clock.start(600); await flush(); f.state.epoch++;
  finish({ ...queued(), status: 'COMMAND_ACCEPTED' }); await poll; await action;
  assert.equal(f.calls.statuses, 1); assert.equal(f.calls.modals.length, 1); assert.equal(f.clock.count(), 0);
});
test('deadline finishes a hung status request without resending or rendering its late result', async () => {
  const f = pageFixture(); let finish;
  f.setStatus(() => new Promise(resolve => { finish = resolve; }));
  const confirm = await f.begin(); const action = confirm.success({ confirm: true }); await flush();
  const poll = f.clock.start(600); await flush(); f.clock.start(12000); await action;
  assert.equal(f.calls.modals.at(-1).title, '开门失败'); assert.equal(f.calls.requests, 1);
  const count = f.calls.modals.length; finish({ ...queued(), status: 'COMMAND_ACCEPTED' }); await poll;
  assert.equal(f.calls.modals.length, count); assert.equal(f.calls.statuses, 1); assert.equal(f.clock.count(), 0);
});
for (const state of ['UNKNOWN_NO_RETRY','DEVICE_REJECTED','EXPIRED','REPLAY_REJECTED','INVALID_COMMAND','INVALIDATED']) {
  test(`terminal ${state} never says physically opened and never retries`, async () => {
    const f = pageFixture(); f.setStatus(async () => ({ ...queued(), status: state }));
    const confirm = await f.begin(); const action = confirm.success({ confirm: true }); await flush();
    await f.clock.start(600); await action;
    assert.equal(f.calls.requests, 1); assert.equal(f.calls.statuses, 1);
    assert.equal(f.calls.modals.at(-1).title, '开门失败');
    assert.equal(f.calls.modals.at(-1).content || '', '');
  });
}
test('status failure keeps the outcome unconfirmed and never creates a second command', async () => {
  const f = pageFixture(); f.setStatus(async () => { throw Error('SYNTHETIC_PRIVATE_REASON'); });
  const confirm = await f.begin(); const action = confirm.success({ confirm: true }); await flush();
  await f.clock.start(600); await action;
  assert.equal(f.calls.requests, 1); assert.equal(f.calls.modals.at(-1).title, '开门失败');
  assert.doesNotMatch(JSON.stringify(f.calls.modals), /SYNTHETIC_PRIVATE_REASON/);
});
test('provider mutation while confirmation is open cancels before any command', async () => {
  const f = pageFixture(); const confirm = await f.begin(); f.page.data.locks[0].platform = 'ttlock';
  await confirm.success({ confirm: true }); assert.equal(f.calls.requests, 0); assert.equal(f.calls.statuses, 0);
});
test('malformed status response remains bounded and unconfirmed', async () => {
  const f = pageFixture(); f.setStatus(async () => undefined);
  const confirm = await f.begin(); const action = confirm.success({ confirm: true }); await flush();
  await f.clock.start(600); await action;
  assert.equal(f.calls.modals.at(-1).title, '开门失败'); assert.equal(f.clock.count(), 0);
});
