'use strict';

// 0.2.20 integrated appointment page: the restored 0.2.19 navigation geometry
// plus the earlier slot-availability refresh control. This is an offline
// lifecycle/geometry audit using the real page source, the real layout helper
// and the actual WXML/WXSS. No compatibility sample stands in for the page.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const guard = globalThis.__DSH_D_NETWORK_GUARD__ || require('./support/d-network-guard.cjs');
const guardBaseline = guard.assertLoadTimeClean();
test.after(() => guard.assertNoViolations(guardBaseline, 'appointment navigation tests are offline'));

const ROOT = path.resolve(__dirname, '..');
const read = relative => fs.readFileSync(path.join(ROOT, relative), 'utf8');
const LAYOUT_SOURCE = read('miniprogram/utils/layout.js');
const WXML = read('miniprogram/pages/appointment/index.wxml');
const WXSS = read('miniprogram/pages/appointment/index.wxss');

const DEVICES = [
  { label: '320', width: 320, status: 20, capsule: { left: 225, right: 312, width: 87, top: 28, height: 32 } },
  { label: '375', width: 375, status: 44, capsule: { left: 280, right: 368, width: 88, top: 48, height: 32 } },
  { label: '393', width: 393, status: 54, capsule: { left: 270, right: 386, width: 116, top: 63, height: 32 } },
  { label: '430', width: 430, status: 59, capsule: { left: 335, right: 423, width: 88, top: 67, height: 32 } },
];

function makeState(device) {
  return { width: device.width, status: device.status, capsule: structuredClone(device.capsule) };
}

function loadLayout(wx) {
  const module = { exports: {} };
  vm.runInNewContext(LAYOUT_SOURCE, { module, exports: module.exports, wx },
    { filename: 'miniprogram/utils/layout.js' });
  return module.exports;
}

function makeWx(state) {
  return {
    getWindowInfo() { return { windowWidth: state.width, statusBarHeight: state.status }; },
    getMenuButtonBoundingClientRect() { return state.capsule; },
    getSystemInfoSync() { return { windowWidth: state.width, statusBarHeight: state.status }; },
    navigateBack() {},
    switchTab() {},
    showModal() {},
    showToast() {},
    stopPullDownRefresh() {},
    getStorageSync() { return ''; },
    setStorageSync() {},
  };
}

function loadAppointmentPage(state) {
  const wx = makeWx(state);
  const layout = loadLayout(wx);
  const calls = { listViewingSlots: 0, houseIds: [] };
  const api = {
    listViewingSlots: async houseId => {
      calls.listViewingSlots += 1;
      calls.houseIds.push(houseId);
      return { slots: [] };
    },
    myViewingAppointments: async () => ({ appointments: [] }),
  };
  const loginStub = {
    requireLogin: async () => false,
    hasLogin: async () => false,
    canActNow: () => false,
  };
  let definition;
  vm.runInNewContext(read('miniprogram/pages/appointment/index.js'), {
    module: { exports: {} },
    exports: {},
    require(id) {
      if (id === '../../services/api') return api;
      if (id === '../../utils/require-login') return loginStub;
      if (id === '../../utils/layout') return layout;
      throw new Error('unexpected import for appointment: ' + id);
    },
    Page(value) { definition = value; },
    wx,
    getCurrentPages: () => [{}, {}],
  }, { filename: 'miniprogram/pages/appointment/index.js' });
  assert.ok(definition, 'appointment Page() was not called');
  const page = {
    ...definition,
    data: structuredClone(definition.data),
    setData(patch) { Object.assign(this.data, patch); },
  };
  return { page, wx, layout, api, calls, state, definition };
}

async function enterAppointment(state, options) {
  const fixture = loadAppointmentPage(state);
  const pending = fixture.page.onLoad(options === undefined ? { houseId: 'synthetic-house' } : options);
  if (pending && typeof pending.then === 'function') await pending;
  await new Promise(resolve => setImmediate(resolve));
  const shown = fixture.page.onShow();
  if (shown && typeof shown.then === 'function') await shown;
  return fixture;
}

function parseDeclarations(body) {
  const declarations = {};
  for (const part of body.split(';')) {
    const colon = part.indexOf(':');
    if (colon < 0) continue;
    declarations[part.slice(0, colon).trim()] = part.slice(colon + 1).trim();
  }
  return declarations;
}

function cssRule(css, selector) {
  let found = null;
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(',').map(item => item.trim());
    if (selectors.includes(selector)) found = parseDeclarations(match[2]);
  }
  assert.ok(found, `missing actual appointment WXSS rule: ${selector}`);
  return found;
}

function pxLength(token, width) {
  const match = /^(-?(?:\d+\.?\d*|\.\d+))(rpx|px)?$/.exec(String(token).trim());
  assert.ok(match, `unsupported CSS length: ${token}`);
  const value = Number(match[1]);
  return match[2] === 'rpx' ? value * width / 750 : value;
}

function paddingOf(declarations, side, width) {
  if (declarations[`padding-${side}`]) return pxLength(declarations[`padding-${side}`], width);
  if (!declarations.padding) return 0;
  const parts = declarations.padding.trim().split(/\s+/);
  let value;
  if (parts.length === 1) value = parts[0];
  else if (parts.length === 2) value = side === 'left' || side === 'right' ? parts[1] : parts[0];
  else if (parts.length === 3) value = side === 'top' ? parts[0] : side === 'bottom' ? parts[2] : parts[1];
  else value = side === 'top' ? parts[0] : side === 'right' ? parts[1] : side === 'bottom' ? parts[2] : parts[3];
  return pxLength(value, width);
}

function gapOf(declarations, width) {
  return declarations.gap ? pxLength(declarations.gap.trim().split(/\s+/)[0], width) : 0;
}

function controlWidth(declarations, width, label, fontScale) {
  const declared = declarations.width && declarations.width !== 'auto' ? pxLength(declarations.width, width) : 0;
  const minimum = declarations['min-width'] && declarations['min-width'] !== 'none'
    ? pxLength(declarations['min-width'], width) : 0;
  if (declared > 0) return Math.max(declared, minimum);
  const font = declarations['font-size'] ? pxLength(declarations['font-size'], width) * fontScale : 0;
  const padding = paddingOf(declarations, 'left', width) + paddingOf(declarations, 'right', width);
  return Math.max(minimum, Array.from(label).length * font + padding);
}

function assertEllipsisContract(declarations, label) {
  assert.match(String(declarations.overflow), /(?:^| )hidden(?: |$)/, `${label}: overflow`);
  assert.match(String(declarations['text-overflow']), /ellipsis/, `${label}: text-overflow`);
  assert.match(String(declarations['white-space']), /nowrap/, `${label}: white-space`);
  assert.match(String(declarations['min-width']), /^0(?:px)?$/, `${label}: min-width:0`);
  assert.match(String(declarations.flex), /^1(?:\s|$)/, `${label}: flex-grow`);
}

function geometry(fixture, fontScale = 1) {
  const page = fixture.page;
  const width = page.data.windowWidth;
  const capsule = fixture.state.capsule;
  const container = cssRule(WXSS, '.navigation');
  const title = cssRule(WXSS, '.navigation text');
  const back = cssRule(WXSS, '.navigation button');
  const leftPad = paddingOf(container, 'left', width);
  const gap = gapOf(container, width);
  const backWidth = controlWidth(back, width, '返回', fontScale);
  const backLeft = leftPad;
  const backRight = backLeft + backWidth;
  const titleLeft = backRight + gap;
  const titleRight = width - page.data.navSideWidth;
  return {
    width, capsule, container, title, titleFont: pxLength(title['font-size'] || container['font-size'], width) * fontScale,
    titleLeft, titleRight, titleWidth: titleRight - titleLeft,
    back, backLeft, backRight, backWidth, leftPad, gap,
    statusBarHeight: page.data.statusBarHeight, navHeight: page.data.navHeight,
    navSideWidth: page.data.navSideWidth,
  };
}

function assertDisjoint(fixture, fontScale = 1) {
  const g = geometry(fixture, fontScale);
  assert.equal(g.navSideWidth, g.width - g.capsule.left + 8,
    'appointment reserves the actual capsule left edge + 8px');
  assert.ok(g.titleWidth > 0, `title box must be positive, got ${g.titleWidth}`);
  assert.ok(g.titleLeft >= g.backRight - 0.001, 'back button and title overlap');
  assert.ok(g.backLeft >= g.leftPad - 0.001, 'back button outside the navigation content box');
  assert.ok(g.backRight <= g.capsule.left - 8 + 0.001, 'back button must stay clear of the capsule');
  assert.ok(g.titleRight <= g.capsule.left - 8 + 0.001, 'title must stay at least 8px left of the capsule');
  assert.ok(g.statusBarHeight <= g.capsule.top, 'navigation must start under the status bar');
  assert.ok(g.statusBarHeight + g.navHeight >= g.capsule.top + g.capsule.height - 0.001,
    'navigation bottom must contain the capsule bottom');
  assert.ok(g.navHeight >= 44, 'minimum navigation row height');
  return g;
}

test('0.2.20 appointment navigation uses helper pixels and clears the capsule from 320px up', async () => {
  assert.match(WXML,
    /<view class="navigation" style="height:\{\{navHeight\}\}px;padding-right:\{\{navSideWidth\}\}px;">/);
  const container = cssRule(WXSS, '.navigation');
  assert.doesNotMatch(String(container.position || ''), /fixed|absolute/, 'navigation stays in normal flow');
  assert.match(String(container.overflow), /hidden/);
  assert.match(String(container['min-width']), /^0(?:px)?$/);

  for (const device of DEVICES) {
    const state = makeState(device);
    const fixture = await enterAppointment(state);
    const expected = fixture.layout.getNavigationLayout();
    assert.equal(fixture.page.data.windowWidth, expected.windowWidth, device.label);
    assert.equal(fixture.page.data.statusBarHeight, expected.statusBarHeight, device.label);
    assert.equal(fixture.page.data.navHeight, expected.navHeight, device.label);
    assert.equal(fixture.page.data.navSideWidth, expected.navSideWidth, device.label);
    const g = assertDisjoint(fixture);
    assertEllipsisContract(g.title, `appointment title at ${device.label}px`);
    const shortNatural = Array.from('预约看房').length * g.titleFont;
    assert.ok(shortNatural <= g.titleWidth + 0.001,
      `${device.label}: short title ${shortNatural}px needs <= ${g.titleWidth}px`);
  }
});

test('long house names stay single-line in navigation and wrap in full below it', async () => {
  const css = WXSS;
  const title = cssRule(css, '.navigation text');
  assertEllipsisContract(title, 'appointment navigation title');
  assert.doesNotMatch(String(title.position || ''), /fixed|absolute/, 'title stays in normal flow');

  const house = cssRule(css, '.house-name');
  assert.match(String(house['overflow-wrap']), /anywhere/);
  assert.match(String(house['word-break']), /break-word/);
  assert.doesNotMatch(String(house['white-space'] || ''), /nowrap/);
  assert.doesNotMatch(String(house['text-overflow'] || ''), /ellipsis/);
  assert.match(WXML, /<view wx:if="\{\{title !== '预约看房'\}\}" class="house-name">房源：<text selectable>\{\{title\}\}<\/text><\/view>/);

  const state = makeState(DEVICES[0]);
  const fixture = await enterAppointment(state, {
    houseId: 'synthetic-house',
    title: encodeURIComponent('栖山苑A栋十二层1203室南向精装三居室近地铁口'),
  });
  const long = fixture.page.data.title;
  assert.equal(long, '栖山苑A栋十二层1203室南向精装三居室近地铁口');
  for (const fontScale of [1, 2]) {
    const g = assertDisjoint(fixture, fontScale);
    assert.ok(Array.from(long).length * g.titleFont > g.titleWidth,
      `long title must exceed the actual single-line box at font scale ${fontScale}`);
    assertEllipsisContract(g.title, `appointment long title at font scale ${fontScale}`);
  }

  const unbroken = 'LONGHOUSENAMEWITHOUTANYBREAKPOINT1234567890';
  fixture.page.setData({ title: unbroken });
  const g = assertDisjoint(fixture);
  assert.ok(Array.from(unbroken).length * g.titleFont > g.titleWidth,
    'unbroken long title must exceed the actual single-line box');
  assertEllipsisContract(g.title, 'appointment unbroken long title');
});

test('onResize recalculates navigation pixels without changing the house name', async () => {
  const state = makeState(DEVICES[2]);
  const fixture = await enterAppointment(state, {
    houseId: 'synthetic-house',
    title: encodeURIComponent('栖山苑A栋十二层1203室'),
  });
  assert.equal(typeof fixture.page.onResize, 'function');
  const title = fixture.page.data.title;
  for (const device of [DEVICES[3], DEVICES[0], DEVICES[1], DEVICES[2]]) {
    state.width = device.width;
    state.status = device.status;
    state.capsule = structuredClone(device.capsule);
    fixture.page.onResize();
    const expected = fixture.layout.getNavigationLayout();
    assert.equal(fixture.page.data.windowWidth, expected.windowWidth, `resize ${device.label}`);
    assert.equal(fixture.page.data.statusBarHeight, expected.statusBarHeight, `resize ${device.label}`);
    assert.equal(fixture.page.data.navHeight, expected.navHeight, `resize ${device.label}`);
    assert.equal(fixture.page.data.navSideWidth, expected.navSideWidth, `resize ${device.label}`);
    assert.equal(fixture.page.data.title, title, 'resize must not change the loaded house name');
    assertDisjoint(fixture);
  }

  state.width = 320;
  state.status = 0;
  state.capsule = { left: 0, right: 0, width: 0, height: 0, top: 0 };
  assert.doesNotThrow(() => fixture.page.onResize());
  assert.equal(fixture.page.data.statusBarHeight, 0);
  assert.equal(fixture.page.data.navHeight, 44);
  assert.ok(fixture.page.data.navSideWidth >= 103);
});

test('refresh is one row below the title and triggers exactly one original load', async () => {
  const navStart = WXML.indexOf('<view class="navigation"');
  assert.ok(navStart >= 0);
  const navClose = WXML.indexOf('</view>', navStart);
  assert.ok(navClose > navStart);
  const navMarkup = WXML.slice(navStart, navClose + '</view>'.length);
  assert.doesNotMatch(navMarkup, /刷新|refresh/i, 'refresh must not sit inside the navigation bar');

  const titleIndex = WXML.indexOf('<text>{{title}}</text>');
  const houseIndex = WXML.indexOf('class="house-name"');
  const refreshIndex = WXML.indexOf('class="refresh-row"');
  assert.ok(titleIndex > navStart, 'the navigation title is present');
  assert.ok(houseIndex > navClose, 'the full house name belongs below the navigation');
  assert.ok(refreshIndex > titleIndex, 'refresh is below the navigation title');
  assert.ok(refreshIndex > houseIndex, 'refresh follows the full house name below the title');
  assert.equal((WXML.match(/class="refresh-row"/g) || []).length, 1,
    'the page has exactly one independent refresh row');
  assert.equal((WXML.match(/bindtap="refresh"/g) || []).length, 1,
    'the page has exactly one refresh binding');
  const refreshRow = /<view class="refresh-row">[\s\S]*?<\/view>/.exec(WXML);
  assert.ok(refreshRow, 'missing the separate refresh row markup');
  assert.match(refreshRow[0], /<button[^>]*bindtap="refresh"[^>]*>刷新<\/button>/);
  const handler = /bindtap="([^"]+)"/.exec(refreshRow[0])[1];
  assert.equal(handler, 'refresh');

  const row = cssRule(WXSS, '.refresh-row');
  assert.match(String(row.display), /flex/);
  assert.doesNotMatch(String(row.position || ''), /fixed|absolute/, 'refresh row stays in normal flow');
  const button = cssRule(WXSS, '.refresh-row .nav-refresh');
  assert.doesNotMatch(String(button.position || ''), /fixed|absolute/, 'refresh button stays clickable in flow');
  assert.ok(pxLength(button.height, 320) >= 44, 'refresh button keeps a tappable height');

  const state = makeState(DEVICES[1]);
  const fixture = await enterAppointment(state, { houseId: 'synthetic-house' });
  assert.equal(fixture.calls.listViewingSlots, 1,
    'onLoad and the first onShow perform exactly one original slot query');
  assert.equal(typeof fixture.page[handler], 'function');
  const before = fixture.calls.listViewingSlots;
  const pending = fixture.page[handler]();
  if (pending && typeof pending.then === 'function') await pending;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fixture.calls.listViewingSlots, before + 1,
    'one refresh call triggers exactly one additional slot query');
  assert.deepEqual(Array.from(fixture.calls.houseIds), ['synthetic-house', 'synthetic-house']);
  assert.equal(fixture.calls.houseIds.at(-1), 'synthetic-house', 'refresh keeps the current query parameters');
  assert.equal(fixture.page.data.houseId, 'synthetic-house');

  for (const name of ['refresh', 'retry', 'book', 'reissue', 'cancel', 'hidePin', 'back']) {
    assert.equal(typeof fixture.page[name], 'function', `missing original appointment handler: ${name}`);
  }
  assert.match(WXML, /bindtap="retry"/);
  assert.match(WXML, /bindtap="book"/);
  assert.match(WXML, /bindtap="reissue"/);
  assert.match(WXML, /bindtap="cancel"/);
  assert.match(WXML, /bindtap="hidePin"/);
  assert.match(WXML, /bindtap="back"/);
  assert.match(WXML, /data-id="\{\{slot\.slotId\}\}"[^>]*bindtap="book"/);
  assert.equal(read('miniprogram/pages/appointment/index.json'), '{"navigationStyle":"custom"}\n');
});

test('the official 0.2.20 page owns the single refresh control under its title', () => {
  const officialWxml = read('miniprogram/pages/appointment/index.wxml');
  const officialJs = read('miniprogram/pages/appointment/index.js');
  const navStart = officialWxml.indexOf('<view class="navigation"');
  const navClose = officialWxml.indexOf('</view>', navStart);
  assert.ok(navStart >= 0 && navClose > navStart);
  assert.equal((officialWxml.match(/bindtap="refresh"/g) || []).length, 1);
  assert.ok(officialWxml.indexOf('class="refresh-row"') > navClose,
    'the real 0.2.20 page renders refresh outside and below the title');
  assert.equal((officialJs.match(/\brefresh\s*\(/g) || []).length, 1);
  assert.match(officialJs, /\brefresh\(\)\s*\{\s*return this\.load\(\);\s*\}/,
    'the single refresh handler delegates to the original load logic');
});
