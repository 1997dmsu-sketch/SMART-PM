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
function backend() {
  const state = {
    openid: 'synthetic-user', failAudit: false, failMetadata: false, failTransport: false, failRooms: false,
    users: [{ _id: 'synthetic-user-doc', _openid: 'synthetic-user', role: 'user', houses: ['synthetic-house-1'] }],
    rooms: [
      { houseId: 'synthetic-house-1', community: '栖山苑', roomNo: '1203' },
      { houseId: 'synthetic-other-house', community: '合成其他项目', roomNo: '9999' },
    ],
    devices: [
      { _id: 'synthetic-public-doc', deviceId: 'synthetic-public-door', deviceName: '栖山苑大门', platform: 'ttlock', lockId: 101, houseId: 'public', sortOrder: 1 },
      { _id: 'synthetic-room-doc', deviceId: 'synthetic-room-door', deviceName: '旧房间名', platform: 'ttlock', lockId: 102, houseId: 'synthetic-house-1', sortOrder: 2 },
      { _id: 'synthetic-other-doc', deviceId: 'synthetic-other-door', deviceName: '其他住户房间', platform: 'ttlock', lockId: 103, houseId: 'synthetic-other-house', sortOrder: 3 },
    ],
    sys_config: [
      { key: 'ttlock_client_id', value: 'SYNTHETIC_CLIENT_ID' },
      { key: 'ttlock_client_secret', value: 'SYNTHETIC_CLIENT_SECRET' },
      { key: 'ttlock_username', value: 'SYNTHETIC_ACCOUNT' },
      { key: 'ttlock_password_md5', value: 'SYNTHETIC_PASSWORD_HASH' },
      { key: 'tuya_access_id', value: 'SYNTHETIC_ACCESS_ID' },
      { key: 'tuya_access_secret', value: 'SYNTHETIC_ACCESS_SECRET' },
    ],
    unlockRecords: [],
  };
  const calls = { reads: [], writes: [], fetches: [] };
  function matches(row, filter) {
    return Object.entries(filter).every(([key, value]) => key === '$or'
      ? value.some(branch => matches(row, branch))
      : value && Array.isArray(value.syntheticIn) ? value.syntheticIn.includes(row[key]) : row[key] === value);
  }
  const db = {
    command: { in: values => ({ syntheticIn: copy(values) }) },
    serverDate: () => new Date('2026-12-01T03:00:00Z'),
    collection(name) {
      assert.ok(Object.hasOwn(state, name) && Array.isArray(state[name]), `Unexpected collection ${name}`);
      function query(filter = {}, ordering, maximum = 100) {
        return {
          where: next => query(next, ordering, maximum),
          orderBy: (key, direction) => query(filter, { key, direction }, maximum),
          limit: value => query(filter, ordering, value),
          async get() {
            calls.reads.push({ collection: name, filter: copy(filter), limit: maximum });
            if (name === 'rooms' && state.failRooms) throw new Error('SYNTHETIC_ROOMS_UNAVAILABLE');
            const rows = state[name].filter(row => matches(row, filter)).map(copy);
            if (ordering) rows.sort((a, b) => (Number(a[ordering.key]) - Number(b[ordering.key])) * (ordering.direction === 'desc' ? -1 : 1));
            return { data: rows.slice(0, maximum) };
          },
          async add({ data }) {
            if (name === 'unlockRecords' && state.failAudit) throw new Error('SYNTHETIC_AUDIT_UNAVAILABLE');
            const record = { ...copy(data), _id: `synthetic-added-${state[name].length}` };
            calls.writes.push({ collection: name, data: copy(record) }); state[name].push(record);
            return { _id: record._id };
          },
          doc(id) { return { async update({ data }) {
            if (name === 'devices' && state.failMetadata) throw new Error('SYNTHETIC_METADATA_UNAVAILABLE');
            calls.writes.push({ collection: name, id, data: copy(data) });
            const row = state[name].find(item => item._id === id); if (row) Object.assign(row, copy(data));
          } }; },
        };
      }
      return query();
    },
  };
  const cloud = { init() {}, database: () => db, getWXContext: () => ({ OPENID: state.openid }) };
  const globals = { console: { warn() {}, error() {} }, URLSearchParams };
  const imports = { 'wx-server-sdk': cloud, crypto, 'node-fetch': async (url, options) => {
    calls.fetches.push({ url, method: options.method });
    if (state.failTransport) throw new Error('SYNTHETIC_SENSITIVE_TRANSPORT_REASON');
    const tuya = url.includes('openapi.tuyacn.com');
    const auth = url.endsWith('/oauth2/token') || url.includes('/v1.0/token?');
    if (!auth && state.failOpenTransport) throw new Error('SYNTHETIC_SENSITIVE_TRANSPORT_REASON');
    return { ok: auth || (state.openHttpStatus || 200) < 300,
      status: auth ? 200 : state.openHttpStatus || 200,
      async json() {
        if (!auth && state.failOpenJson) throw new Error('SYNTHETIC_JSON_ERROR');
        return auth ? tuya ? { success: true, result: { access_token: 'SYNTHETIC_TOKEN', expire_time: 7200 } }
          : { access_token: 'SYNTHETIC_TOKEN', expires_in: 172800 }
          : Object.hasOwn(state, 'openResponse') ? state.openResponse : tuya ? { success: true } : { errcode: 0 };
      } };
  } };
  return { state, calls,
    devices: load('cloudfunctions/getDevices/index.js', imports, globals).main,
    unlock: load('cloudfunctions/unlock/index.js', imports, globals).main,
    records: load('cloudfunctions/unlockRecords/index.js', imports, globals).main };
}

test('authorized device overview includes only the current resident actual room and preserves device IDs', async () => {
  const f = backend(); const result = await f.devices({});
  assert.equal(result.code, 0);
  assert.deepEqual(result.data.devices.map(row => row.deviceId), ['synthetic-public-door', 'synthetic-room-door']);
  assert.deepEqual(result.data.residences, [{ houseId: 'synthetic-house-1', community: '栖山苑', roomNo: '1203', displayName: '栖山苑 · 1203房' }]);
  assert.equal(result.data.devices[1].name, '栖山苑 1203房门');
  assert.equal(result.data.residencesUnavailable, false);
  assert.equal(f.calls.writes.length, 0);
});
test('multiple owned rooms are all returned without choosing the first room', async () => {
  const f = backend(); f.state.users[0].houses.push('synthetic-house-2');
  f.state.rooms.push({ houseId: 'synthetic-house-2', community: '栖山苑', roomNo: '1204' });
  const result = await f.devices({});
  assert.deepEqual(result.data.residences.map(row => row.roomNo), ['1203', '1204']);
});
test('admin device visibility does not leak other residents room metadata into the admin residence', async () => {
  const f = backend(); f.state.users[0].role = 'admin';
  const result = await f.devices({});
  assert.equal(result.data.devices.length, 3);
  assert.deepEqual(result.data.residences.map(row => row.roomNo), ['1203']);
  assert.equal(result.data.devices[2].roomNo, '');
});
test('duplicate or absent room records remain explicitly unavailable and do not create a guessed room', async () => {
  for (const duplicate of [true, false]) {
    const f = backend();
    if (duplicate) f.state.rooms.push(copy(f.state.rooms[0])); else f.state.rooms.shift();
    const result = await f.devices({});
    assert.deepEqual(result.data.residences, []); assert.equal(result.data.residencesUnavailable, true);
    assert.equal(result.data.devices[1].name, '旧房间名');
  }
});
test('a room metadata outage does not change existing device permission filtering', async () => {
  const f = backend(); f.state.failRooms = true;
  const result = await f.devices({});
  assert.equal(result.code, 0); assert.equal(result.data.residencesUnavailable, true);
  assert.deepEqual(result.data.devices.map(row => row.deviceId), ['synthetic-public-door', 'synthetic-room-door']);
});
test('unknown identities cannot query even public devices without a WeChat identity', async () => {
  const f = backend(); f.state.openid = '';
  assert.equal((await f.devices({})).code, 403); assert.equal(f.calls.reads.length, 0);
});
test('an unbound account receives no invented room or barrier device', async () => {
  const f = backend(); f.state.users[0].houses = [];
  const result = await f.devices({});
  assert.deepEqual(result.data.residences, []);
  assert.deepEqual(result.data.devices.map(row => row.deviceId), ['synthetic-public-door']);
  assert.equal(f.calls.writes.length, 0);
});
test('platform command succeeds with server-owned source and method; physical opening stays unverified', async () => {
  const f = backend();
  const result = await f.unlock({ deviceId: 'synthetic-room-door', source: 'device-face', method: 'face', success: false });
  assert.equal(result.code, 0); assert.equal(result.data.source, 'miniprogram'); assert.equal(result.data.method, 'remote');
  assert.equal(result.data.physicalStateVerified, false); assert.match(result.msg, /请现场确认/);
  assert.equal(f.calls.fetches.length, 2); assert.equal(f.state.unlockRecords.length, 1);
  const record = f.state.unlockRecords[0];
  assert.equal(record.source, 'miniprogram'); assert.equal(record.method, 'remote');
  assert.equal(record.status, 'command_accepted'); assert.equal(record.success, true);
  assert.equal(record.physicalStateVerified, false); assert.equal(typeof record.requestId, 'string');
});
test('audit insertion failure after device success never returns a false command failure', async () => {
  const f = backend(); f.state.failAudit = true;
  const result = await f.unlock({ deviceId: 'synthetic-room-door' });
  assert.equal(result.code, 0); assert.equal(result.data.auditRecorded, false); assert.equal(result.data.lastUnlockSaved, true);
  assert.match(result.msg, /勿重复开门/); assert.equal(f.state.unlockRecords.length, 0);
  assert.equal(f.calls.fetches.length, 2);
});
test('metadata update failure after device success preserves exactly one successful ledger record', async () => {
  const f = backend(); f.state.failMetadata = true;
  const result = await f.unlock({ deviceId: 'synthetic-room-door' });
  assert.equal(result.code, 0); assert.equal(result.data.lastUnlockSaved, false);
  assert.equal(f.state.unlockRecords.length, 1); assert.equal(f.state.unlockRecords[0].success, true);
});
test('failed transport records the platform attempt without leaking the transport reason', async () => {
  const f = backend(); f.state.failTransport = true;
  const result = await f.unlock({ deviceId: 'synthetic-room-door' });
  assert.equal(result.code, 500); assert.equal(f.state.unlockRecords.length, 1);
  assert.equal(f.state.unlockRecords[0].success, false); assert.equal(f.state.unlockRecords[0].status, 'request_failed');
  assert.equal(f.state.unlockRecords[0].source, 'miniprogram');
  assert.doesNotMatch(JSON.stringify({ result, records: f.state.unlockRecords }), /SYNTHETIC_SENSITIVE_TRANSPORT_REASON/);
});
test('only an explicit platform success with successful HTTP can become an accepted command', async () => {
  for (const openResponse of [{}, null, [], { errcode: null }, { errcode: '0' }]) {
    const f = backend(); f.state.openResponse = openResponse;
    const result = await f.unlock({ deviceId: 'synthetic-room-door' });
    assert.equal(result.code, 502); assert.match(result.msg, /结果未确认/);
    assert.equal(f.state.unlockRecords.length, 1);
    assert.equal(f.state.unlockRecords[0].success, null);
    assert.equal(f.state.unlockRecords[0].status, 'result_unknown');
    assert.equal(f.calls.fetches.length, 2, 'one authentication and exactly one open request; no retries');
    assert.equal(f.calls.writes.some(call => call.collection === 'devices'), false);
  }
});
test('HTTP failure, unreadable response and lost open transport remain unknown without retries', async () => {
  for (const settings of [{ openHttpStatus: 500 }, { failOpenJson: true }, { failOpenTransport: true }]) {
    const f = backend(); Object.assign(f.state, settings);
    const result = await f.unlock({ deviceId: 'synthetic-room-door' });
    assert.equal(result.code, 502); assert.match(result.msg, /勿重复开门/);
    assert.equal(f.state.unlockRecords[0].success, null);
    assert.equal(f.state.unlockRecords[0].status, 'result_unknown');
    assert.equal(f.calls.fetches.length, 2);
    assert.equal(f.calls.writes.some(call => call.collection === 'devices'), false);
    assert.doesNotMatch(JSON.stringify({ result, records: f.state.unlockRecords }), /SYNTHETIC_SENSITIVE|SYNTHETIC_JSON/);
    const records = await f.records({});
    assert.equal(records.data.records[0].status, 'result_unknown');
    assert.equal(records.data.records[0].success, null);
  }
});
test('an explicit platform rejection is a failed request, never an accepted or unknown command', async () => {
  const f = backend(); f.state.openResponse = { errcode: -1, errmsg: 'SYNTHETIC_PLATFORM_REJECTION' };
  const result = await f.unlock({ deviceId: 'synthetic-room-door' });
  assert.equal(result.code, 500);
  assert.equal(f.state.unlockRecords[0].success, false);
  assert.equal(f.state.unlockRecords[0].status, 'request_failed');
  assert.equal(f.calls.fetches.length, 2);
  assert.equal(f.calls.writes.some(call => call.collection === 'devices'), false);
});
test('Tuya synthetic responses require the same explicit HTTP and boolean acceptance evidence', async () => {
  for (const [settings, expected] of [
    [{}, 'command_accepted'],
    [{ openResponse: {} }, 'result_unknown'],
    [{ openResponse: { success: 'true' } }, 'result_unknown'],
    [{ openHttpStatus: 500 }, 'result_unknown'],
    [{ failOpenJson: true }, 'result_unknown'],
    [{ failOpenTransport: true }, 'result_unknown'],
    [{ openResponse: { success: false, code: 'SYNTHETIC_REJECTION' } }, 'request_failed'],
  ]) {
    const f = backend(); Object.assign(f.state, settings);
    f.state.devices[1].platform = 'tuya'; f.state.devices[1].platformDeviceId = 'synthetic-platform-device';
    const result = await f.unlock({ deviceId: 'synthetic-room-door' });
    assert.equal(f.state.unlockRecords.length, 1);
    assert.equal(f.state.unlockRecords[0].status, expected);
    assert.equal(f.state.unlockRecords[0].success, expected === 'result_unknown' ? null : expected === 'command_accepted');
    assert.equal(result.code, expected === 'command_accepted' ? 0 : expected === 'result_unknown' ? 502 : 500);
    assert.equal(f.calls.fetches.length, 2, 'synthetic response validation does not prove the live Tuya signing protocol');
  }
});
test('missing, unknown, and Hikvision platforms are rejected with zero outbound API calls', async () => {
  for (const platform of [undefined, '', 'hikvision', 'other']) {
    const f = backend(); f.state.devices[1].platform = platform;
    assert.equal((await f.unlock({ deviceId: 'synthetic-room-door' })).code, 409);
    assert.equal(f.calls.fetches.length, 0); assert.equal(f.calls.writes.length, 0);
    assert.equal(f.calls.reads.some(call => call.collection === 'sys_config'), false);
  }
});
test('an unauthorized or ambiguous device cannot cause a command or ledger write', async () => {
  for (const ambiguous of [false, true]) {
    const f = backend();
    if (ambiguous) f.state.devices.push(copy(f.state.devices[1]));
    const result = await f.unlock({ deviceId: ambiguous ? 'synthetic-room-door' : 'synthetic-other-door' });
    assert.equal(result.code, 403); assert.equal(f.calls.fetches.length, 0); assert.equal(f.calls.writes.length, 0);
  }
});
test('invalid device IDs are rejected before database or transport access', async () => {
  for (const deviceId of ['', null, 1, '../door', 'door\n', 'door with spaces']) {
    const f = backend(); assert.equal((await f.unlock({ deviceId })).code, 400);
    assert.equal(f.calls.reads.length, 0); assert.equal(f.calls.fetches.length, 0);
  }
});
test('records return only this account server-marked platform remote requests', async () => {
  const f = backend();
  f.state.unlockRecords = [
    { _id: 'ok', _openid: f.state.openid, source: 'miniprogram', method: 'remote', success: true, deviceName: '合成门', createdAt: new Date() },
    { _id: 'fail', _openid: f.state.openid, source: 'miniprogram', method: 'remote', success: false, createdAt: new Date() },
    { _id: 'legacy', _openid: f.state.openid, method: 'remote', success: true },
    { _id: 'face', _openid: f.state.openid, source: 'device', method: 'face', success: true },
    { _id: 'other', _openid: 'synthetic-other-user', source: 'miniprogram', method: 'remote', success: true },
  ];
  const result = await f.records({ limit: 20 });
  assert.equal(result.code, 0); assert.deepEqual(result.data.records.map(row => row.id), ['ok', 'fail']);
  assert.deepEqual(result.data.records.map(row => row.status), ['command_accepted', 'request_failed']);
  assert.ok(result.data.records.every(row => row.physicalStateVerified === false));
  assert.equal(f.calls.writes.length, 0);
});
test('records reject unauthenticated reads and clamp externally supplied query limits', async () => {
  const f = backend(); f.state.openid = '';
  assert.equal((await f.records({ limit: 5000 })).code, 403); assert.equal(f.calls.reads.length, 0);
  f.state.openid = 'synthetic-user'; await f.records({ limit: 5000 });
  assert.equal(f.calls.reads.at(-1).limit, 100);
  await f.records({ limit: -1 }); assert.equal(f.calls.reads.at(-1).limit, 10);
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
    '../../utils/access-cards': load('miniprogram/utils/access-cards.js', {}) }, {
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
  assert.doesNotMatch(template, /待配置|远程开门/); assert.match(template, /开门记录/);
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
