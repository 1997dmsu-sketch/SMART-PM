'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const guard = globalThis.__DSH_D_NETWORK_GUARD__ || require('./support/d-network-guard.cjs');
assert.ok(guard, 'Load the existing network guard');
const baseline = guard.assertLoadTimeClean();
test.after(() => guard.assertNoViolations(baseline, 'undeveloped UI remains local'));

function fixture(name, { authenticated = false, favorites = [], storageError = false, demo = false, testPropertyPreset = false } = {}) {
  const state = { authenticated };
  const calls = { login: 0, api: 0, property: 0, modals: [], toasts: [], navigation: [] };
  const api = {
    isDemo: () => demo,
    propertyDetailsEnabled: () => state.propertyDetailsEnabled === true,
    meterReadingsEnabled: () => false,
    async getProperty() { calls.property++; calls.api++; throw Error('Unsupported property API must stay unused'); },
    async listMeters() { calls.api++; throw Error('Unsupported meter API must stay unused'); },
    async listLocks() { calls.api++; throw Error('Account-wide lock list must stay unused'); },
    async getAccessOverview() { calls.api++; return { locks: [{ id: 'synthetic-lock', deviceId: 'synthetic-lock', name: 'synthetic lock', status: 'online' }] }; },
  };
  const wx = {
    showModal(value) { calls.modals.push(value); },
    showToast(value) { calls.toasts.push(value); },
    switchTab(value) { calls.navigation.push(value.url); },
    navigateTo(value) { calls.navigation.push(value.url); },
    getStorageSync() { if (storageError) throw Error('Synthetic storage failure'); return favorites; },
  };
  const imports = {
    '../../services/api': api,
    '../../utils/layout': { getNavigationLayout: () => ({}) },
    '../../utils/require-login': {
      async requireLogin() { calls.login++; return state.authenticated; },
      async hasLogin() { return state.authenticated; },
      canActNow() { return state.authenticated; },
    },
    '../../utils/access-cards': require('../miniprogram/utils/access-cards'),
    '../../utils/community-map': { community: { name: 'Synthetic community' }, openCommunityMap() {} },
    '../../config/version': require('../miniprogram/config/version'),
    '../../config/runtime': { mode: demo ? 'demo' : 'live', checkinFaceTestEntry: false, testPropertyPreset },
  };
  let definition;
  const filename = path.join(root, 'miniprogram/pages', name, 'index.js');
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    require(id) { assert.ok(Object.hasOwn(imports, id), `Unexpected import ${id}`); return imports[id]; },
    Page(value) { definition = value; }, wx,
    getApp: () => ({ globalData: { statusBarHeight: 20 } }),
  }, { filename });
  const page = { ...definition, data: structuredClone(definition.data), setData(values) { Object.assign(this.data, values); } };
  return { page, calls, api, state };
}
const event = fields => ({ currentTarget: { dataset: fields } });
const DEFAULT_PROPERTY_FACTS = { layout: '单间', layoutDefault: true, area: '50㎡', areaDefault: true };
function propertyFixture(property) {
  const f = fixture('property', { authenticated: true });
  f.state.propertyDetailsEnabled = true;
  f.api.getProperty = async () => { f.calls.property++; return property; };
  return f;
}

test('undeveloped services show a clear notice before login or API work', async () => {
  const life = fixture('life');
  for (const id of ['mall', 'clean', 'neighbor', 'parcel', 'repair']) await life.page.chooseService(event({ id }));
  assert.equal(life.calls.modals.length, 5);
  await life.page.chooseService(event({ id: 'community' }));
  assert.deepEqual(life.calls.navigation, ['/pages/home/index']);
  const profile = fixture('profile');
  await profile.page.editProfile();
  await profile.page.openService(event({ name: '我的工单' }));
  await profile.page.openMenu(event({ id: 'coupon' }));
  const messages = fixture('messages');
  await messages.page.openCategory(event({ title: '通知' }));
  await messages.page.selectCommunity();
  const property = fixture('property');
  await property.page.openAction(event({ id: 'fees', label: '费用明细' }));
  await property.page.explainUnavailable(event({ title: '添加设备' }));
  for (const value of [life, profile, messages, property]) {
    assert.equal(value.calls.login, 0);
    assert.equal(value.calls.api, 0);
    assert.equal(value.calls.modals.every(modal => modal.content.includes('未开发')), true);
  }
});

test('live property placeholders skip unsupported reads while authorized lock reads still work', async () => {
  const f = fixture('property', { authenticated: true });
  await f.page.loadAll();
  assert.equal(f.page.data.propertyPending, true);
  assert.equal(f.page.data.property, null);
  assert.deepEqual({ ...f.page.data.propertyFacts }, DEFAULT_PROPERTY_FACTS);
  assert.equal(f.calls.property, 0);
  assert.equal(f.calls.api, 1);
  assert.equal(f.calls.login, 1);
  assert.equal(f.page.data.locks[0].deviceId, 'synthetic-lock');
  assert.equal(f.page.data.loading, false);
  assert.equal(f.page.data.error, '');
});

test('property template shares one compact default-reference summary across both detail tabs', () => {
  const markup = fs.readFileSync(path.join(root, 'miniprogram/pages/property/index.wxml'), 'utf8');
  assert.doesNotMatch(markup, /房产详情未开发|房间信息未开发/);
  assert.equal((markup.match(/class="property-facts"/g) || []).length, 1);
  const factsAt = markup.indexOf('class="property-facts"');
  assert.ok(factsAt > 0 && factsAt < markup.indexOf("<block wx:if=\"{{section === 'basic'}}\">"));
  assert.match(markup, /propertyFacts\.layout/);
  assert.match(markup, /propertyFacts\.area/);
  assert.match(markup, /wx:if="\{\{propertyFacts\.layoutDefault\}\}"[^>]*>默认参考<\/text>/);
  assert.match(markup, /wx:if="\{\{propertyFacts\.areaDefault\}\}"[^>]*>默认参考<\/text>/);
  assert.match(markup, /bindtap="loadProperty"/);
  assert.match(markup, /wx:for="\{\{property\.rooms\}\}" wx:key="id" class="room-card"/);
  assert.match(markup, /class="state-card">暂无房间信息<\/view>/);
});

test('property without details shows local reference defaults once and keeps the authorized lock overview', async () => {
  const f = fixture('property', { authenticated: true });
  await f.page.loadAll();
  assert.equal(f.page.data.propertyPending, true);
  assert.deepEqual({ ...f.page.data.propertyFacts }, DEFAULT_PROPERTY_FACTS);
  assert.equal(f.calls.property, 0);
  assert.equal(f.calls.api, 1);
  assert.equal(f.page.data.locks[0].deviceId, 'synthetic-lock');
  assert.equal(f.page.data.loading, false);
  assert.equal(f.page.data.error, '');
  f.page.changeSection(event({ section: 'rooms' }));
  assert.equal(f.page.data.section, 'rooms');
  assert.deepEqual({ ...f.page.data.propertyFacts }, DEFAULT_PROPERTY_FACTS);
});

test('disabled property details never prompt login or request unsupported property data', async () => {
  const f = fixture('property');
  await f.page.loadProperty();
  assert.equal(f.page.data.propertyPending, true);
  assert.deepEqual({ ...f.page.data.propertyFacts }, DEFAULT_PROPERTY_FACTS);
  assert.equal(f.calls.login, 0);
  assert.equal(f.calls.property, 0);
  assert.equal(f.calls.api, 0);
});

test('property details prefer trusted layout and a positive area field by field', async () => {
  const cases = [
    [{ layout: '两室一厅', area: 88.5 }, { layout: '两室一厅', layoutDefault: false, area: '88.5㎡', areaDefault: false }],
    [{ houseType: '一室一厅', area: ' 36 ' }, { layout: '一室一厅', layoutDefault: false, area: '36㎡', areaDefault: false }],
    [{ layout: { name: '三室两厅' }, area: 120 }, { layout: '三室两厅', layoutDefault: false, area: '120㎡', areaDefault: false }],
    [{ layout: ' 复式 ' }, { layout: '复式', layoutDefault: false, area: '50㎡', areaDefault: true }],
    [{ area: 66 }, { layout: '单间', layoutDefault: true, area: '66㎡', areaDefault: false }],
    [{ rooms: [{ id: 'room-1', name: '主卧' }] }, DEFAULT_PROPERTY_FACTS],
    [{ layout: '   ', area: 0 }, DEFAULT_PROPERTY_FACTS],
    [{ houseType: 'Loft', area: '-8' }, { layout: 'Loft', layoutDefault: false, area: '50㎡', areaDefault: true }],
    [{ layout: 42, area: 'not-a-number' }, DEFAULT_PROPERTY_FACTS],
    [{ layout: '   ', area: true }, DEFAULT_PROPERTY_FACTS],
  ];
  for (const [property, expected] of cases) {
    const f = propertyFixture({ id: 'property-1', ...property });
    await f.page.loadProperty();
    assert.equal(f.page.data.propertyError, '', JSON.stringify(property));
    assert.equal(f.calls.property, 1, JSON.stringify(property));
    assert.deepEqual({ ...f.page.data.propertyFacts }, expected, JSON.stringify(property));
    if (property.rooms) assert.equal(f.page.data.property.rooms[0].name, '主卧');
  }
});

test('property reference facts clear on logout or account switch and details retry after failure', async () => {
  const f = propertyFixture({ id: 'property-1', layout: '两室一厅', area: 88 });
  await f.page.onShow();
  assert.equal(f.page.data.propertyFacts.layout, '两室一厅');
  assert.equal(f.page.data.propertyFacts.layoutDefault, false);

  f.state.authenticated = false;
  await f.page.onShow();
  assert.equal(f.page.data.property, null);
  assert.deepEqual({ ...f.page.data.propertyFacts }, DEFAULT_PROPERTY_FACTS);

  f.state.authenticated = true;
  f.api.getProperty = async () => { f.calls.property++; return { id: 'property-2', houseType: '一室一厅' }; };
  await f.page.onShow();
  assert.equal(f.page.data.property.id, 'property-2');
  assert.equal(f.page.data.propertyFacts.layout, '一室一厅');
  assert.equal(f.page.data.propertyFacts.area, '50㎡');
  assert.equal(f.page.data.propertyFacts.areaDefault, true);

  f.api.getProperty = async () => { throw Error('房源信息加载失败，请稍后重试'); };
  await f.page.loadProperty();
  assert.equal(f.page.data.propertyError, '房源信息加载失败，请稍后重试');
  assert.equal(f.page.data.property, null);
  assert.deepEqual({ ...f.page.data.propertyFacts }, DEFAULT_PROPERTY_FACTS);
  f.api.getProperty = async () => { f.calls.property++; return { id: 'property-3', layout: '开间', area: 27 }; };
  await f.page.loadProperty();
  assert.equal(f.page.data.propertyError, '');
  assert.equal(f.page.data.propertyFacts.layout, '开间');
  assert.equal(f.page.data.propertyFacts.area, '27㎡');
});

test('profile and About distinguish live, demo and test property data', async () => {
  for (const [options, channel, notice] of [
    [{}, '房源服务版', '连接社区生活与物业服务。'],
    [{ demo: true }, '设计演示', '演示内容不代表真实房源、账户或设备状态。'],
    [{ testPropertyPreset: 'qishanyuan-test-v1' }, '测试房源', '测试房源仅供浏览，不可预约或付款。'],
  ]) {
    const { page, calls } = fixture('profile', options);
    page.onLoad();
    await page.openMenu(event({ id: 'about' }));
    assert.equal(page.data.release.channel, channel);
    assert.equal(calls.modals[0].content, `版本 v${require('../package.json').version} · ${channel}\n${notice}`);
  }
});

test('property lock list hides technical errors and clears the notice after retry', async () => {
  const { page, api } = fixture('property', { authenticated: true });
  const getAccessOverview = api.getAccessOverview;
  api.getAccessOverview = async () => { throw Error('[getDevices] HTTP 403，错误码 -501000'); };
  await page.loadLocks();
  assert.equal(page.data.error, '门锁暂时无法加载，请重试');
  assert.equal(page.data.locks.length, 0);
  assert.equal(page.data.loading, false);
  api.getAccessOverview = getAccessOverview;
  await page.loadLocks();
  assert.equal(page.data.error, '');
  assert.equal(page.data.locks[0].deviceId, 'synthetic-lock');
});

test('favorite cache tolerates null entries, old identifiers and a failed storage read', async () => {
  const f = fixture('profile', { authenticated: true, favorites: [null, undefined, [], {}, 'old-id', 12, { id: 'valid-id', title: 'Saved' }] });
  await f.page.openMenu(event({ id: 'favorite' }));
  assert.equal(f.page.data.showFavorites, true);
  assert.deepEqual(Array.from(f.page.data.favorites, item => item.id), ['old-id', '12', 'valid-id']);
  const failed = fixture('profile', { authenticated: true, storageError: true });
  await failed.page.openMenu(event({ id: 'favorite' }));
  assert.equal(failed.page.data.showFavorites, false);
  assert.equal(failed.page.data.favorites.length, 0);
  assert.equal(failed.calls.toasts.length, 1);
});
