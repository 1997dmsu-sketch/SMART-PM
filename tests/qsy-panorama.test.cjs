const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { canShow } = require('../miniprogram/utils/qsy-panorama');
const { gesture, move } = require('../miniprogram/pages/panorama/viewer');

test('packaged WebP matches the white wall and balcony layout illustration', () => {
  const photo = require('../miniprogram/utils/qsy-panorama').source();
  const bytes = Buffer.from(photo, 'base64');
  assert.equal(require('node:crypto').createHash('sha256').update(bytes).digest('hex'),
    'd6fc6d26ace10a806dcaa2579ed90cf9219706e11d81c34e253e2f8beac5295c');
  // The illustration uses a lossy VP8 key frame, not the old VP8X container.
  assert.equal(bytes.toString('ascii', 8, 16), 'WEBPVP8 ');
  assert.equal(bytes.toString('hex', 23, 26), '9d012a');
  assert.equal(bytes.readUInt16LE(26) & 0x3fff, 2880);
  assert.equal(bytes.readUInt16LE(28) & 0x3fff, 1440);
});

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

function fixture(getHouse = async () => room, storage = {}) {
  let page, timeout, fallback, now = 0, destroyed = 0;
  const callbacks = [], images = [], frames = [];
  const canvas = {
    getContext() { return { getParameter: () => storage.limit || 4096 }; },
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
    '../../assets/qsy-compatible': 'jpeg-only',
    '../../services/api': { getHouse, isDemo: () => false },
    '../../utils/qsy-panorama': { canShow, source: () => 'synthetic-only' },
    './viewer': { createViewer: () => ({ draw() {}, destroy() { destroyed++; } }) },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../miniprogram/pages/panorama/index.js'), 'utf8'), {
    Page(config) { page = config; }, require: id => modules[id],
    wx: { ...storage, getWindowInfo: () => ({ pixelRatio: 2 }) },
    Date: { now: () => now }, setTimeout(fn, ms) {
      if (ms === 15000) { timeout = fn; return 1; }
      fallback = fn; return 2;
    }, clearTimeout(id) { if (id === 1) timeout = null; if (id === 2) fallback = null; },
  });
  page.createSelectorQuery = () => selector;
  page.setData = values => Object.assign(page.data, values);
  page.onLoad({ id: room.id });
  return { page, callbacks, images, frames, expire: () => timeout(), fallback: () => fallback(), advance: ms => { now += ms; },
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
  f.advance(15001);
  f.images[0].onload();
  assert.equal(f.page.data.retryable, true);
  assert.equal(f.destroyed(), 1);
  await f.page.load();
  f.callbacks.pop()();
  f.images[1].onload();
  assert.equal(f.frames.length, 0);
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

test('temporary WebP is cleaned on fallback, success and unload, stale errors are ignored', async () => {
  const files = new Set();
  const f = fixture(undefined, {
    env: { USER_DATA_PATH: 'mock' },
    getFileSystemManager: () => ({
      writeFileSync(file) { files.add(file); },
      unlinkSync(file) { files.delete(file); },
    }),
  });
  for (const outcome of ['fallback', 'success', 'unload']) {
    await f.page.load();
    f.callbacks.shift()();
    const image = f.images.at(-1);
    assert.equal(files.has(image.src), true);
    const fallback = image.onerror;
    if (outcome === 'fallback') {
      fallback();
      assert.equal(image.src, 'data:image/webp;base64,synthetic-only');
      image.onerror();
      const reduced = f.images.at(-1);
      assert.notEqual(reduced, image);
      reduced.onerror();
      assert.equal(reduced.src, 'data:image/jpeg;base64,jpeg-only');
      reduced.onerror();
      assert.equal(f.page.data.retryable, true);
      assert.match(f.page.data.message, /解码/);
    } else if (outcome === 'success') {
      image.onload();
    } else {
      f.page.onUnload();
      const src = image.src;
      fallback();
      assert.equal(image.src, src);
    }
    assert.equal(files.size, 0);
  }
});

test('the compatibility copy is the verified 2048x1024 JPEG', () => {
  const bytes = Buffer.from(require('../miniprogram/assets/qsy-compatible'), 'base64');
  assert.equal(require('node:crypto').createHash('sha256').update(bytes).digest('hex'),
    'dbc4a9ab721e91f35890202254ee1920d0718eed89b3ddaa0d0849d202102e31');
});

test('small textures, stalled WebP and bad dimensions use the same reference in JPEG', async () => {
  for (const cause of ['small', 'stall', 'bad']) {
    const f = fixture(undefined, { limit: cause === 'small' ? 2048 : 4096 });
    await f.page.load();
    f.callbacks.shift()();
    const late = f.images[0].onload;
    if (cause === 'stall') f.fallback();
    if (cause === 'bad') { f.images[0].width = 0; late(); }
    const jpeg = f.images.at(-1);
    assert.equal(jpeg.src, 'data:image/jpeg;base64,jpeg-only');
    if (cause !== 'small') { late(); assert.notEqual(f.page.data.message, ''); }
    jpeg.width = 2048;
    jpeg.height = 1024;
    jpeg.onload();
    assert.equal(f.page.data.message, '');
    f.page.onUnload();
    assert.equal(f.destroyed(), 1);
  }
});

test('query failure does not attempt a local fallback', async () => {
  const f = fixture(async () => { throw Error('internal'); });
  await f.page.load();
  assert.match(f.page.data.message, /房源查询/);
  assert.equal(f.images.length, 0);
});
