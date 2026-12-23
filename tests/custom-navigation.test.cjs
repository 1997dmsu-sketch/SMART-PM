'use strict';

// BUG-20261223-07: registered-page custom navigation avoidance.
// The checks below execute the real layout helper and the real Page lifecycle
// code with synthetic wx metrics, then combine the resulting numeric state with
// the actual WXML/WXSS declarations. They are an offline geometry audit, not a
// WeChat Developer Tools rendering test.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload tests/support/d-network-guard.cjs');
const guardBaseline = guard.assertLoadTimeClean();
test.after(() => guard.assertNoViolations(guardBaseline, 'custom navigation tests are offline'));

const ROOT = path.resolve(__dirname, '..');
const read = relative => fs.readFileSync(path.join(ROOT, relative), 'utf8');
const LAYOUT_SOURCE = read('miniprogram/utils/layout.js');
const APP = JSON.parse(read('miniprogram/app.json'));

const EXPECTED_PAGES = [
  'pages/home/index', 'pages/life/index', 'pages/unlock/index', 'pages/messages/index',
  'pages/profile/index', 'pages/rental/index', 'pages/panorama/index', 'pages/property/index',
  'pages/chat/index', 'pages/vr/index', 'pages/checkin/index', 'pages/face-enroll/index',
  'pages/family/index', 'pages/lock-password/index', 'pages/resident-face/index',
  'pages/appointment/index', 'pages/post-detail/index',
];
const NATIVE_PAGES = ['pages/panorama/index', 'pages/vr/index', 'pages/post-detail/index'];
const FOCUS_PAGES = ['appointment', 'lock-password', 'chat', 'property', 'family', 'unlock'];

const DEVICES = [
  { label: '320', width: 320, status: 20, capsule: { left: 225, right: 312, width: 87, top: 28, height: 32 } },
  { label: '375', width: 375, status: 44, capsule: { left: 280, right: 368, width: 88, top: 48, height: 32 } },
  { label: '393', width: 393, status: 54, capsule: { left: 270, right: 386, width: 116, top: 63, height: 32 } },
  { label: '430', width: 430, status: 59, capsule: { left: 335, right: 423, width: 88, top: 67, height: 32 } },
];
const EXTRA_CAPSULES = [
  { ...DEVICES[1], label: '375 wide capsule', capsule: { left: 250, right: 368, width: 118, top: 52, height: 32 } },
  { ...DEVICES[2], label: '393 narrow capsule', capsule: { left: 300, right: 386, width: 86, top: 63, height: 32 } },
  { ...DEVICES[0], label: '320 lower capsule', capsule: { left: 228, right: 312, width: 84, top: 33, height: 32 } },
  { ...DEVICES[3], label: '430 tall capsule', capsule: { left: 335, right: 423, width: 88, top: 67, height: 40 } },
];

// 0.2.20 live-preview regression: rpx grows with the landscape/fullscreen width
// while the measured bar stays 44-50px tall. These fixtures include the exact
// 844x390 forced-landscape rectangle and an explicit zero-status-bar 44px bar.
const RESPONSIVE_NAV_DEVICES = [
  { label: '844x390 forced landscape', width: 844, status: 0,
    capsule: { left: 733, right: 820, width: 87, top: 8, height: 32 }, navHeight: 48, navSideWidth: 119 },
  { label: '844 no-status 44px nav', width: 844, status: 0,
    capsule: { left: 733, right: 820, width: 87, top: 6, height: 32 }, navHeight: 44, navSideWidth: 119 },
  { label: '768 wide boundary', width: 768, status: 0,
    capsule: { left: 657, right: 744, width: 87, top: 8, height: 32 }, navHeight: 48, navSideWidth: 119 },
  { label: '1024 wide', width: 1024, status: 0,
    capsule: { left: 913, right: 1000, width: 87, top: 8, height: 32 }, navHeight: 48, navSideWidth: 119 },
  { label: '1366 wide', width: 1366, status: 0,
    capsule: { left: 1255, right: 1342, width: 87, top: 8, height: 32 }, navHeight: 48, navSideWidth: 119 },
  { label: '320 portrait', width: 320, status: 20,
    capsule: { left: 225, right: 312, width: 87, top: 28, height: 32 }, navHeight: 48, navSideWidth: 103 },
  { label: '375 portrait', width: 375, status: 44,
    capsule: { left: 280, right: 368, width: 88, top: 48, height: 32 }, navHeight: 44, navSideWidth: 103 },
  { label: '390 portrait', width: 390, status: 44,
    capsule: { left: 295, right: 383, width: 88, top: 48, height: 32 }, navHeight: 44, navSideWidth: 103 },
  { label: '393 portrait', width: 393, status: 54,
    capsule: { left: 270, right: 386, width: 116, top: 63, height: 32 }, navHeight: 50, navSideWidth: 131 },
  { label: '430 portrait', width: 430, status: 59,
    capsule: { left: 335, right: 423, width: 88, top: 67, height: 32 }, navHeight: 48, navSideWidth: 103 },
  { label: '320 no-status 44px nav', width: 320, status: 0,
    capsule: { left: 225, right: 312, width: 87, top: 6, height: 32 }, navHeight: 44, navSideWidth: 103 },
];

const NAV_CONFIG = {
  appointment: { container: '.navigation', title: '.navigation text', back: '.navigation button', backLabel: '返回' },
  'lock-password': { container: '.navigation', title: '.navigation text', back: '.navigation button', backLabel: '返回', outer: '.access-page' },
  chat: { container: '.nav', title: '.nav text', back: '.nav button', backLabel: '‹' },
  property: { container: '.navigation', title: '.page-title', back: '.icon-button', backLabel: '' },
  family: { container: '.family-nav', title: '.family-nav>text', back: '.family-nav .nav-back', backLabel: '‹' },
  unlock: { container: '.navigation', title: '.navigation-title', back: null },
};
const STATIC_TITLES = { 'lock-password': '房门开锁密码', family: '家庭成员', unlock: '一键开门' };
const DEFAULT_TITLES = {
  appointment: '预约看房', 'lock-password': '房门开锁密码', chat: '在线咨询',
  property: '房源信息', family: '家庭成员', unlock: '一键开门',
};

function loadLayout(wx) {
  const module = { exports: {} };
  vm.runInNewContext(LAYOUT_SOURCE, { module, exports: module.exports, wx }, { filename: 'miniprogram/utils/layout.js' });
  return module.exports;
}

function loadLayoutWithoutWx() {
  const module = { exports: {} };
  vm.runInNewContext(LAYOUT_SOURCE, { module, exports: module.exports }, { filename: 'miniprogram/utils/layout.js' });
  return module.exports;
}

function makeState(device) {
  return {
    width: device.width, status: device.status, capsule: structuredClone(device.capsule),
    throwWindow: false, throwCapsule: false, navigation: [],
  };
}

function makeWx(state) {
  return {
    getWindowInfo() {
      if (state.throwWindow) throw Error('synthetic window read failure');
      return { windowWidth: state.width, statusBarHeight: state.status };
    },
    getMenuButtonBoundingClientRect() {
      if (state.throwCapsule) throw Error('synthetic menu read failure');
      return state.capsule;
    },
    getSystemInfoSync() { return { windowWidth: state.width, statusBarHeight: state.status }; },
    navigateBack(options) { state.navigation.push('back'); if (options && options.success) options.success({}); },
    navigateTo(options) { state.navigation.push('navigateTo:' + options.url); },
    switchTab(options) { state.navigation.push('switchTab:' + options.url); },
    showModal() {},
    showToast() {},
    stopPullDownRefresh() {},
    getStorageSync() { return ''; },
    setStorageSync() {},
  };
}

function makeApi() {
  return {
    isDemo: () => false,
    isAuthenticated: () => false,
    getLoginEpoch: () => null,
    getProfile: async () => null,
    listViewingSlots: async () => ({ slots: [] }),
    myViewingAppointments: async () => ({ appointments: [] }),
    getMessages: async () => ({ data: [], hasMore: false }),
    sendMessage: async () => ({ data: {} }),
    markRead: async () => {},
    propertyDetailsEnabled: () => false,
    meterReadingsEnabled: () => false,
    getProperty: async () => null,
    listMeters: async () => [],
    listLocks: async () => [],
    listUnlockRecords: async () => [],
    getAccessOverview: async () => ({ locks: [], residences: [] }),
    lockCredentialEnabled: () => true,
    listLockCredentials: async () => [],
    getDefaultGate: () => null,
  };
}

const loginStub = {
  requireLogin: async () => false,
  hasLogin: async () => false,
  canActNow: () => false,
};

function loadAccessCards() {
  const module = { exports: {} };
  vm.runInNewContext(read('miniprogram/utils/access-cards.js'), { module, exports: module.exports });
  return module.exports;
}

function loadFocusPage(name, state) {
  const wx = makeWx(state);
  const layout = loadLayout(wx);
  const api = makeApi();
  const accessCards = loadAccessCards();
  const modules = {
    '../../services/api': api,
    '../../utils/layout': layout,
    '../../utils/require-login': loginStub,
    '../../utils/access-cards': accessCards,
  };
  let definition;
  vm.runInNewContext(read(`miniprogram/pages/${name}/index.js`), {
    module: { exports: {} },
    exports: {},
    require(id) {
      if (Object.hasOwn(modules, id)) return modules[id];
      throw new Error(`unexpected import for ${name}: ${id}`);
    },
    Page(value) { definition = value; },
    wx,
    getApp: () => ({ globalData: { statusBarHeight: 20, openFamily: false } }),
    getCurrentPages: () => [{}, {}],
    setTimeout,
    clearTimeout,
  }, { filename: `miniprogram/pages/${name}/index.js` });
  assert.ok(definition, `${name}: Page() was not called`);
  const page = {
    ...definition,
    data: structuredClone(definition.data),
    setData(patch) { Object.assign(this.data, patch); },
  };
  return { page, wx, layout, api, definition };
}

async function enterFocusPage(name, state, options) {
  const fixture = loadFocusPage(name, state);
  const args = options === undefined
    ? (name === 'appointment' ? { houseId: 'synthetic-house' } : name === 'chat' ? { id: 'synthetic-chat' } : {})
    : options;
  const pending = fixture.page.onLoad(args);
  if (pending && typeof pending.then === 'function') await pending;
  await new Promise(resolve => setImmediate(resolve));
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

function mediaBlocks(css) {
  const blocks = [];
  const opener = /@media\s*\(\s*min-width\s*:\s*([\d.]+)px\s*\)\s*\{/g;
  let match;
  while ((match = opener.exec(css))) {
    let depth = 1;
    let at = opener.lastIndex;
    while (at < css.length && depth > 0) {
      if (css[at] === '{') depth += 1;
      else if (css[at] === '}') depth -= 1;
      at += 1;
    }
    assert.equal(depth, 0, 'unterminated @media block');
    blocks.push({ minWidth: Number(match[1]), start: match.index, end: at,
      body: css.slice(opener.lastIndex, at - 1) });
    opener.lastIndex = at;
  }
  return blocks;
}

function cssWithoutMedia(css) {
  let outside = '';
  let cursor = 0;
  for (const block of mediaBlocks(css)) {
    outside += css.slice(cursor, block.start) + ' ';
    cursor = block.end;
  }
  return outside + css.slice(cursor);
}

function declarationsIn(cssText, selector) {
  let found = null;
  for (const match of cssText.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(',').map(item => item.trim());
    if (selectors.includes(selector)) found = Object.assign(found || {}, parseDeclarations(match[2]));
  }
  return found;
}

function cssRule(css, selector) {
  const found = declarationsIn(cssWithoutMedia(css), selector);
  assert.ok(found, `missing actual WXSS rule: ${selector}`);
  return found;
}

function cssRuleForWidth(css, selector, width) {
  let found = declarationsIn(cssWithoutMedia(css), selector);
  for (const block of mediaBlocks(css)) {
    if (width < block.minWidth) continue;
    const matched = declarationsIn(block.body, selector);
    if (matched) found = Object.assign(found || {}, matched);
  }
  return found;
}

function pxLength(token, width) {
  const match = /^(-?(?:\d+\.?\d*|\.\d+))(rpx|px)?$/.exec(String(token).trim());
  assert.ok(match, `unsupported CSS length: ${token}`);
  const value = Number(match[1]);
  return match[2] === 'rpx' ? value * width / 750 : value;
}

function lineHeightPx(declarations, width, fontSize) {
  const value = String(declarations['line-height'] || '').trim();
  assert.ok(value, 'missing line-height');
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value) * fontSize;
  return pxLength(value, width);
}

function assertResponsiveTitleInsideNav(name, fixture, label) {
  const page = fixture.page;
  const width = page.data.windowWidth;
  const css = read(`miniprogram/pages/${name}/index.wxss`);
  const selector = name === 'property' ? '.page-title' : '.navigation-title';
  const title = cssRuleForWidth(css, selector, width);
  assert.ok(title, `${name} ${label}: missing responsive title rule`);
  if (width < 516) {
    assert.deepEqual(title, cssRule(css, selector),
      `${name} ${label}: portrait title declarations must stay unchanged`);
  }
  assertEllipsisContract(title, `${name} ${label}: responsive title`);
  const fontSize = pxLength(title['font-size'], width);
  const lineHeight = lineHeightPx(title, width, fontSize);
  const navHeight = page.data.navHeight;
  assert.ok(fontSize <= lineHeight + 0.001,
    `${name} ${label}: font-size ${fontSize.toFixed(2)}px must fit line-height ${lineHeight.toFixed(2)}px`);
  assert.ok(lineHeight <= navHeight + 0.001,
    `${name} ${label}: title line-height ${lineHeight.toFixed(2)}px exceeds ${navHeight}px nav`);
  const top = (navHeight - lineHeight) / 2;
  assert.ok(top >= -0.001, `${name} ${label}: title top ${top.toFixed(2)}px is above its nav`);
  assert.ok(top + lineHeight <= navHeight + 0.001,
    `${name} ${label}: title bottom ${(top + lineHeight).toFixed(2)}px exceeds ${navHeight}px nav`);
}

function assertResponsivePropertyBackInsideNav(fixture, label) {
  const page = fixture.page;
  const width = page.data.windowWidth;
  const css = read('miniprogram/pages/property/index.wxss');
  const base = cssRuleForWidth(css, '.icon-button', width);
  assert.ok(base && base.width && base.height, `${label}: missing property icon-button size`);
  const scoped = cssRuleForWidth(css, '.navigation .icon-button.back', width) || {};
  const originalWidth = pxLength(base.width, width);
  const originalHeight = pxLength(base.height, width);
  const backWidth = scoped.width ? pxLength(scoped.width, width) : originalWidth;
  let backHeight = scoped.height ? pxLength(scoped.height, width) : originalHeight;
  if (scoped['max-height']) {
    const maxHeight = scoped['max-height'] === '100%'
      ? page.data.navHeight : pxLength(scoped['max-height'], width);
    backHeight = Math.min(backHeight, maxHeight);
  }
  assert.ok(backWidth >= originalWidth - 0.001,
    `${label}: back hit width ${backWidth.toFixed(2)}px must not shrink from ${originalWidth.toFixed(2)}px`);
  assert.ok(backHeight >= Math.min(44, originalHeight) - 0.001,
    `${label}: back hit height ${backHeight.toFixed(2)}px must keep at least 44px or its original size`);
  if (originalHeight <= page.data.navHeight + 0.001) {
    assert.ok(backHeight >= originalHeight - 0.001,
      `${label}: a back control that already fits must keep its original height`);
  }
  assert.ok(backHeight <= page.data.navHeight + 0.001,
    `${label}: back height ${backHeight.toFixed(2)}px exceeds ${page.data.navHeight}px nav`);
  const top = (page.data.navHeight - backHeight) / 2;
  assert.ok(top >= -0.001, `property ${label}: back top ${top.toFixed(2)}px is above its nav`);
  assert.ok(top + backHeight <= page.data.navHeight + 0.001,
    `property ${label}: back bottom ${(top + backHeight).toFixed(2)}px exceeds ${page.data.navHeight}px nav`);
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
  const minimum = declarations['min-width'] && declarations['min-width'] !== 'none' ? pxLength(declarations['min-width'], width) : 0;
  if (declared > 0) return Math.max(declared, minimum);
  const font = declarations['font-size'] ? pxLength(declarations['font-size'], width) * fontScale : 0;
  const padding = paddingOf(declarations, 'left', width) + paddingOf(declarations, 'right', width);
  return Math.max(minimum, Array.from(label).length * font + padding);
}

function titleOf(name, page) {
  if (name === 'appointment' || name === 'chat') return page.data.title;
  if (name === 'property') return (page.data.property && page.data.property.name) || '房源信息';
  return STATIC_TITLES[name];
}

function setLongTitle(name, page, text) {
  if (name === 'appointment' || name === 'chat') page.setData({ title: text });
  else if (name === 'property') page.setData({ property: { ...(page.data.property || {}), name: text } });
}

function assertEllipsisContract(declarations, label) {
  assert.match(String(declarations.overflow), /(?:^| )hidden(?: |$)/, `${label}: overflow`);
  assert.match(String(declarations['text-overflow']), /ellipsis/, `${label}: text-overflow`);
  assert.match(String(declarations['white-space']), /nowrap/, `${label}: white-space`);
  assert.match(String(declarations['min-width']), /^0(?:px)?$/, `${label}: min-width:0`);
  assert.match(String(declarations.flex), /^1(?:\s|$)/, `${label}: flex-grow`);
}

function geometry(name, fixture, fontScale = 1) {
  const cfg = NAV_CONFIG[name];
  const css = read(`miniprogram/pages/${name}/index.wxss`);
  const wxml = read(`miniprogram/pages/${name}/index.wxml`);
  const page = fixture.page;
  const width = page.data.windowWidth;
  const capsule = fixture.__state.capsule;

  const container = cssRule(css, cfg.container);
  const title = cssRule(css, cfg.title);
  const outer = cfg.outer ? cssRule(css, cfg.outer) : null;
  const outerLeft = outer ? paddingOf(outer, 'left', width) : 0;
  const outerRight = outer ? paddingOf(outer, 'right', width) : 0;
  const containerLeft = outerLeft;
  const containerWidth = width - outerLeft - outerRight;
  const leftPad = paddingOf(container, 'left', width);
  const rightPad = page.data.navSideWidth;
  const gap = gapOf(container, width);
  const back = cfg.back ? cssRule(css, cfg.back) : null;
  const backWidth = back ? controlWidth(back, width, cfg.backLabel, fontScale) : 0;
  const backLeft = containerLeft + leftPad;
  const backRight = backLeft + backWidth;
  const titleLeft = back ? backRight + gap : containerLeft + leftPad;
  const titleRight = containerLeft + containerWidth - rightPad;
  const titleWidth = titleRight - titleLeft;
  const titleFont = pxLength(title['font-size'] || container['font-size'], width) * fontScale;

  const containerStyle = wxml.match(new RegExp(`class="${cfg.container.slice(1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*style="([^"]+)"`));
  assert.ok(containerStyle, `${name}: actual nav container has an inline style`);
  assert.match(containerStyle[1], /height:\{\{navHeight\}\}px/, `${name}: nav height uses the helper pixel value`);
  assert.match(containerStyle[1], /padding-right:\{\{navSideWidth\}\}px/, `${name}: nav reserves the helper pixel value`);

  return {
    width, capsule, container, title, titleFont, containerStyle: containerStyle[1],
    titleLeft, titleRight, titleWidth, backLeft, backRight, backWidth, leftPad, rightPad, gap,
    outerLeft, outerRight, containerLeft, containerWidth,
  };
}

function assertDisjoint(name, fixture, fontScale = 1) {
  const g = geometry(name, fixture, fontScale);
  const page = fixture.page;
  const statusBarHeight = page.data.statusBarHeight;
  const navHeight = page.data.navHeight;
  const capsule = fixture.__state.capsule;

  assert.equal(page.data.windowWidth, fixture.__state.width, `${name}: window width came from the helper`);
  assert.equal(g.rightPad, g.width - capsule.left + 8, `${name}: valid capsule reserves its actual left edge + 8px`);
  assert.ok(g.titleWidth > 0, `${name}: title box must be positive, got ${g.titleWidth}`);
  assert.ok(g.titleRight <= capsule.left - 8 + 0.001,
    `${name}: title right ${g.titleRight} must stay >=8px left of capsule ${capsule.left}`);
  assert.ok(g.titleLeft >= g.backRight - 0.001, `${name}: back button and title overlap`);
  assert.ok(g.backLeft >= g.containerLeft - 0.001, `${name}: back button outside the nav content box`);
  assert.ok(g.backRight <= capsule.left - 8 + 0.001, `${name}: back button must also stay clear of the capsule`);
  assert.ok(statusBarHeight <= capsule.top, `${name}: nav must start under the status bar`);
  assert.ok(statusBarHeight + navHeight >= capsule.top + capsule.height - 0.001,
    `${name}: nav bottom ${statusBarHeight + navHeight} must contain capsule bottom ${capsule.top + capsule.height}`);
  assert.ok(navHeight >= 44, `${name}: minimum nav row height`);
  assert.ok(g.titleLeft + g.titleWidth <= g.titleRight + 0.001, `${name}: title box arithmetic`);
  return g;
}

function invalidCapsules() {
  return [
    ['null', null],
    ['empty object', {}],
    ['zero rectangle', { left: 0, right: 0, width: 0, height: 0, top: 0 }],
    ['NaN rectangle', { left: NaN, right: NaN, width: NaN, height: NaN, top: NaN }],
    ['left at or before center', { left: 160, right: 248, width: 88, height: 32, top: 28 }],
    ['right beyond window', { left: 225, right: 321, width: 96, height: 32, top: 28 }],
    ['top above status bar', { left: 225, right: 312, width: 87, height: 32, top: 19 }],
    ['implausible top gap', { left: 225, right: 312, width: 87, height: 32, top: 1000 }],
    ['implausible width', { left: 225, right: 312, width: 999, height: 32, top: 28 }],
    ['implausible height', { left: 225, right: 312, width: 87, height: 999, top: 28 }],
    ['negative left', { left: -20, right: 68, width: 88, height: 32, top: 28 }],
    ['string garbage', { left: 'nope', right: 'nope', width: 'nope', height: 'nope', top: 'nope' }],
  ];
}

test('property back and title fit 844 landscape, wide and portrait measured bars, including a zero-status 44px bar', async () => {
  const propertyCss = read('miniprogram/pages/property/index.wxss');
  const sharedIcon = cssRule(propertyCss, '.icon-button');
  assert.equal(sharedIcon.width, '60rpx', 'shared icon-button width stays unchanged');
  assert.equal(sharedIcon.height, '64rpx', 'shared icon-button height stays unchanged');
  const sectionAction = cssRule(propertyCss, '.section-tabs .icon-button');
  assert.equal(sectionAction.width, '48rpx', 'section tab action sizing stays unchanged');
  assert.equal(sectionAction.height, '48rpx', 'section tab action sizing stays unchanged');

  for (const device of RESPONSIVE_NAV_DEVICES) {
    const state = makeState(device);
    const fixture = await enterFocusPage('property', state);
    fixture.__state = state;
    assert.equal(fixture.page.data.windowWidth, device.width, device.label);
    assert.equal(fixture.page.data.statusBarHeight, device.status, device.label);
    assert.equal(fixture.page.data.navHeight, device.navHeight, device.label);
    assert.equal(fixture.page.data.navSideWidth, device.navSideWidth, device.label);
    assertResponsivePropertyBackInsideNav(fixture, device.label);
    assertResponsiveTitleInsideNav('property', fixture, device.label);
  }
});

test('unlock title line box fits 844 landscape, wide and portrait measured bars, including a zero-status 44px bar', async () => {
  for (const device of RESPONSIVE_NAV_DEVICES) {
    const state = makeState(device);
    const fixture = await enterFocusPage('unlock', state);
    fixture.__state = state;
    assert.equal(fixture.page.data.windowWidth, device.width, device.label);
    assert.equal(fixture.page.data.statusBarHeight, device.status, device.label);
    assert.equal(fixture.page.data.navHeight, device.navHeight, device.label);
    assert.equal(fixture.page.data.navSideWidth, device.navSideWidth, device.label);
    assertResponsiveTitleInsideNav('unlock', fixture, device.label);
  }
});

test('layout keeps the five published fields and clears the capsule at 320/375/393/430', () => {
  for (const device of DEVICES) {
    const { getNavigationLayout } = loadLayout({
      getWindowInfo: () => ({ windowWidth: device.width, statusBarHeight: device.status }),
      getMenuButtonBoundingClientRect: () => device.capsule,
    });
    const result = getNavigationLayout();
    assert.deepEqual(Object.keys(result), ['statusBarHeight', 'navHeight', 'navSideWidth', 'windowWidth', 'contentColumns']);
    assert.equal(result.windowWidth, device.width);
    assert.equal(result.statusBarHeight, device.status);
    assert.ok(result.navSideWidth >= device.width - device.capsule.left + 8);
    assert.ok(device.width - result.navSideWidth <= device.capsule.left - 8);
    assert.ok(result.navHeight >= device.capsule.height);
    assert.ok(device.status + result.navHeight >= device.capsule.top + device.capsule.height);
    assert.ok(device.status <= device.capsule.top);
    assert.equal(result.contentColumns, device.width >= 1200 ? 4 : device.width >= 768 ? 3 : 2);
  }
});

test('layout follows different capsule rectangles and keeps column boundaries', () => {
  for (const device of EXTRA_CAPSULES) {
    const { getNavigationLayout } = loadLayout({
      getWindowInfo: () => ({ windowWidth: device.width, statusBarHeight: device.status }),
      getMenuButtonBoundingClientRect: () => device.capsule,
    });
    const result = getNavigationLayout();
    assert.equal(device.width - result.navSideWidth, device.capsule.left - 8, device.label);
    assert.ok(device.status + result.navHeight >= device.capsule.top + device.capsule.height, device.label);
    assert.equal(result.windowWidth, device.width, device.label);
  }
  for (const [width, columns] of [[320, 2], [767, 2], [768, 3], [1199, 3], [1200, 4], [1366, 4]]) {
    const { getNavigationLayout } = loadLayout({ getWindowInfo: () => ({ windowWidth: width, statusBarHeight: 20 }) });
    assert.equal(getNavigationLayout().contentColumns, columns, `width ${width}`);
  }
});

test('invalid, missing and throwing reads fall back to at least 103px and keep a zero status bar', () => {
  for (const [label, capsule] of invalidCapsules()) {
    const { getNavigationLayout } = loadLayout({
      getWindowInfo: () => ({ windowWidth: 320, statusBarHeight: 24 }),
      getMenuButtonBoundingClientRect: () => capsule,
    });
    const result = getNavigationLayout();
    assert.equal(result.statusBarHeight, 24, label);
    assert.equal(result.navHeight, 44, label);
    assert.ok(result.navSideWidth >= 103, `${label}: got ${result.navSideWidth}, must not fall back to 89.6`);
    assert.ok(320 - result.navSideWidth * 2 > 90, label);
  }
  for (const width of [320, 375, 393, 430]) {
    const { getNavigationLayout } = loadLayout({
      getWindowInfo: () => ({ windowWidth: width, statusBarHeight: 24 }),
      getMenuButtonBoundingClientRect: () => { throw Error('synthetic no capsule'); },
    });
    const result = getNavigationLayout();
    assert.ok(result.navSideWidth >= 103, `${width}: fallback ${result.navSideWidth}`);
    assert.equal(result.navHeight, 44);
    assert.equal(result.contentColumns, 2);
  }
  {
    const { getNavigationLayout } = loadLayout({
      getWindowInfo: () => ({ windowWidth: 320, statusBarHeight: 0 }),
      getMenuButtonBoundingClientRect: () => ({ left: 0, right: 0, width: 0, height: 0, top: 0 }),
    });
    const result = getNavigationLayout();
    assert.equal(result.statusBarHeight, 0);
    assert.equal(result.navHeight, 44);
    assert.ok(result.navSideWidth >= 103);
  }
  {
    const { getNavigationLayout } = loadLayout({
      getSystemInfoSync: () => ({ windowWidth: 320, statusBarHeight: 24 }),
      getMenuButtonBoundingClientRect: () => { throw Error('synthetic old SDK'); },
    });
    assert.equal(getNavigationLayout().statusBarHeight, 24);
    assert.ok(getNavigationLayout().navSideWidth >= 103);
  }
  {
    const { getNavigationLayout } = loadLayout({
      getWindowInfo: () => { throw Error('synthetic getWindowInfo failure'); },
      getSystemInfoSync: () => ({ windowWidth: 393, statusBarHeight: 54 }),
      getMenuButtonBoundingClientRect: () => { throw Error('synthetic no capsule'); },
    });
    const result = getNavigationLayout();
    assert.equal(result.windowWidth, 393);
    assert.equal(result.statusBarHeight, 54);
    assert.ok(result.navSideWidth >= 103);
  }
  {
    const { getNavigationLayout } = loadLayout({
      getWindowInfo: () => ({ windowWidth: 0, statusBarHeight: 24 }),
      getMenuButtonBoundingClientRect: () => ({ left: 225, right: 312, width: 87, height: 32, top: 28 }),
    });
    const result = getNavigationLayout();
    assert.equal(result.windowWidth, 375);
    assert.ok(result.navSideWidth >= 103);
    assert.equal(result.navHeight, 44, 'capsule must not be trusted without a valid window width');
  }
  {
    const { getNavigationLayout } = loadLayout({
      getWindowInfo: () => ({}),
      getSystemInfoSync: () => ({ windowWidth: 320, statusBarHeight: 24 }),
      getMenuButtonBoundingClientRect: () => { throw Error('synthetic no capsule'); },
    });
    const result = getNavigationLayout();
    assert.equal(result.windowWidth, 320);
    assert.equal(result.statusBarHeight, 24);
    assert.ok(result.navSideWidth >= 103);
  }
  {
    const { getNavigationLayout } = loadLayout({
      getWindowInfo: () => ({ windowWidth: 393 }),
      getSystemInfoSync: () => ({ windowWidth: 320, statusBarHeight: 54 }),
      getMenuButtonBoundingClientRect: () => { throw Error('synthetic no capsule'); },
    });
    const result = getNavigationLayout();
    assert.equal(result.windowWidth, 393);
    assert.equal(result.statusBarHeight, 54);
  }
  {
    const result = loadLayoutWithoutWx().getNavigationLayout();
    assert.equal(result.statusBarHeight, 20);
    assert.equal(result.windowWidth, 375);
    assert.equal(result.navHeight, 44);
    assert.ok(result.navSideWidth >= 103);
    assert.equal(result.contentColumns, 2);
  }
});

for (const name of FOCUS_PAGES) {
  test(`${name}: real onLoad applies helper pixels and resize recalculates them`, async () => {
    for (const device of [...DEVICES, ...EXTRA_CAPSULES]) {
      const state = makeState(device);
      const fixture = await enterFocusPage(name, state);
      fixture.__state = state;
      const expected = fixture.layout.getNavigationLayout();
      assert.equal(fixture.page.data.windowWidth, expected.windowWidth, device.label);
      assert.equal(fixture.page.data.statusBarHeight, expected.statusBarHeight, device.label);
      assert.equal(fixture.page.data.navHeight, expected.navHeight, device.label);
      assert.equal(fixture.page.data.navSideWidth, expected.navSideWidth, device.label);
      assertDisjoint(name, fixture);
      assertEllipsisContract(geometry(name, fixture).title, `${name} title`);
    }

    const state = makeState(DEVICES[2]);
    const fixture = await enterFocusPage(name, state);
    fixture.__state = state;
    for (const device of [DEVICES[3], DEVICES[0], DEVICES[1], DEVICES[2]]) {
      state.width = device.width;
      state.status = device.status;
      state.capsule = structuredClone(device.capsule);
      fixture.page.onResize();
      const expected = fixture.layout.getNavigationLayout();
      assert.equal(fixture.page.data.windowWidth, expected.windowWidth, `${name} resize ${device.label}`);
      assert.equal(fixture.page.data.statusBarHeight, expected.statusBarHeight, `${name} resize ${device.label}`);
      assert.equal(fixture.page.data.navHeight, expected.navHeight, `${name} resize ${device.label}`);
      assert.equal(fixture.page.data.navSideWidth, expected.navSideWidth, `${name} resize ${device.label}`);
      assertDisjoint(name, fixture);
    }
  });

  test(`${name}: missing and abnormal reads degrade after onResize without throwing`, async () => {
    const state = makeState(DEVICES[1]);
    const fixture = await enterFocusPage(name, state);
    fixture.__state = state;
    state.width = 320;
    state.status = 0;
    state.capsule = { left: 0, right: 0, width: 0, height: 0, top: 0 };
    assert.doesNotThrow(() => fixture.page.onResize());
    assert.equal(fixture.page.data.statusBarHeight, 0);
    assert.equal(fixture.page.data.navHeight, 44);
    assert.ok(fixture.page.data.navSideWidth >= 103, `${name}: 320 fallback ${fixture.page.data.navSideWidth}`);

    state.throwCapsule = true;
    assert.doesNotThrow(() => fixture.page.onResize());
    assert.equal(fixture.page.data.navHeight, 44);
    assert.ok(fixture.page.data.navSideWidth >= 103);
    state.throwCapsule = false;

    state.capsule = { left: 0, right: 0, width: 0, height: 0, top: 0 };
    fixture.page.onResize();
    assert.equal(fixture.page.data.navHeight, 44);
    assert.ok(fixture.page.data.navSideWidth >= 103);

    state.width = DEVICES[2].width;
    state.status = DEVICES[2].status;
    state.capsule = structuredClone(DEVICES[2].capsule);
    fixture.page.onResize();
    assertDisjoint(name, fixture);
  });

  test(`${name}: short titles fit and long CJK or unbroken text yields single-line ellipsis`, async () => {
    const state = makeState(DEVICES[0]);
    const fixture = await enterFocusPage(name, state);
    fixture.__state = state;
    const short = titleOf(name, fixture.page);
    assert.equal(short, DEFAULT_TITLES[name]);
    const shortGeometry = assertDisjoint(name, fixture);
    const shortNatural = Array.from(short).length * shortGeometry.titleFont;
    assert.ok(shortNatural <= shortGeometry.titleWidth + 0.001,
      `${name}: short title ${shortNatural}px needs <= ${shortGeometry.titleWidth}px`);

    if (name === 'appointment' || name === 'chat' || name === 'property') {
      let g;
      for (const text of ['栖山苑A栋十二层1203室南向精装三居室近地铁口', 'LONGHOUSENAMEWITHOUTANYBREAKPOINT1234567890']) {
        setLongTitle(name, fixture.page, text);
        for (const fontScale of [1, 2]) {
          g = assertDisjoint(name, fixture, fontScale);
          assert.ok(Array.from(text).length * g.titleFont > g.titleWidth,
            `${name}: long test title must exceed the actual shrunk box`);
          assertEllipsisContract(g.title, `${name} long title at font scale ${fontScale}`);
        }
        assert.ok(g.titleWidth > 0);
      }
      setLongTitle(name, fixture.page, short);
    }

    for (const fontScale of [1, 1.8]) {
      const g = assertDisjoint(name, fixture, fontScale);
      assert.ok(g.titleWidth > 0);
      assertEllipsisContract(g.title, `${name} title at font scale ${fontScale}`);
    }
  });

  test(`${name}: the original page bindings and back handler still exist`, async () => {
    const state = makeState(DEVICES[1]);
    const fixture = await enterFocusPage(name, state);
    const wxml = read(`miniprogram/pages/${name}/index.wxml`);
    for (const match of wxml.matchAll(/(?:bind|catch)(?::)?[a-zA-Z]+="([A-Za-z_$][\w$]*)"/g)) {
      assert.equal(typeof fixture.page[match[1]], 'function', `${name}: missing handler ${match[1]}`);
    }
    if (name !== 'unlock') {
      assert.match(wxml, /<button[^>]*bindtap="back"/, `${name}: back binding`);
      state.navigation.length = 0;
      fixture.page.back();
      assert.ok(state.navigation.length > 0, `${name}: back handler still navigates`);
    }
    if (name === 'chat' || name === 'property' || name === 'family') {
      assert.match(wxml, /<button[^>]*aria-label="返回"/, `${name}: existing accessible back label`);
    }
  });
}

test('appointment keeps the full house-name path, one refresh row and its original entries', () => {
  const page = read('miniprogram/pages/appointment/index.wxml');
  const js = read('miniprogram/pages/appointment/index.js');
  const css = read('miniprogram/pages/appointment/index.wxss');
  assert.match(page, /<view[^>]*class="house-name"[^>]*>[\s\S]*?\{\{title\}\}[\s\S]*?<\/view>/,
    'a visible, wrapping full-title line must stay outside the single-line nav title');
  const houseRule = cssRule(css, '.house-name');
  assert.match(String(houseRule['overflow-wrap']), /anywhere/);
  assert.match(page, /<text[^>]*>\{\{title\}\}/);
  assert.match(page, /data-id="\{\{slot\.slotId\}\}"[^>]*bindtap="book"/);
  assert.match(page, /bindtap="reissue"/);
  assert.match(page, /bindtap="cancel"/);

  const navClose = page.indexOf('</view>', page.indexOf('<view class="navigation"'));
  assert.ok(navClose > 0, 'appointment navigation closing tag');
  const refreshIndex = page.indexOf('class="refresh-row"');
  const houseIndex = page.indexOf('class="house-name"');
  const refreshRow = /<view class="refresh-row">[\s\S]*?<\/view>/.exec(page);
  assert.ok(refreshRow, '0.2.20 appointment page has an actual independent refresh row');
  assert.ok(refreshIndex > navClose, 'refresh sits below the navigation title');
  assert.ok(refreshIndex > houseIndex && houseIndex > navClose,
    'refresh follows the restored full house-name line below the title');
  assert.equal((page.match(/class="refresh-row"/g) || []).length, 1, 'one separate refresh row');
  assert.equal((page.match(/bindtap="refresh"/g) || []).length, 1, 'one refresh binding');
  assert.match(refreshRow[0], /<button[^>]*class="nav-refresh"[^>]*bindtap="refresh"[^>]*>刷新<\/button>/);
  assert.equal((js.match(/\brefresh\s*\(/g) || []).length, 1, 'one refresh handler definition');
  assert.match(js, /\brefresh\(\)\s*\{\s*return this\.load\(\);\s*\}/,
    '0.2.20 refresh reuses the original slot-loading path');
  const refreshRowRule = cssRule(css, '.refresh-row');
  assert.match(String(refreshRowRule.display), /flex/);
  assert.doesNotMatch(String(refreshRowRule.position || ''), /fixed|absolute/,
    'refresh row stays in normal flow below the title');

  const life = read('miniprogram/pages/life/index.js') + read('miniprogram/pages/life/index.wxml');
  const rental = read('miniprogram/pages/rental/index.js') + read('miniprogram/pages/rental/index.wxml');
  assert.match(life, /catchtap="bookHouse"/);
  assert.match(life, /\/pages\/appointment\/index\?houseId=/);
  assert.match(rental, /bindtap="openAppointment"/);
  assert.match(rental, /\/pages\/appointment\/index\?houseId=/);
  assert.match(life, /title=\$\{encodeURIComponent\(title\)\}/);
  assert.match(rental, /title=\$\{encodeURIComponent\(title\)\}/);
});

test('all 17 registered pages keep their route and navigation style; native routes stay native', () => {
  assert.deepEqual(APP.pages, EXPECTED_PAGES);
  assert.equal(APP.window.navigationStyle, 'custom');
  const custom = [];
  const native = [];
  for (const route of APP.pages) {
    const config = JSON.parse(read(`miniprogram/${route}.json`));
    const style = config.navigationStyle || APP.window.navigationStyle;
    (style === 'default' ? native : custom).push(route);
  }
  assert.deepEqual(native, NATIVE_PAGES);
  assert.equal(custom.length, 14);
  assert.deepEqual(custom, EXPECTED_PAGES.filter(route => !NATIVE_PAGES.includes(route)));
  for (const route of NATIVE_PAGES) {
    const config = JSON.parse(read(`miniprogram/${route}.json`));
    assert.equal(config.navigationStyle, 'default', `${route}: native route style changed`);
    assert.equal(read(`miniprogram/${route}.wxml`).includes('navSideWidth'), false, `${route}: no custom capsule math`);
  }
});

test('all 14 custom pages consume the shared pixel side reserve, including unchanged pages', () => {
  const customPages = [
    'home', 'life', 'unlock', 'messages', 'profile', 'rental', 'property', 'chat',
    'checkin', 'face-enroll', 'family', 'lock-password', 'resident-face', 'appointment',
  ];
  for (const name of customPages) {
    const markup = read(`miniprogram/pages/${name}/index.wxml`);
    assert.match(markup, /\{\{navSideWidth\}\}px/, `${name}: reserves the helper side width in px`);
    assert.match(markup, /\{\{nav(?:Height|RowHeight)\}\}px/, `${name}: consumes the helper nav height in px`);
    assert.doesNotMatch(markup, /\{\{navSideWidth\}\}rpx/, `${name}: px/rpx units must not be mixed`);
    const source = read(`miniprogram/pages/${name}/index.js`);
    assert.match(source, /onResize\s*\(/, `${name}: resize lifecycle is wired`);
    assert.match(source, /getNavigationLayout\s*\(/, `${name}: resize uses the real helper`);
  }
  const unchangedTitles = {
    messages: '.nav-title', profile: '.profile-nav .nav-title', checkin: '.checkin-nav .nav-title',
    'face-enroll': '.face-nav .nav-title', 'resident-face': '.navigation text', rental: '.nav-title',
  };
  for (const [name, titleSelector] of Object.entries(unchangedTitles)) {
    const css = read(`miniprogram/pages/${name}/index.wxss`);
    const rule = cssRule(css, titleSelector);
    assert.match(String(rule.overflow), /hidden/, `${name}: title overflow`);
    assert.match(String(rule['text-overflow']), /ellipsis/, `${name}: title ellipsis`);
    assert.match(String(rule['white-space']), /nowrap/, `${name}: title nowrap`);
  }
});

test('focus nav bars stay in normal flow and property tabs/buttons follow the measured bar', () => {
  for (const name of FOCUS_PAGES) {
    const css = read(`miniprogram/pages/${name}/index.wxss`);
    const container = cssRule(css, NAV_CONFIG[name].container);
    const title = cssRule(css, NAV_CONFIG[name].title);
    assert.doesNotMatch(String(container.position || ''), /fixed|absolute/, `${name}: nav bar must stay in flow`);
    assert.doesNotMatch(String(title.position || ''), /fixed|absolute/, `${name}: title must stay in flow`);
  }
  const propertyWxml = read('miniprogram/pages/property/index.wxml');
  const propertyCss = read('miniprogram/pages/property/index.wxss');
  assert.ok(propertyWxml.indexOf('class="navigation"') < propertyWxml.indexOf('class="section-tabs"'));
  assert.ok(propertyWxml.indexOf('class="section-tabs"') < propertyWxml.indexOf('class="page-body"'));
  for (const selector of ['.page-header', '.section-tabs', '.page-body']) {
    assert.doesNotMatch(String(cssRule(propertyCss, selector).position || ''), /fixed|absolute/,
      `property: ${selector} must remain below the measured navigation`);
  }
  assert.equal(cssRule(propertyCss, '.property-page')['padding-bottom'], 'env(safe-area-inset-bottom)',
    '0.2.19 property page keeps its original safe-area bottom padding');
  assert.doesNotMatch(propertyWxml, /bottom-action|add-device/,
    '0.2.19 property template has no legacy bottom action');
  assert.doesNotMatch(propertyCss, /bottom-action|add-device/,
    '0.2.19 property style has no legacy bottom action');
});

test('the original 809 resident-face capsule protection remains intact', () => {
  const capsule = { left: 225, right: 312, width: 87, top: 28, height: 32 };
  const { getNavigationLayout } = loadLayout({
    getWindowInfo: () => ({ windowWidth: 320, statusBarHeight: 20 }),
    getMenuButtonBoundingClientRect: () => capsule,
  });
  const layout = getNavigationLayout();
  assert.equal(layout.navHeight, 48);
  assert.equal(layout.navSideWidth, 103);
  assert.equal(layout.navSideWidth, 320 - capsule.left + 8);

  const markup = read('miniprogram/pages/resident-face/index.wxml');
  const navigation = markup.split('\n').find(line => line.includes('class="navigation"'));
  assert.ok(navigation);
  assert.match(navigation, /style="height:\{\{navHeight\}\}px;padding-right:\{\{navSideWidth\}\}px;"/);
  assert.match(navigation, /<button bindtap="back">返回<\/button>/);
  assert.match(navigation, /<text>本人刷脸通行<\/text>/);
  const css = read('miniprogram/pages/resident-face/index.wxss');
  assertEllipsisContract(cssRule(css, '.navigation text'), 'resident-face title');
  assert.match(String(cssRule(css, '.navigation')['overflow']), /hidden/);
  assert.match(String(cssRule(css, '.navigation button')['width']), /^auto$/);
  assert.match(String(cssRule(css, '.navigation button')['min-width']), /^96rpx$/);
});

test('320px and missing-read fallbacks never regress to the old 89.6px side reserve', () => {
  const { getNavigationLayout } = loadLayout({
    getWindowInfo: () => ({ windowWidth: 320, statusBarHeight: 24 }),
    getMenuButtonBoundingClientRect: () => ({ left: 0, right: 0, width: 0, height: 0, top: 0 }),
  });
  const result = getNavigationLayout();
  assert.notEqual(result.navSideWidth, 89.6);
  assert.equal(result.navSideWidth, 103);
  assert.ok(result.navSideWidth >= 103);
});

test.after(() => {
  // This is intentionally only a source/geometry audit: no WeChat renderer or
  // real device is available, so text measurement is an em-width estimate and
  // CSS flex is checked from declarations instead of computed style.
});
