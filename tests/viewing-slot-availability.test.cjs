'use strict';
// Offline regression coverage for BUG-20261221-01. Everything here is synthetic:
// in-memory / fake cloud database, resource-free page handlers and a stub lock
// provider. No cloud call, network request, real appointment or door action.
process.env.TZ = 'UTC'; // Prove the page labels Beijing time even on a UTC host.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createMemoryStore, createCloudStore } = require('../cloudfunctions/viewingAppointment/lib/store');
const { createViewingService } = require('../cloudfunctions/viewingAppointment/lib/service');
const { createMain } = require('../cloudfunctions/viewingAppointment/index');

const ROOT = path.resolve(__dirname, '..');
const HOUR = 60 * 60 * 1000;
const NOW = 1900000800000; // 2030-03-17T18:00:00Z = 2030-03-18 02:00 Asia/Shanghai
const BEIJING_OFFSET = 8 * HOUR;
const tap = id => ({ currentTarget: { dataset: { id } } });
const copy = value => value === undefined ? undefined : structuredClone(value);

function makeSlot(slotId, startAt, endAt, extra = {}) {
  return { _id: slotId, slotId, roomId: 'room-A', houseId: 'house-A', startAt, endAt,
    capacity: 1, booked: 0, remaining: 1, enabled: true, ...extra };
}
function makeService(store, now = NOW) {
  const calls = { addPin: 0, deletePin: 0 };
  const ttlock = {
    async addPin() { calls.addPin += 1; return { outcome: 'ACCEPTED', keyboardPwdId: 'kp-synthetic' }; },
    async deletePin() { calls.deletePin += 1; return { outcome: 'ACCEPTED' }; },
  };
  return { service: createViewingService({ store, ttlock, now: () => now, randomPin: () => '123456' }), calls };
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function waitFor(predicate, message = 'condition not met') {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail(message);
}

// ---------------------------------------------------------------------------
// Fake cloud database: only the query surface viewingAppointment uses.
// ---------------------------------------------------------------------------
function fakeCloudDb(seed, options = {}) {
  const collections = new Map(Object.entries(seed).map(([name, rows]) =>
    [name, rows.map(row => structuredClone(row))]));
  const queries = [];
  const command = { gt: value => ({ __gt: value }) };
  const compare = (a, b) => {
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    const left = String(a === undefined ? '' : a);
    const right = String(b === undefined ? '' : b);
    return left < right ? -1 : (left > right ? 1 : 0);
  };
  const matches = (row, filter) => Object.entries(filter || {}).every(([field, expected]) => {
    if (expected && typeof expected === 'object' && Object.hasOwn(expected, '__gt')) return row[field] > expected.__gt;
    return row[field] === expected;
  });
  function collection(name) {
    const state = { filter: null, orders: [], skip: 0, limit: 20, log: [] };
    const query = {
      where(filter) { state.filter = filter; state.log.push('where'); return query; },
      orderBy(field, direction) { state.orders.push([field, direction]); state.log.push(`orderBy:${field}:${direction}`); return query; },
      skip(count) { state.skip = count; state.log.push('skip'); return query; },
      limit(count) { state.limit = count; state.log.push('limit'); return query; },
      async get() {
        state.log.push('get');
        queries.push({ collection: name, filter: JSON.parse(JSON.stringify(state.filter || {})),
          orders: state.orders.map(order => order.slice()), skip: state.skip, limit: state.limit,
          log: state.log.slice() });
        if (options.failCollection === name) throw new Error('SYNTHETIC_DB_FAILURE');
        if (options.invalidCollection === name) return { data: null };
        let rows = (collections.get(name) || []).filter(row => matches(row, state.filter));
        rows.sort((a, b) => {
          for (const [field, direction] of state.orders) {
            const difference = compare(a[field], b[field]);
            if (difference) return direction === 'desc' ? -difference : difference;
          }
          return 0;
        });
        return { data: rows.slice(state.skip, state.skip + state.limit).map(row => structuredClone(row)) };
      },
      doc(documentId) {
        return {
          async get() {
            if (options.failCollection === name) throw new Error('SYNTHETIC_DB_FAILURE');
            const row = (collections.get(name) || []).find(item => item._id === documentId);
            return { data: row ? structuredClone(row) : null };
          },
          async set() { throw new Error('UNEXPECTED_WRITE'); },
        };
      },
    };
    return query;
  }
  return { command, collection, runTransaction: async work => work({ collection }), queries, collections };
}

// ---------------------------------------------------------------------------
// Real page source + real login helper, with a synthetic API / wx.
// ---------------------------------------------------------------------------
const PAGE = path.join(ROOT, 'miniprogram/pages/appointment/index.js');
const HELPER = path.join(ROOT, 'miniprogram/utils/require-login.js');
const WXML = path.join(ROOT, 'miniprogram/pages/appointment/index.wxml');
const AUTH_PROFILE = { _id: 'viewer-synthetic', authenticated: true };
const PAGE_NOW = NOW;
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...args) { if (args.length) super(...args); else super(PAGE_NOW); }
  static now() { return PAGE_NOW; }
}

function pageFixture(options = {}) {
  const calls = { slots: [], book: [], cancel: [], reissue: [], my: 0, profile: 0, modals: [], modalWork: null };
  let profile = copy(options.profile === undefined ? AUTH_PROFILE : options.profile);
  let slotsHandler = options.listSlots || (async () => ({ slots: [] }));
  let mineHandler = options.myAppointments || (async () => ({ appointments: [] }));
  let bookHandler = options.bookViewing || (async slotId => ({
    appointment: { appointmentId: 'appt-1', slotId, status: 'BOOKED',
      startAt: PAGE_NOW + HOUR, endAt: PAGE_NOW + 2 * HOUR,
      pin: { status: 'ISSUED', validFrom: PAGE_NOW + HOUR, validTo: PAGE_NOW + 2 * HOUR } },
    pin: '123456', pinStatus: 'ISSUED',
  }));
  let cancelHandler = options.cancelViewing || (async appointmentId => ({
    appointmentId, status: 'CANCELLED', pinRevoked: true,
  }));
  let reissueHandler = options.reissueViewingPin || (async () => ({
    pin: '654321', appointment: { appointmentId: 'appt-1', pin: {} }, pinStatus: 'ISSUED',
  }));
  let loginConfirm = options.loginConfirm === true;
  const api = {
    isDemo: () => false,
    isAuthenticated: () => Boolean(profile && profile.authenticated === true
      && typeof profile._id === 'string' && profile._id.length > 0),
    getLoginEpoch: () => api.isAuthenticated() ? 1 : null,
    getProfile: async () => { calls.profile += 1; return profile ? copy(profile) : null; },
    listViewingSlots: async houseId => { calls.slots.push(houseId); return slotsHandler(houseId); },
    myViewingAppointments: async () => { calls.my += 1; return mineHandler(); },
    bookViewing: async slotId => { calls.book.push(slotId); return bookHandler(slotId); },
    cancelViewing: async appointmentId => { calls.cancel.push(appointmentId); return cancelHandler(appointmentId); },
    reissueViewingPin: async appointmentId => { calls.reissue.push(appointmentId); return reissueHandler(appointmentId); },
  };
  const wx = {
    showModal(opts) {
      calls.modals.push(opts.title);
      if (opts.title === '请先登录') {
        if (loginConfirm) profile = copy(AUTH_PROFILE);
        if (opts.success) opts.success({ confirm: loginConfirm, cancel: !loginConfirm });
        if (opts.complete) opts.complete();
        return;
      }
      const work = opts.success ? opts.success({ confirm: true, cancel: false }) : undefined;
      if (work && typeof work.then === 'function') calls.modalWork = work;
    },
    showToast() {},
    navigateBack() {},
    switchTab() {},
  };
  const helper = { exports: {} };
  vm.runInNewContext(fs.readFileSync(HELPER, 'utf8'),
    { module: helper, exports: helper.exports, wx, Date: FixedDate }, { filename: HELPER });
  assert.equal(typeof helper.exports.requireLogin, 'function');
  let definition;
  vm.runInNewContext(fs.readFileSync(PAGE, 'utf8'), {
    require(id) {
      if (id === '../../services/api') return api;
      if (id === '../../utils/require-login') return helper.exports;
      if (id === '../../utils/layout') return { getNavigationLayout: () => ({ statusBarHeight: 20, navHeight: 44 }) };
      throw new Error('Unexpected page dependency: ' + id);
    },
    Page(value) { definition = value; }, wx, Date: FixedDate,
  }, { filename: PAGE });
  const page = { ...definition, data: copy(definition.data), setData(values) {
    for (const [key, value] of Object.entries(values)) {
      const fields = key.split('.');
      let target = this.data;
      for (const field of fields.slice(0, -1)) target = target[field];
      target[fields.at(-1)] = value;
    }
  } };
  return { page, api, calls, wx,
    setSlots(handler) { slotsHandler = handler; },
    setMine(handler) { mineHandler = handler; },
    setBook(handler) { bookHandler = handler; },
    setCancel(handler) { cancelHandler = handler; },
    setLoginConfirm(value) { loginConfirm = value; },
    setProfile(value) { profile = value ? copy(value) : null; } };
}

function slotPayload(slotId, startAt, endAt, extra = {}) {
  return { slotId, roomId: 'room-A', houseId: 'house-A', startAt, endAt,
    capacity: 1, booked: 0, remaining: 1, ...extra };
}
function beijingMs(year, month, day, hour) { return Date.UTC(year, month - 1, day, hour) - BEIJING_OFFSET; }
function week63Slots() {
  const slots = [];
  let index = 0;
  for (let day = 0; day < 7; day += 1) {
    for (let hour = 9; hour < 18; hour += 1) {
      const startAt = beijingMs(2030, 3, 18 + day, hour);
      slots.push(slotPayload(`slot-${String(index).padStart(2, '0')}`, startAt, startAt + HOUR));
      index += 1;
    }
  }
  return slots;
}

// ---------------------------------------------------------------------------
// Service / store
// ---------------------------------------------------------------------------

test('listSlots 先筛选后限量：历史上过期/关闭的数据不遮挡未来时段（内存适配）', async () => {
  const rows = [];
  for (let i = 0; i < 120; i += 1) {
    rows.push(makeSlot(`old-${i}`, NOW - HOUR * (i + 2), NOW - HOUR * (i + 1), { enabled: true }));
  }
  for (let i = 0; i < 110; i += 1) {
    rows.push(makeSlot(`off-${i}`, NOW - HOUR * (i + 2), NOW + HOUR * 5, { enabled: false }));
  }
  rows.push(makeSlot('future-late', NOW + HOUR * 10, NOW + HOUR * 11));
  rows.push(makeSlot('future-early', NOW + HOUR * 2, NOW + HOUR * 3));
  rows.push(makeSlot('future-mid', NOW + HOUR * 5, NOW + HOUR * 6));
  const { service } = makeService(createMemoryStore({ viewing_slots: rows }));
  const result = await service.handle({ action: 'listSlots', houseId: 'house-A' }, {});
  assert.deepEqual(result.slots.map(item => item.slotId), ['future-early', 'future-mid', 'future-late']);
  assert.ok(result.slots.every(item => item.remaining === 1));
  assert.ok(result.slots.every(item => !Object.hasOwn(item, 'enabled')));
});

test('listSlots 跨房隔离，业务 houseId 与 houses 文档 _id 都指向同一份真实数据', async () => {
  const store = createMemoryStore({
    houses: [
      { _id: 'house-doc-A', houseId: 'house-A' },
      { _id: 'legacy-doc', houseId: 'house-new' },
    ],
    viewing_slots: [
      makeSlot('a-slot', NOW + HOUR, NOW + 2 * HOUR, { houseId: 'house-A' }),
      makeSlot('b-slot', NOW + HOUR, NOW + 2 * HOUR, { houseId: 'house-B' }),
      makeSlot('legacy-slot', NOW + 2 * HOUR, NOW + 3 * HOUR, { houseId: 'legacy-doc', roomId: 'room-legacy' }),
    ],
  });
  const { service } = makeService(store);
  const byBusiness = await service.handle({ action: 'listSlots', houseId: 'house-A' }, {});
  const byDocument = await service.handle({ action: 'listSlots', houseId: 'house-doc-A' }, {});
  assert.deepEqual(byBusiness.slots.map(item => item.slotId), ['a-slot']);
  assert.deepEqual(byDocument.slots.map(item => item.slotId), ['a-slot']);
  assert.equal(byDocument.slots[0].houseId, 'house-A');
  const other = await service.handle({ action: 'listSlots', houseId: 'house-B' }, {});
  assert.deepEqual(other.slots.map(item => item.slotId), ['b-slot']);
  const legacy = await service.handle({ action: 'listSlots', houseId: 'legacy-doc' }, {});
  assert.deepEqual(legacy.slots.map(item => item.slotId), ['legacy-slot']);
  const missing = await service.handle({ action: 'listSlots', houseId: 'house-doc-missing' }, {});
  assert.deepEqual(missing.slots, []);
  await assert.rejects(service.handle({ action: 'listSlots', houseId: '' }, {}), /INVALID_INPUT/);
});

test('listSlots 保留进行中/已满时段，排除刚好结束，remaining 不为负', async () => {
  const store = createMemoryStore({ viewing_slots: [
    makeSlot('ended-exact', NOW - HOUR, NOW, { capacity: 2, booked: 0, remaining: 2 }),
    makeSlot('ended-before', NOW - 2 * HOUR, NOW - HOUR),
    makeSlot('current-full', NOW - HOUR, NOW + HOUR, { capacity: 1, booked: 1, remaining: 0 }),
    makeSlot('current-open', NOW - HOUR, NOW + HOUR, { capacity: 2, booked: 1, remaining: 1 }),
    makeSlot('future-full', NOW + HOUR, NOW + 2 * HOUR, { capacity: 1, booked: 1, remaining: 0 }),
    makeSlot('future-overbooked', NOW + 2 * HOUR, NOW + 3 * HOUR, { capacity: 1, booked: 3, remaining: 0 }),
    makeSlot('future-disabled', NOW + HOUR, NOW + 2 * HOUR, { enabled: false }),
  ] });
  const { service } = makeService(store);
  const { slots } = await service.handle({ action: 'listSlots', houseId: 'house-A' }, {});
  assert.deepEqual(slots.map(item => item.slotId),
    ['current-full', 'current-open', 'future-full', 'future-overbooked']);
  const byId = new Map(slots.map(item => [item.slotId, item]));
  assert.equal(byId.get('current-open').remaining, 1);
  assert.equal(byId.get('current-full').remaining, 0);
  assert.equal(byId.get('future-full').remaining, 0);
  assert.equal(byId.get('future-overbooked').remaining, 0);
  assert.equal(byId.has('ended-exact'), false);
  assert.equal(byId.has('ended-before'), false);
  assert.equal(byId.has('future-disabled'), false);
});

test('listSlots 云 DB：where/orderBy 先于 limit，单页<=100，按 startAt+_id 稳定分页取最早200', async () => {
  const rows = [];
  for (let i = 250 - 1; i >= 0; i -= 1) {
    rows.push(makeSlot(`future-${String(i).padStart(3, '0')}`, NOW + HOUR * (i + 1), NOW + HOUR * (i + 2)));
  }
  for (let i = 0; i < 130; i += 1) {
    rows.push(makeSlot(`expired-${i}`, NOW - HOUR * (i + 2), NOW - HOUR * (i + 1)));
  }
  for (let i = 0; i < 130; i += 1) {
    rows.push(makeSlot(`disabled-${i}`, NOW + HOUR * (i + 1), NOW + HOUR * (i + 2), { enabled: false }));
  }
  for (let i = 0; i < 40; i += 1) {
    rows.push(makeSlot(`other-${i}`, NOW + HOUR * i, NOW + HOUR * (i + 1), { houseId: 'house-B' }));
  }
  const db = fakeCloudDb({ viewing_slots: rows, houses: [{ _id: 'house-doc-A', houseId: 'house-A' }] });
  const { service } = makeService(createCloudStore(db));
  const { slots } = await service.handle({ action: 'listSlots', houseId: 'house-A' }, {});
  assert.equal(slots.length, 200);
  assert.equal(slots[0].slotId, 'future-000');
  assert.equal(slots[199].slotId, 'future-199');
  for (let i = 1; i < slots.length; i += 1) assert.ok(slots[i].startAt >= slots[i - 1].startAt);
  assert.ok(slots.every(item => item.houseId === 'house-A' && item.endAt > NOW && item.remaining >= 0));
  assert.ok(!slots.some(item => /^(expired|disabled|other)-/.test(item.slotId)));

  const listQueries = db.queries.filter(query => query.collection === 'viewing_slots'
    && query.filter && Object.hasOwn(query.filter, 'enabled'));
  assert.equal(listQueries.length, 2, '200 rows need two 100-row cloud reads');
  for (const query of listQueries) {
    assert.equal(query.filter.houseId, 'house-A');
    assert.equal(query.filter.enabled, true);
    assert.equal(query.filter.endAt.__gt, NOW);
    assert.deepEqual(query.orders, [['startAt', 'asc'], ['_id', 'asc']]);
    assert.ok(query.limit >= 1 && query.limit <= 100, `per-read limit was ${query.limit}`);
    assert.ok(query.log.indexOf('where') < query.log.indexOf('limit'));
    assert.ok(query.log.indexOf('orderBy:startAt:asc') < query.log.indexOf('limit'));
    assert.ok(query.log.indexOf('orderBy:_id:asc') < query.log.indexOf('limit'));
  }
  assert.ok(listQueries.some(query => query.skip > 0));

  const byDocument = await service.handle({ action: 'listSlots', houseId: 'house-doc-A' }, {});
  assert.equal(byDocument.slots.length, 200);
  assert.equal(byDocument.slots[0].slotId, 'future-000');
});

test('listSlots 查询异常/畸形结果传播，不回落为空；真实空档才返回空数组', async () => {
  const failing = createCloudStore(fakeCloudDb({ viewing_slots: [] }, { failCollection: 'viewing_slots' }));
  await assert.rejects(makeService(failing).service.handle({ action: 'listSlots', houseId: 'house-A' }, {}),
    /SYNTHETIC_DB_FAILURE/);

  const invalid = createCloudStore(fakeCloudDb({ viewing_slots: [] }, { invalidCollection: 'viewing_slots' }));
  await assert.rejects(makeService(invalid).service.handle({ action: 'listSlots', houseId: 'house-A' }, {}),
    /DATABASE_RESULT_INVALID/);

  const emptyStore = createMemoryStore({});
  const empty = await makeService(emptyStore).service.handle({ action: 'listSlots', houseId: 'house-A' }, {});
  assert.deepEqual(empty.slots, []);
  assert.ok(Array.isArray(empty.slots));

  const db = fakeCloudDb({ viewing_slots: [] }, { failCollection: 'viewing_slots' });
  const main = createMain({ cloud: { database: () => db, getWXContext: () => ({}) },
    store: createCloudStore(db), ttlockAdapter: { addPin: async () => ({}), deletePin: async () => ({}) },
    now: () => NOW });
  const response = await main({ action: 'listSlots', houseId: 'house-A' });
  assert.notEqual(response.code, 0);
  assert.equal(response.data, null);
  assert.match(JSON.stringify(response), /SYNTHETIC_DB_FAILURE/);
});

// ---------------------------------------------------------------------------
// miniprogram/services/api.js listViewingSlots (real function, fake wx.cloud)
// ---------------------------------------------------------------------------
function loadRealApi(callFunction) {
  const file = path.join(ROOT, 'miniprogram/services/api.js');
  const sandbox = {
    module: { exports: {} }, exports: {},
    require(id) {
      if (id === '../config/runtime') return { mode: 'live', cloudEnv: 'synthetic-env' };
      if (id === './demo') return { conversations: [] };
      throw new Error('Unexpected api dependency: ' + id);
    },
    wx: { cloud: { callFunction } },
  };
  sandbox.exports = sandbox.module.exports;
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  return sandbox.module.exports;
}

test('listViewingSlots 仅接受有效协议：缺失/畸形数据与错误响应全部抛错', async () => {
  const validSlot = { slotId: 'slot-1', roomId: 'room-1', houseId: 'house-1',
    startAt: NOW + HOUR, endAt: NOW + 2 * HOUR, capacity: 1, booked: 0, remaining: 1 };
  const seen = [];
  const api = loadRealApi(async options => {
    seen.push(JSON.parse(JSON.stringify(options)));
    return { result: { code: 0, data: { slots: [validSlot] } } };
  });
  const answer = JSON.parse(JSON.stringify(await api.listViewingSlots('house-1')));
  assert.deepEqual(answer, { slots: [validSlot] });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].name, 'viewingAppointment');
  assert.deepEqual(seen[0].data, { action: 'listSlots', houseId: 'house-1' });

  const noCall = loadRealApi(async () => { throw new Error('must not call cloud'); });
  await assert.rejects(noCall.listViewingSlots(''), /缺少房源标识/);
  await assert.rejects(noCall.listViewingSlots(null), /缺少房源标识/);

  const badAnswers = [
    null,
    { result: null },
    { result: { code: 0 } },
    { result: { code: 0, data: null } },
    { result: { code: 0, data: {} } },
    { result: { code: 0, data: [] } },
    { result: { code: 0, data: { slots: 'x' } } },
    { result: { code: 0, data: { slots: [null] } } },
    { result: { code: 0, data: { slots: [{ ...validSlot, remaining: undefined }] } } },
    { result: { code: 0, data: { slots: [{ ...validSlot, endAt: validSlot.startAt }] } } },
    { result: { code: 0, data: { slots: [{ ...validSlot, slotId: '' }] } } },
    { result: { code: 'VIEWING_SLOTS_FAILED', data: null, msg: 'VIEWING_SLOTS_FAILED' } },
    { result: { code: 'VIEWING_SLOTS_FAILED', data: { slots: [] }, msg: 'VIEWING_SLOTS_FAILED' } },
  ];
  for (const answer of badAnswers) {
    const broken = loadRealApi(async () => answer);
    await assert.rejects(broken.listViewingSlots('house-1'), undefined,
      'must reject instead of showing empty: ' + JSON.stringify(answer));
  }
  const offline = loadRealApi(async () => { throw new Error('network down'); });
  await assert.rejects(offline.listViewingSlots('house-1'));
});

// ---------------------------------------------------------------------------
// miniprogram/pages/appointment/index.js (real page handlers, synthetic API)
// ---------------------------------------------------------------------------

test('预约页按北京时间分日显示 7天×9档=63档，读取中与结果互斥', async () => {
  const f = pageFixture();
  const pending = deferred();
  f.setSlots(() => pending.promise);
  const loaded = f.page.onLoad({ houseId: 'house-A' });
  assert.equal(f.page.data.loading, true);
  assert.equal(f.page.data.loaded, false);
  assert.equal(f.page.data.groups.length, 0);
  assert.equal(f.calls.slots.length, 1);
  pending.resolve({ slots: week63Slots() });
  await loaded;
  assert.equal(f.page.data.loading, false);
  assert.equal(f.page.data.loaded, true);
  assert.equal(f.page.data.loadError, '');
  assert.equal(f.page.data.groups.length, 7);
  assert.deepEqual(JSON.parse(JSON.stringify(f.page.data.groups.map(group => group.key))),
    ['2030-03-18', '2030-03-19', '2030-03-20', '2030-03-21', '2030-03-22', '2030-03-23', '2030-03-24']);
  assert.deepEqual(JSON.parse(JSON.stringify(f.page.data.groups.map(group => group.label))),
    ['3月18日 周一', '3月19日 周二', '3月20日 周三', '3月21日 周四', '3月22日 周五', '3月23日 周六', '3月24日 周日']);
  assert.deepEqual(JSON.parse(JSON.stringify(f.page.data.groups.map(group => group.slots.length))), [9, 9, 9, 9, 9, 9, 9]);
  assert.equal(f.page.data.groups.flatMap(group => group.slots).length, 63);
  assert.equal(f.page.data.groups[0].slots[0].timeText, '09:00–10:00');
  assert.equal(f.page.data.groups[0].slots[8].timeText, '17:00–18:00');
  assert.equal(f.page.data.groups[6].slots[8].timeText, '17:00–18:00');
  assert.ok(f.page.data.groups.flatMap(group => group.slots).every(slot => slot.statusText === '可预约' && slot.selectable));
});

test('无排期与加载失败互斥：错误不显示为空、无旧数据残留，中文重试可恢复', async () => {
  const empty = pageFixture();
  await empty.page.onLoad({ houseId: 'house-empty' });
  assert.equal(empty.page.data.groups.length, 0);
  assert.equal(empty.page.data.loadError, '');
  assert.equal(empty.page.data.loaded, true);
  assert.equal(empty.page.data.loading, false);

  const f = pageFixture();
  let fail = true;
  f.setSlots(async () => {
    if (fail) {
      const error = new Error('[viewingAppointment] 服务连接失败，错误码 -504002');
      error.code = 'SERVICE_DETAIL';
      throw error;
    }
    return { slots: [slotPayload('slot-ok', PAGE_NOW + 2 * HOUR, PAGE_NOW + 3 * HOUR)] };
  });
  await f.page.onLoad({ houseId: 'house-A' });
  assert.equal(f.page.data.loading, false);
  assert.equal(f.page.data.loaded, false);
  assert.equal(f.page.data.groups.length, 0);
  assert.match(f.page.data.loadError, /加载失败/);
  assert.ok(!f.page.data.loadError.includes('viewingAppointment'));
  assert.ok(!f.page.data.loadError.includes('-504002'));

  const wxml = fs.readFileSync(WXML, 'utf8');
  const loadingAt = wxml.indexOf('wx:if="{{loading}}"');
  const errorAt = wxml.indexOf('wx:elif="{{loadError}}"');
  const emptyAt = wxml.indexOf('wx:elif="{{!groups.length}}"');
  assert.ok(loadingAt >= 0 && errorAt > loadingAt && emptyAt > errorAt);
  assert.match(wxml, /bindtap="retry"/);
  assert.match(wxml, /bindtap="refresh"/);
  assert.equal(typeof f.page.retry, 'function');
  assert.equal(typeof f.page.refresh, 'function');

  fail = false;
  await f.page.retry();
  assert.equal(f.page.data.loadError, '');
  assert.equal(f.page.data.loaded, true);
  assert.equal(f.page.data.groups.length, 1);
  assert.equal(f.page.data.groups[0].slots[0].slotId, 'slot-ok');
  assert.equal(f.calls.slots.length, 2);
});

test('预约页把畸形时段响应当作加载失败，不显示成空态', async () => {
  const badAnswers = [null, undefined, {}, { slots: null }, { slots: 'x' }, { slots: [null] },
    { slots: [{ slotId: 's' }] }, { slots: [{ slotId: 's', startAt: 1, endAt: 2, remaining: 1 }] }];
  for (const answer of badAnswers) {
    const f = pageFixture();
    f.setSlots(async () => answer);
    await f.page.load();
    assert.equal(f.page.data.loading, false);
    assert.equal(f.page.data.loaded, false);
    assert.equal(f.page.data.groups.length, 0);
    assert.ok(f.page.data.loadError, 'malformed response is a failure: ' + JSON.stringify(answer));
    assert.notEqual(f.page.data.loadError, '');
  }
  const ok = pageFixture();
  ok.setSlots(async () => ({ slots: [] }));
  await ok.page.load();
  assert.equal(ok.page.data.loaded, true);
  assert.equal(ok.page.data.loadError, '');
});

test('首次 onLoad+onShow 不重复查询；返回 onShow 刷新，旧请求乱序不覆盖新查询', async () => {
  const f = pageFixture();
  const pending = [];
  f.setSlots(() => new Promise((resolve, reject) => pending.push({ resolve, reject })));
  const first = f.page.onLoad({ houseId: 'house-A' });
  assert.equal(f.calls.slots.length, 1);
  f.page.onShow();
  assert.equal(f.calls.slots.length, 1, 'first onShow after onLoad must not duplicate the query');
  pending[0].resolve({ slots: [slotPayload('slot-a', PAGE_NOW + HOUR, PAGE_NOW + 2 * HOUR)] });
  await first;
  assert.equal(f.page.data.groups[0].slots[0].slotId, 'slot-a');

  const shown = f.page.onShow();
  assert.equal(f.calls.slots.length, 2);
  const refreshed = f.page.refresh();
  assert.equal(f.calls.slots.length, 3);
  pending[2].resolve({ slots: [slotPayload('slot-c', PAGE_NOW + 3 * HOUR, PAGE_NOW + 4 * HOUR)] });
  await refreshed;
  assert.equal(f.page.data.groups[0].slots[0].slotId, 'slot-c');
  pending[1].reject(new Error('[viewingAppointment] stale request failed'));
  await shown;
  assert.equal(f.page.data.groups[0].slots[0].slotId, 'slot-c');
  assert.equal(f.page.data.loadError, '');
  assert.equal(f.page.data.loading, false);
  assert.equal(f.page.data.loaded, true);
});

test('满员（含当前时段）标为已约满并禁用；未加载/过期/无效/满额都不提交', async () => {
  const beforeLoad = pageFixture();
  await beforeLoad.page.book(tap('slot-open'));
  assert.deepEqual(beforeLoad.calls.book, []);

  const f = pageFixture();
  f.setSlots(async () => ({ slots: [
    slotPayload('full-current', PAGE_NOW - HOUR, PAGE_NOW + HOUR, { capacity: 1, booked: 1, remaining: 0 }),
    slotPayload('full-future', PAGE_NOW + 2 * HOUR, PAGE_NOW + 3 * HOUR, { capacity: 1, booked: 1, remaining: 0 }),
    slotPayload('open-current', PAGE_NOW - HOUR, PAGE_NOW + HOUR, { capacity: 2, booked: 1, remaining: 1 }),
    slotPayload('open-future', PAGE_NOW + 4 * HOUR, PAGE_NOW + 5 * HOUR, { capacity: 2, booked: 1, remaining: 1 }),
    slotPayload('expired', PAGE_NOW - 2 * HOUR, PAGE_NOW - HOUR),
  ] }));
  await f.page.onLoad({ houseId: 'house-A' });
  const byId = new Map(f.page.data.groups.flatMap(group => group.slots).map(slot => [slot.slotId, slot]));
  assert.equal(byId.get('full-current').inProgress, true);
  assert.equal(byId.get('full-current').statusText, '已约满');
  assert.equal(byId.get('full-current').selectable, false);
  assert.equal(byId.get('full-future').statusText, '已约满');
  assert.equal(byId.get('full-future').selectable, false);
  assert.equal(byId.get('open-current').statusText, '当前时段');
  assert.equal(byId.get('open-current').selectable, true);
  assert.equal(byId.get('open-future').statusText, '可预约');
  assert.equal(byId.get('open-future').selectable, true);
  assert.equal(byId.has('expired'), false);

  await f.page.book(tap('full-current'));
  await f.page.book(tap('full-future'));
  await f.page.book(tap('expired'));
  await f.page.book(tap('not-present'));
  assert.deepEqual(f.calls.book, []);
  await f.page.book(tap('open-future'));
  assert.deepEqual(f.calls.book, ['open-future']);
});

test('预约成功刷新余位与我的预约；取消后清掉明文并再次刷新', async () => {
  const f = pageFixture();
  let booked = false;
  let mine = [];
  const appointment = { appointmentId: 'appt-1', slotId: 'slot-1', roomId: 'room-A', houseId: 'house-A',
    startAt: PAGE_NOW + 2 * HOUR, endAt: PAGE_NOW + 3 * HOUR, status: 'BOOKED',
    lock: { deviceId: 'dev-1', lockName: 'A102房' },
    pin: { status: 'ISSUED', validFrom: PAGE_NOW + 2 * HOUR, validTo: PAGE_NOW + 3 * HOUR, masked: '******' },
    canReissue: true, canCancel: true };
  f.setSlots(async () => ({ slots: [slotPayload('slot-1', PAGE_NOW + 2 * HOUR, PAGE_NOW + 3 * HOUR,
    { capacity: 1, booked: booked ? 1 : 0, remaining: booked ? 0 : 1 })] }));
  f.setMine(async () => ({ appointments: mine }));
  f.setBook(async () => { booked = true; mine = [appointment]; return { appointment, pin: '123456', pinStatus: 'ISSUED' }; });
  f.setCancel(async appointmentId => {
    booked = false;
    mine = [{ ...appointment, appointmentId, status: 'CANCELLED', canCancel: false, canReissue: false,
      pin: { ...appointment.pin, status: 'REVOKED' } }];
    return { appointmentId, status: 'CANCELLED', pinRevoked: true };
  });

  await f.page.onLoad({ houseId: 'house-A' });
  assert.equal(f.calls.slots.length, 1);
  assert.equal(f.calls.my, 1);
  assert.equal(f.page.data.groups[0].slots[0].remaining, 1);
  assert.equal(f.page.data.myAppointments.length, 0);

  await f.page.book(tap('slot-1'));
  assert.deepEqual(f.calls.book, ['slot-1']);
  assert.equal(f.page.data.pin, '123456');
  assert.equal(f.page.data.pinVisible, true);
  assert.equal(f.calls.slots.length, 2);
  assert.equal(f.calls.my, 2);
  assert.equal(f.page.data.groups[0].slots[0].remaining, 0);
  assert.equal(f.page.data.groups[0].slots[0].statusText, '已约满');
  assert.equal(f.page.data.myAppointments.length, 1);
  assert.equal(f.page.data.myAppointments[0].statusText, '已预约');

  await f.page.cancel(tap('appt-1'));
  await f.calls.modalWork;
  assert.deepEqual(f.calls.cancel, ['appt-1']);
  assert.equal(f.calls.slots.length, 3);
  assert.equal(f.calls.my, 3);
  assert.equal(f.page.data.pin, '');
  assert.equal(f.page.data.pinVisible, false);
  assert.equal(f.page.data.appointment, null);
  assert.equal(JSON.stringify(f.page.data).includes('123456'), false);
  assert.equal(f.page.data.groups[0].slots[0].remaining, 1);
  assert.equal(f.page.data.myAppointments[0].statusText, '已取消');
  assert.match(f.page.data.notice, /取消/);
});

test('未登录不提交预约；连续点击只提交一次，错误不直出服务码', async () => {
  const guest = pageFixture({ profile: null });
  guest.setSlots(async () => ({ slots: [slotPayload('slot-1', PAGE_NOW + 2 * HOUR, PAGE_NOW + 3 * HOUR)] }));
  await guest.page.onLoad({ houseId: 'house-A' });
  await guest.page.book(tap('slot-1'));
  assert.deepEqual(guest.calls.book, []);
  assert.ok(guest.calls.modals.includes('请先登录'));

  const f = pageFixture();
  let release;
  f.setSlots(async () => ({ slots: [slotPayload('slot-1', PAGE_NOW + 2 * HOUR, PAGE_NOW + 3 * HOUR)] }));
  f.setBook(() => new Promise(resolve => { release = resolve; }));
  await f.page.onLoad({ houseId: 'house-A' });
  const first = f.page.book(tap('slot-1'));
  await f.page.book(tap('slot-1'));
  await waitFor(() => f.calls.book.length === 1 && typeof release === 'function', 'booking did not start');
  assert.deepEqual(f.calls.book, ['slot-1']);
  release({ appointment: { appointmentId: 'appt-1', pin: {} }, pin: '111111', pinStatus: 'ISSUED' });
  await first;
  assert.deepEqual(f.calls.book, ['slot-1']);

  const failed = pageFixture();
  failed.setSlots(async () => ({ slots: [slotPayload('slot-1', PAGE_NOW + 2 * HOUR, PAGE_NOW + 3 * HOUR)] }));
  failed.setBook(async () => {
    const error = new Error('SLOT_UNAVAILABLE raw detail');
    error.code = 'SLOT_UNAVAILABLE';
    throw error;
  });
  await failed.page.onLoad({ houseId: 'house-A' });
  await failed.page.book(tap('slot-1'));
  assert.match(failed.page.data.error, /不可预约/);
  assert.ok(!failed.page.data.error.includes('SLOT_UNAVAILABLE'));
  assert.ok(!failed.page.data.error.includes('raw detail'));
});
