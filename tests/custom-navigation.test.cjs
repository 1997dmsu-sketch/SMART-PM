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

function cssRule(css, selector) {
  let found = null;
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(',').map(item => item.trim());
    if (selectors.includes(selector)) found = parseDeclarations(match[2]);
  }
  assert.ok(found, `missing actual WXSS rule: ${selector}`);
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

test('appointment keeps the full house-name access path and both existing entries', () => {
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
  assert.doesNotMatch(page, /刷新|refresh/i, 'the baseline page has no refresh control');
  assert.equal(/refresh(?:Command|Nav|Layout)?\s*\(/.test(js), false, 'no refresh branch was added');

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
  assert.match(String(cssRule(propertyCss, '.property-page')['padding-bottom']), /148rpx/,
    'property bottom action keeps the original body clearance');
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
