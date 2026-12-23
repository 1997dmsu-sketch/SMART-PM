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
    '../../utils/community-post': moduleAt('miniprogram/utils/community-post.js'),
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

test('square services show four items on narrow screens and five on wide screens in a scrollable row', () => {
  const template = read('miniprogram/pages/life/index.wxml');
  const styles = read('miniprogram/pages/life/index.wxss');
  const item = styles.match(/\.service-item\s*\{([^}]+)\}/);
  const active = styles.match(/\.service-active\s*\{([^}]+)\}/);
  assert.match(template, /<scroll-view\s+scroll-x\s+class="services-scroll"/);
  assert.ok(item && active);
  assert.match(item[1], /(?:^|;)\s*flex:\s*0\s+0\s+25%(?:;|$)/);
  assert.match(styles, /@media\s*\(min-width:\s*390px\)\s*\{\s*\.service-item\s*\{\s*flex-basis:\s*20%\s*;?\s*\}/);
  assert.match(item[1], /(?:^|;)\s*font-size:\s*25rpx(?:;|$)/);
  assert.match(styles, /\.service-item\s*\{\s*font-size:\s*13px(?:;|\})/);
  assert.match(item[1], /(?:^|;)\s*font-weight:\s*400(?:;|$)/);
  assert.doesNotMatch(active[1], /font-weight/);
  assert.match(active[1], /color:\s*#111(?:;|$)/);
});

test('square service icons retain a circular mask at both sizes', () => {
  const styles = read('miniprogram/pages/life/index.wxss');
  const iconRules = [...styles.matchAll(/\.service-icon\s*\{([^}]+)\}/g)].map(match => match[1]);
  assert.equal(iconRules.length, 2);
  assert.match(iconRules[0], /border-radius:\s*50%/);
  assert.match(iconRules[0], /overflow:\s*hidden/);
  assert.doesNotMatch(iconRules[1], /border-radius/);
});

test('rental navigation reserves the native capsule and recalculates after resizing', () => {
  const f = fixture('rental', 393);
  f.wx.getWindowInfo = () => ({ windowWidth: 393, statusBarHeight: 54 });
  f.wx.getMenuButtonBoundingClientRect = () => ({ left: 270, right: 386, width: 116, top: 63, height: 32 });
  f.page.onResize();
  assert.equal(f.page.data.navSideWidth, 131);
  assert.equal(f.page.data.navRowHeight, 50);
  assert.equal(f.page.data.navHeight, 104);
  assert.equal(393 - f.page.data.navSideWidth, 270 - 8);

  f.wx.getWindowInfo = () => ({ windowWidth: 320, statusBarHeight: 24 });
  f.wx.getMenuButtonBoundingClientRect = () => { throw new Error('no capsule metric'); };
  f.page.onResize();
  assert.equal(f.page.data.navSideWidth, 104);
  assert.equal(f.page.data.navHeight, 68);

  const template = read('miniprogram/pages/rental/index.wxml');
  assert.match(template, /height:{{navRowHeight}}px;padding-right:{{navSideWidth}}px/);
  assert.match(template, /class="section-tabs" style="top:{{navHeight}}px;"/);
  assert.match(template, /class="nav-icon share" open-type="share"/);
  assert.match(template, /class="nav-icon" bindtap="consult"/);
});

test('rental questions align as larger right-hand prompts and keep the consult entry', () => {
  const template = read('miniprogram/pages/rental/index.wxml');
  const styles = read('miniprogram/pages/rental/index.wxss');
  assert.match(template, /class="questions" aria-label="常见问题"/);
  assert.match(template, /class="question" bindtap="consult"/);
  const list = styles.match(/\.questions\s*\{([^}]+)\}/);
  const button = styles.match(/\.questions button\.question\s*\{([^}]+)\}/);
  assert.ok(list && button);
  assert.match(list[1], /align-items:\s*flex-end/);
  assert.match(button[1], /font-size:\s*16px/);
  assert.match(button[1], /max-width:\s*100%/);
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

test('rental community card renders its local map with a WeChat image component', () => {
  const template = read('miniprogram/pages/rental/index.wxml');
  const styles = read('miniprogram/pages/rental/index.wxss');
  assert.match(template, /<view class="community-card"[^>]*bindtap="jumpTo"[^>]*>\s*<image [^>]*src="\/assets\/rental-map\.png"[^>]*mode="aspectFill"/);
  assert.doesNotMatch(styles, /url\([^)]*rental-map\.png/);
});
