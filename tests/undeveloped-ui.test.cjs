'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the existing network guard');
const baseline = guard.assertLoadTimeClean();
test.after(() => guard.assertNoViolations(baseline, 'undeveloped UI remains local'));

function fixture(name, { authenticated = false, favorites = [], storageError = false, demo = false, testPropertyPreset = false } = {}) {
  const calls = { login: 0, api: 0, modals: [], toasts: [], navigation: [] };
  const api = {
    isDemo: () => demo,
    propertyDetailsEnabled: () => false,
    meterReadingsEnabled: () => false,
    async getProperty() { calls.api++; throw Error('Unsupported property API must stay unused'); },
    async listMeters() { calls.api++; throw Error('Unsupported meter API must stay unused'); },
    async listLocks() { calls.api++; return [{ id: 'synthetic-lock', status: 'online' }]; },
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
      async requireLogin() { calls.login++; return authenticated; },
      async hasLogin() { return authenticated; },
      canActNow() { return authenticated; },
    },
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
  return { page, calls, api };
}
const event = fields => ({ currentTarget: { dataset: fields } });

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
  assert.equal(f.page.data.devicePending, true);
  assert.equal(f.calls.api, 0);
  assert.equal(f.calls.login, 0);
  f.page.data.deviceType = 'locks';
  await f.page.loadDevices();
  assert.equal(f.calls.api, 1);
  assert.equal(f.page.data.devices[0].id, 'synthetic-lock');
  assert.equal(f.page.data.devicePending, false);
});

test('profile and About distinguish live, demo and test property data', async () => {
  for (const [options, channel, notice] of [
    [{}, '远程开门版', '连接社区生活与物业服务。'],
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
  const listLocks = api.listLocks;
  api.listLocks = async () => { throw Error('[getDevices] HTTP 403，错误码 -501000'); };
  await page.changeDeviceType(event({ type: 'locks' }));
  assert.equal(page.data.error, '门锁暂时无法加载，请重试');
  assert.equal(page.data.devices.length, 0);
  assert.equal(page.data.loading, false);
  api.listLocks = listLocks;
  await page.loadDevices();
  assert.equal(page.data.error, '');
  assert.equal(page.data.devices[0].id, 'synthetic-lock');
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
