const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { canShow } = require('../miniprogram/utils/qsy-panorama');
const { gesture, move } = require('../miniprogram/pages/panorama/viewer');

const room = { _id: 'sample', id: 'sample', community: '栖山苑', floor: '8楼',
  status: '空房', availableForRent: true, listingPublished: true };

test('reference needs a current exact-ID result within the eligible rental scope', () => {
  assert.equal(canShow(room, room.id), true);
  assert.equal(canShow({ ...room, status: '在租' }, room.id), true);
  for (const patch of [{ floor: 9 }, { id: 'other' }, { _id: 'other' }, { community: '其他' },
    { availableForRent: false }, { listingPublished: false }, { isTestPreset: true },
    { status: '已租' }, { status: '维修' }, { status: '暂用' }, { isPublic: true }]) {
    assert.equal(canShow({ ...room, ...patch }, room.id), false);
  }
  assert.equal(canShow(null, room.id), false);
});

test('rotation, pitch, pinch limits and switching touch counts', () => {
  const camera = { yaw: 0, pitch: 0, fov: 1 };
  const point = (clientX, clientY) => ({ clientX, clientY });
  const one = gesture([point(50, 50)]);
  assert.deepEqual(gesture([{ x: 50, y: 50 }]), one);
  assert.equal(gesture([{ x: 0, y: 0 }, { x: 3, y: 4 }]).span, 5);
  assert.equal(gesture([{}]), null);
  move(camera, one, gesture([point(10, 80)]), 100);
  assert.equal(camera.yaw, 0.4);
  assert.equal(camera.pitch, 0.3);
  const pinch = span => gesture([point(0, 0), point(span, 0)]);
  move(camera, one, pinch(10), 100);
  assert.equal(camera.fov, 1);
  move(camera, pinch(10), pinch(100), 100);
  assert.equal(camera.fov, 0.45);
  move(camera, pinch(100), pinch(10), 100);
  assert.equal(camera.fov, 1.95);
});

function fixture(getHouse = async () => room) {
  let page, timeout, now = 0, destroyed = 0;
  const callbacks = [], images = [], frames = [];
  const canvas = {
    createImage() {
      const image = { width: 2880, height: 1440 };
      images.push(image);
      return image;
    },
    requestAnimationFrame(fn) { frames.push(fn); return frames.length; },
    cancelAnimationFrame() {},
  };
  const selector = {
    in() { return this; }, select() { return this; }, fields() { return this; },
    exec(fn) { callbacks.push(() => fn([{ node: canvas, width: 360, height: 640 }])); },
  };
  const modules = {
    '../../services/api': { getHouse, isDemo: () => false },
    '../../utils/qsy-panorama': { canShow, source: 'synthetic-only' },
    './viewer': { createViewer: () => ({ draw() {}, destroy() { destroyed++; } }) },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../miniprogram/pages/panorama/index.js'), 'utf8'), {
    Page(config) { page = config; }, require: id => modules[id],
    wx: { createSelectorQuery: () => selector, getWindowInfo: () => ({ pixelRatio: 2 }) },
    Date: { now: () => now }, setTimeout(fn) { timeout = fn; return 1; }, clearTimeout() { timeout = null; },
  });
  page.setData = values => Object.assign(page.data, values);
  page.onLoad({ id: room.id });
  return { page, callbacks, images, frames, expire: () => timeout(), advance: ms => { now += ms; },
    destroyed: () => destroyed };
}

test('old selector and image callbacks cannot mount after retry or exit', async () => {
  const f = fixture();
  await f.page.load();
  await f.page.load();
  f.callbacks.shift()();
  assert.equal(f.images.length, 0);
  f.callbacks.shift()();
  const late = f.images[0].onload;
  f.page.onUnload();
  late();
  assert.equal(f.frames.length, 0);
});

test('timeout covers query, decode and first frame, retry releases viewer', async () => {
  const f = fixture();
  await f.page.load();
  f.expire();
  assert.equal(f.page.data.retryable, true);
  await f.page.load();
  f.callbacks.pop()();
  f.images[0].onload();
  f.advance(15001);
  f.frames.shift()();
  assert.equal(f.page.data.retryable, true);
  assert.equal(f.destroyed(), 1);
  await f.page.load();
  f.callbacks.pop()();
  f.images[1].onload();
  f.frames.shift()();
  assert.equal(f.page.data.message, '');
  f.page.toggle();
  assert.equal(f.page.data.rotating, true);
  f.page.resetView();
  assert.equal(f.page.data.rotating, false);
  f.page.onHide();
  f.frames.shift()();
  f.page.onUnload();
  assert.equal(f.destroyed(), 2);
});

test('direct entry rechecks visibility before mounting, including a missing room', async () => {
  const f = fixture(async () => null);
  await f.page.load();
  assert.equal(f.page.data.retryable, false);
  assert.equal(f.callbacks.length, 0);
});
