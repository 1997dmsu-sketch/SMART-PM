'use strict';
const { test, before, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload tests/support/d-network-guard.cjs');
const root = path.resolve(__dirname, '..');
let networkWindow;
before(() => guard.assertLoadTimeClean());
beforeEach(() => { networkWindow = guard.snapshot(); });
afterEach(() => guard.assertNoViolations(networkWindow, 'public map and responsive pages'));
after(context => {
  const { blocked, forwarded } = guard.snapshot();
  context.diagnostic(`network guard: blocked=${blocked}, forwarded=${forwarded}`);
});

function read(relative) { return fs.readFileSync(path.join(root, relative), 'utf8'); }
function fixture(name = 'home', initialWidth = 390) {
  let width = initialWidth;
  let status = 24;
  const calls = { map: [], modal: [], clipboard: [], content: 0, houses: 0, navigation: [] };
  const wx = {
    getWindowInfo: () => ({ windowWidth: width, statusBarHeight: status }),
    getMenuButtonBoundingClientRect: () => ({ left: width - 95, right: width - 7, width: 88, top: status + 6, height: 32 }),
    openLocation(options) { calls.map.push(options); },
    showModal(options) { calls.modal.push(options); },
    setClipboardData(options) { calls.clipboard.push(options); },
    showToast() {},
    getStorageSync() { return []; },
    switchTab(options) { calls.navigation.push(options); },
    stopPullDownRefresh() {},
    getLocation() { throw Error('REAL_LOCATION_FORBIDDEN'); },
    authorize() { throw Error('LOCATION_AUTHORIZATION_FORBIDDEN'); },
    request() { throw Error('NETWORK_FORBIDDEN'); },
    cloud: { callFunction() { throw Error('CLOUD_FORBIDDEN'); } },
  };
  const communityModule = { exports: {} };
  vm.runInNewContext(read('miniprogram/config/community.js'), { module: communityModule });
  const modules = { '../config/community': communityModule.exports };
  function moduleAt(relative) {
    const module = { exports: {} };
    vm.runInNewContext(read(relative), { module, wx, require(id) { assert.ok(Object.hasOwn(modules, id), id); return modules[id]; } }, { filename: relative });
    return module.exports;
  }
  const map = moduleAt('miniprogram/utils/community-map.js');
  const layout = moduleAt('miniprogram/utils/layout.js');
  const api = {
    isDemo: () => false,
    getProfile: async () => null,
    isAuthenticated: () => false,
    async listContent() { calls.content++; return []; },
    async listHouses() { calls.houses++; return { houses: [], total: 0 }; },
  };
  Object.assign(modules, {
    '../../services/api': api,
    '../../utils/layout': layout,
    '../../utils/community-map': map,
    '../../utils/require-login': { hasLogin: async () => false, canActNow: () => false, requireLogin: async () => false },
  });
  let definition;
  vm.runInNewContext(read(`miniprogram/pages/${name}/index.js`), {
    wx, Page(value) { definition = value; },
    require(id) { assert.ok(Object.hasOwn(modules, id), id); return modules[id]; },
  }, { filename: `${name}/index.js` });
  const page = { ...definition, data: structuredClone(definition.data), setData(value) { Object.assign(this.data, value); } };
  return { page, calls, wx, map, layout, community: communityModule.exports, resize(value) { width = value; } };
}

test('public destination is frozen and explicitly describes park-level precision', () => {
  const f = fixture();
  assert.equal(Object.isFrozen(f.community), true);
  assert.equal(f.community.name, '栖山苑');
  assert.equal(f.community.latitude, 22.722624);
  assert.equal(f.community.longitude, 114.104776);
  assert.equal(f.community.address, '深圳市龙华区观澜街道赛美科技园A栋宿舍');
  assert.match(f.community.mapAddress, /园区定位，A栋入口请现场确认/);
});

for (const name of ['home', 'life']) {
  test(`${name}: community tap opens the same fixed destination without login or location collection`, () => {
    const f = fixture(name);
    f.page.showCommunity();
    assert.equal(f.calls.map.length, 1);
    const options = f.calls.map[0];
    assert.equal(options.latitude, f.community.latitude);
    assert.equal(options.longitude, f.community.longitude);
    assert.equal(options.name, f.community.mapName);
    assert.equal(options.address, f.community.mapAddress);
    assert.equal(options.scale, 18);
    assert.equal(f.calls.modal.length, 0);
    assert.equal(f.calls.content + f.calls.houses, 0);
  });
  test(`${name}: real WXML keeps a tap binding and uses native pixel capsule margins`, () => {
    const markup = read(`miniprogram/pages/${name}/index.wxml`);
    assert.match(markup, /class="community-chip" bindtap="showCommunity"/);
    assert.match(markup, /height:{{navHeight}}px;padding-right:{{navSideWidth}}px/);
  });
  test(`${name}: resize redistributes every card once into two, three and four columns`, async () => {
    const f = fixture(name, 390);
    const rows = Array.from({ length: 11 }, (_, i) => ({ id: `synthetic-${i}`, title: '合成', community: '栖山苑', address: '', author: '合成', tags: [] }));
    if (name === 'home') f.page.posts = rows;
    else f.page.houses = rows;
    for (const [width, expected] of [[390, 2], [768, 3], [1366, 4], [320, 2]]) {
      f.resize(width);
      await f.page.onResize();
      assert.equal(f.page.data.contentColumns, expected);
      assert.equal(f.page.data.columns.length, expected);
      assert.deepEqual(Array.from(f.page.data.columns).flat().map(r => r.id).sort(), rows.map(r => r.id).sort());
      assert.equal(f.calls.content + f.calls.houses, 0, 'resize must not issue another request');
    }
  });
}

test('openLocation failure offers the exact address and copying requires explicit confirmation', () => {
  const f = fixture();
  f.page.showCommunity();
  f.calls.map[0].fail({ errMsg: 'synthetic failure' });
  assert.equal(f.calls.modal.length, 1);
  assert.match(f.calls.modal[0].content, /赛美科技园A栋宿舍/);
  assert.match(f.calls.modal[0].content, /地图定位为赛美科技园/);
  assert.equal(f.calls.clipboard.length, 0);
  f.calls.modal[0].success({ confirm: false });
  assert.equal(f.calls.clipboard.length, 0);
  f.calls.modal[0].success({ confirm: true });
  assert.deepEqual(f.calls.clipboard.map(r => r.data), [f.community.address]);
});

test('unavailable and throwing map APIs show a usable address fallback', () => {
  for (const unavailable of [true, false]) {
    const f = fixture();
    if (unavailable) delete f.wx.openLocation;
    else f.wx.openLocation = () => { throw Error('synthetic platform rejection'); };
    assert.doesNotThrow(() => f.page.showCommunity());
    assert.equal(f.calls.modal.length, 1);
    assert.equal(f.calls.clipboard.length, 0);
  }
});

test('the square area filter remains independent of its new map entry', () => {
  const f = fixture('life');
  f.page.openFilter({ currentTarget: { dataset: { kind: 'area' } } });
  assert.equal(f.page.data.filterOpen, true);
  assert.equal(f.page.data.filterKind, 'area');
  assert.equal(f.calls.map.length, 0);
  assert.match(read('miniprogram/pages/life/index.wxml'), /data-kind="area" bindtap="openFilter"/);
});

for (const width of [320, 390, 768, 1366]) {
  test(`native capsule is outside public page controls at ${width}px`, () => {
    const f = fixture('home', width);
    const result = f.layout.getNavigationLayout();
    assert.equal(result.windowWidth, width);
    assert.equal(result.navHeight, 44);
    assert.ok(width - result.navSideWidth < width - 95);
    assert.equal(result.contentColumns, width >= 1200 ? 4 : width >= 768 ? 3 : 2);
  });
}

test('both public pages include safe-bottom padding, flexible columns and bounded large-screen typography', () => {
  for (const name of ['home', 'life']) {
    const styles = read(`miniprogram/pages/${name}/index.wxss`);
    assert.match(styles, /safe-area-inset-bottom/);
    assert.match(styles, /\.waterfall-column\{flex:1;min-width:0;width:0\}/);
    assert.match(styles, /@media\s*\(min-width:768px\)/);
    assert.match(styles, /max-width:1280px/);
  }
});
