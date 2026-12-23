'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const LIMIT = 200 * 1024;
const SOURCE = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/resident-face/index.js'), 'utf8');
const WXML = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/resident-face/index.wxml'), 'utf8');
const WXSS = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/resident-face/index.wxss'), 'utf8');
const PHOTO_FAILED_TEXT = '照片自动处理未完成，请重新选择清晰正脸照片。';
const UNKNOWN_TEXT = '照片或任务结果待核，请查询状态或联系物业；不会自动重发。';

const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the independent network guard');
const guardBaseline = guard.assertLoadTimeClean();
test.after(() => guard.assertNoViolations(guardBaseline, 'resident face photo tests are pure synthetic'));

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function safeFace(extra = {}) {
  const now = Date.now();
  return { taskId: 'face_one', status: 'AWAITING_UPLOAD', validFrom: now - 60000, validTo: now + 86400000,
    expiresAt: now + 600000, dailyHours: '24x7', revocationRequested: false, ...extra };
}
function loadPage(api, wx, state) {
  let definition;
  const filename = path.join(ROOT, 'miniprogram/pages/resident-face/index.js');
  const module = { exports: {} };
  const load = vm.runInThisContext(`(function(require,module,exports,Page,wx){\n${SOURCE}\n})`, { filename });
  load(id => {
    if (id === '../../services/api') return api;
    if (id === '../../utils/layout') return { getNavigationLayout: () => ({}) };
    if (id === '../../utils/require-login') {
      return { requireLogin: async () => true, canActNow: (target, epoch) => target.getLoginEpoch() === epoch && target.isAuthenticated() };
    }
    throw new Error(`Unexpected import: ${id}`);
  }, module, module.exports, value => { definition = value; }, wx);
  const page = Object.assign({}, definition);
  page.data = structuredClone(definition.data);
  page.setData = function setData(patch) {
    state.setDataLog.push(JSON.parse(JSON.stringify(patch)));
    Object.assign(this.data, patch);
  };
  return page;
}

function createWorld(options = {}) {
  const state = {
    epoch: 1, authenticated: true, residentAccess: true, faceEnabled: true,
    events: [], setDataLog: [], uploads: [], uploadCompliance: [], creates: [], checks: [], cancels: [],
    files: new Map(), encodes: [], encodesUsed: 0, encodeSequence: 0, encodeAttempts: [], hooks: {},
    selectionPath: 'wxfile://synthetic-picked.jpg', task: safeFace(options.task),
    canvasCreated: 0, selectorUsed: false, selectorIn: null,
    disableOffscreen: options.disableOffscreen === true, uploadError: null, checkTask: null
  };
  const canvasState = { width: 1, height: 1, draws: [], fills: [], clears: 0, matrix: [1, 0, 0, 1, 0, 0] };
  state.canvas = canvasState;
  const record = (name, value) => { state.events.push([name, value]); };
  function addFile(filePath, file) {
    state.files.set(filePath, { type: 'jpeg', width: 1024, height: 1280, orientation: 'up', size: 1024,
      magic: '/9j/4A==', readFail: false, infoFail: false, sizeFail: false, decodeFail: false, ...file });
    return filePath;
  }
  const context = {
    fillStyle: '',
    save() {},
    restore() {},
    setTransform(a, b, c, d, e, f) { canvasState.matrix = [a, b, c, d, e, f]; },
    fillRect(x, y, width, height) { canvasState.fills.push({ x, y, width, height, fillStyle: this.fillStyle }); },
    clearRect() { canvasState.clears += 1; },
    drawImage(image, x, y, width, height) {
      canvasState.draws.push({ image, x, y, width, height, matrix: Array.from(canvasState.matrix),
        imageWidth: image.width, imageHeight: image.height });
    }
  };
  const canvas = {
    get width() { return canvasState.width; },
    set width(value) { canvasState.width = value; },
    get height() { return canvasState.height; },
    set height(value) { canvasState.height = value; },
    getContext() { return context; },
    createImage() {
      let src = '';
      const image = { width: 0, height: 0, onload: null, onerror: null,
        get src() { return src; },
        set src(value) {
          src = value;
          const file = state.files.get(value);
          if (!file || file.decodeFail) {
            queueMicrotask(() => { if (image.onerror) image.onerror({ errMsg: 'synthetic decode failure' }); });
            return;
          }
          image.width = file.width;
          image.height = file.height;
          queueMicrotask(() => { if (image.onload) image.onload(); });
        } };
      return image;
    }
  };
  function runEncode(arg) {
    const index = state.encodesUsed;
    state.encodesUsed += 1;
    const plan = state.encodes[index] || {};
    const type = plan.type || 'jpeg';
    const filePath = `wxfile://canvas-${++state.encodeSequence}.jpg`;
    const size = plan.size === undefined ? 64 * 1024 : plan.size;
    addFile(filePath, { type, width: plan.width || canvasState.width, height: plan.height || canvasState.height, size,
      magic: plan.magic !== undefined ? plan.magic : (type === 'jpeg' || type === 'jpg' ? '/9j/4A==' : 'iVBORw0K'),
      readFail: plan.readFail === true, infoFail: plan.infoFail === true });
    state.encodeAttempts.push({ path: filePath, quality: arg.quality, width: canvasState.width, height: canvasState.height,
      size, type });
    record('encode:done', { path: filePath, width: plan.width || canvasState.width, height: plan.height || canvasState.height, size, quality: arg.quality });
    arg.success({ tempFilePath: filePath });
  }
  const fileSystem = {
    readFile(arg) {
      record('readFile', arg.filePath);
      const file = state.files.get(arg.filePath);
      if (!file || file.readFail) { arg.fail({ errMsg: 'synthetic read failure' }); return; }
      arg.success({ data: file.magic });
    },
    unlink(arg) {
      record('unlink', arg.filePath);
      state.files.delete(arg.filePath);
      arg.success({});
    }
  };
  const wx = {
    chooseMedia(arg) {
      record('pick');
      if (state.hooks.chooseMedia) { state.hooks.chooseMedia(arg); return; }
      arg.success({ tempFiles: [{ tempFilePath: state.selectionPath }] });
    },
    getImageInfo(arg) {
      record('imageInfo', arg.src);
      if (state.hooks.getImageInfo) { state.hooks.getImageInfo(arg); return; }
      const file = state.files.get(arg.src);
      if (!file || file.infoFail) { arg.fail({ errMsg: 'synthetic getImageInfo failure' }); return; }
      arg.success({ type: file.type, width: file.width, height: file.height, orientation: file.orientation });
    },
    getFileInfo(arg) {
      record('fileInfo', arg.filePath);
      if (state.hooks.getFileInfo) { state.hooks.getFileInfo(arg); return; }
      const file = state.files.get(arg.filePath);
      if (!file || file.sizeFail) { arg.fail({ errMsg: 'synthetic getFileInfo failure' }); return; }
      arg.success({ size: file.size });
    },
    getFileSystemManager() { return fileSystem; },
    createOffscreenCanvas() {
      state.canvasCreated += 1;
      record('canvas:create');
      return state.disableOffscreen ? undefined : canvas;
    },
    createSelectorQuery() {
      state.selectorUsed = true;
      const query = {
        in(instance) { state.selectorIn = instance; return query; },
        select() {
          return { fields() { return { exec(callback) { callback([{ node: canvas }]); } }; } };
        }
      };
      return query;
    },
    canvasToTempFilePath(arg) {
      state.events.push(['encode', { quality: arg.quality, width: canvasState.width, height: canvasState.height }]);
      if (state.hooks.canvasToTempFilePath) { state.hooks.canvasToTempFilePath(arg, () => runEncode(arg)); return; }
      runEncode(arg);
    },
    removeSavedFile(arg) { arg.fail({ errMsg: 'synthetic removeSavedFile unsupported' }); }
  };
  const api = {
    getLoginEpoch: () => state.epoch,
    isAuthenticated: () => state.authenticated,
    residentAccessEnabled: () => state.residentAccess,
    residentFaceEnabled: () => state.faceEnabled,
    getAccessOverview: async () => {
      record('overview');
      return { locks: [{ id: 'gate', deviceId: 'gate', platform: 'hikvision', houseId: 'public', canEnrollFace: true, name: '合成大门' }] };
    },
    prepareResidentFace: async () => { record('prepare'); return safeFace(state.task); },
    cancelResidentFacePreparation: taskId => { record('cancel', taskId); state.cancels.push(taskId); },
    getResidentFaceTask: async (...args) => {
      record('check');
      state.checks.push(args);
      if (state.hooks.getTask) return state.hooks.getTask(...args);
      return state.checkTask ? safeFace(state.checkTask) : safeFace(state.task);
    },
    uploadResidentFace: async input => {
      record('upload', input.taskId);
      state.uploads.push(input);
      const file = state.files.get(input.filePath);
      state.uploadCompliance.push(file ? { type: file.type, size: file.size, width: file.width, height: file.height } : null);
      if (state.hooks.upload) return state.hooks.upload(input);
      if (state.uploadError) throw state.uploadError;
      return 'cloud://synthetic-bucket/resident-face/portrait.jpg';
    },
    createResidentFaceTask: async input => {
      record('create', input.taskId);
      state.creates.push(input);
      if (state.hooks.create) return state.hooks.create(input);
      return safeFace({ ...state.task, status: 'QUEUED' });
    }
  };
  const page = loadPage(api, wx, state);
  async function ready() {
    await page.onLoad({ id: 'gate' });
    page.onConsent({ detail: { value: ['own-face'] } });
  }
  function clearEvents() { state.events.length = 0; }
  return { state, page, api, wx, canvas, addFile, ready, clearEvents, record };
}

test('small JPEG up to and including 200 KiB uploads the original without recompression', async () => {
  for (const [type, size] of [['jpeg', 1], ['jpeg', LIMIT], ['jpg', 1024]]) {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type, size, width: 1024, height: 1280 });
    await w.ready();
    w.clearEvents();
    await w.page.upload();
    assert.equal(w.state.uploads.length, 1, `${type}/${size}`);
    assert.equal(w.state.uploads[0].filePath, w.state.selectionPath, `${type}/${size} must not be recompressed`);
    assert.equal(w.state.uploads[0].taskId, 'face_one');
    assert.deepEqual(Object.keys(w.state.uploads[0]).sort(), ['filePath', 'taskId']);
    assert.equal(w.state.encodesUsed, 0);
    assert.equal(w.state.canvasCreated, 0);
    assert.equal(w.state.events.some(event => event[0] === 'encode'), false);
    assert.ok(w.state.files.has(w.state.selectionPath), 'the original chosen photo is never removed');
    assert.equal(w.state.uploadCompliance[0].type, type);
    assert.equal(w.state.uploadCompliance[0].size, size);
    assert.equal(w.state.creates.length, 1);
    assert.deepEqual(Object.keys(w.state.creates[0]).sort(), ['consent', 'fileId', 'taskId']);
    assert.equal(w.state.creates[0].consent, true);
    assert.equal(w.state.creates[0].fileId, 'cloud://synthetic-bucket/resident-face/portrait.jpg');
    assert.equal(w.page.data.consent, false);
    assert.equal(w.page.data.busy, false);
  }
});

test('large JPEG retries through the quality and long-edge ladder and uploads only the verified output', async () => {
  const w = createWorld();
  w.addFile('wxfile://large.jpg', { type: 'jpeg', size: LIMIT + 1, width: 3000, height: 4000 });
  w.state.selectionPath = 'wxfile://large.jpg';
  w.state.encodes = [{ size: LIMIT + 1 }, { size: 260 * 1024 }, { size: 230 * 1024 }, { size: 150 * 1024 }];
  await w.ready();
  w.clearEvents();
  await w.page.upload();
  assert.equal(w.state.encodesUsed, 4);
  assert.deepEqual(w.state.encodeAttempts.map(attempt => attempt.quality), [0.82, 0.66, 0.7, 0.54]);
  assert.deepEqual(w.state.encodeAttempts.map(attempt => [attempt.width, attempt.height]),
    [[960, 1280], [960, 1280], [768, 1024], [768, 1024]]);
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.uploads[0].filePath, 'wxfile://canvas-4.jpg');
  assert.notEqual(w.state.uploads[0].filePath, w.state.selectionPath);
  assert.deepEqual(w.state.uploadCompliance[0], { type: 'jpeg', size: 150 * 1024, width: 768, height: 1024 });
  assert.equal(w.state.checks.length, 1);
  assert.ok(w.state.files.has('wxfile://large.jpg'), 'the original photo is not deleted');
  for (let index = 1; index <= 4; index += 1) {
    assert.equal(w.state.files.has(`wxfile://canvas-${index}.jpg`), false, `generated intermediate ${index} must be cleaned`);
  }
  assert.equal(w.state.events.filter(event => event[0] === 'unlink').length, 4);
  assert.equal(w.state.creates.length, 1);
  assert.equal(w.page.data.busy, false);
  assert.equal(w.page.data.canUpload, false, 'QUEUED task consumes the upload capability');
});

test('small PNG still converts through a white-filled 2D canvas with the full source aspect ratio', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'png', size: 50 * 1024, width: 1200, height: 2400, magic: 'iVBORw0K' });
  w.state.encodes = [{ size: 90 * 1024 }];
  await w.ready();
  w.clearEvents();
  await w.page.upload();
  assert.equal(w.state.encodesUsed, 1);
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.uploads[0].filePath, 'wxfile://canvas-1.jpg');
  assert.equal(w.state.uploadCompliance[0].type, 'jpeg');
  assert.equal(w.state.encodeAttempts[0].width, 640);
  assert.equal(w.state.encodeAttempts[0].height, 1280);
  assert.ok(w.state.canvas.fills.some(fill => fill.fillStyle === '#ffffff' && fill.width === 640 && fill.height === 1280));
  const draw = w.state.canvas.draws[0];
  assert.equal(draw.width, 1200, 'must not crop the source width');
  assert.equal(draw.height, 2400, 'must not crop the source height');
  assert.ok(Math.abs(draw.matrix[0] - draw.matrix[3]) < 1e-9, 'uniform scaling keeps the aspect ratio');
  assert.ok(Math.abs(draw.matrix[0] * 1200 - 640) < 1e-6 && Math.abs(draw.matrix[3] * 2400 - 1280) < 1e-6);
  assert.ok(w.state.files.has(w.state.selectionPath));
  assert.equal(w.state.files.has('wxfile://canvas-1.jpg'), false);
});

test('EXIF rotation keeps a portrait result without stretching or cropping', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: LIMIT + 1, width: 4000, height: 3000, orientation: 'right' });
  w.state.encodes = [{ size: 100 * 1024 }];
  await w.ready();
  w.clearEvents();
  await w.page.upload();
  assert.equal(w.state.encodesUsed, 1);
  assert.equal(w.state.encodeAttempts[0].width, 960);
  assert.equal(w.state.encodeAttempts[0].height, 1280);
  assert.ok(w.state.encodeAttempts[0].height > w.state.encodeAttempts[0].width, 'portrait orientation is preserved');
  const draw = w.state.canvas.draws[0];
  assert.deepEqual([draw.width, draw.height], [4000, 3000]);
  assert.deepEqual(draw.matrix, [0, 0.32, -0.32, 0, 960, 0]);
  assert.equal(w.state.uploads.length, 1);
});

test('oversize output, non-JPEG output and malformed/read-failed photos never upload', async () => {
  {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: LIMIT + 1, width: 2000, height: 3000 });
    w.state.encodes = Array.from({ length: 20 }, () => ({ size: LIMIT + 1 }));
    await w.ready();
    w.clearEvents();
    await w.page.upload();
    assert.equal(w.state.encodesUsed, 7, 'the retry ladder is bounded');
    assert.equal(w.state.uploads.length, 0);
    assert.equal(w.state.checks.length, 0);
    assert.equal(w.page.data.error, PHOTO_FAILED_TEXT);
    assert.equal(w.page.data.busy, false);
    assert.equal(w.page.data.photoBusy, false);
    assert.equal(w.page.data.canUpload, true);
    assert.equal(w.page.data.consent, false);
    assert.ok(w.state.files.has(w.state.selectionPath));
    for (let index = 1; index <= 7; index += 1) assert.equal(w.state.files.has(`wxfile://canvas-${index}.jpg`), false);
    assert.equal(w.state.events.filter(event => event[0] === 'unlink').length, 7);
    assert.doesNotMatch(w.page.data.error, /200|KiB|KB|JPEG|wxfile|canvas-|\.jpg/i);
  }
  {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: LIMIT + 1, width: 2000, height: 3000 });
    w.state.encodes = Array.from({ length: 20 }, () => ({ size: 100 * 1024, type: 'png', magic: 'iVBORw0K' }));
    await w.ready();
    await w.page.upload();
    assert.equal(w.state.encodesUsed, 7);
    assert.equal(w.state.uploads.length, 0);
    assert.equal(w.page.data.error, PHOTO_FAILED_TEXT);
  }
  for (const failure of [{ infoFail: true }, { sizeFail: true }]) {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 50 * 1024, width: 1000, height: 1500, ...failure });
    await w.ready();
    await w.page.upload();
    assert.equal(w.state.uploads.length, 0, JSON.stringify(failure));
    assert.equal(w.page.data.error, PHOTO_FAILED_TEXT);
    assert.equal(w.page.data.busy, false);
    assert.doesNotMatch(w.page.data.error, /wxfile|synthetic|\/|\.jpg/i);
  }
  {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: LIMIT + 1, width: 1000, height: 1500, decodeFail: true });
    await w.ready();
    await w.page.upload();
    assert.equal(w.state.uploads.length, 0);
    assert.equal(w.page.data.error, PHOTO_FAILED_TEXT);
    assert.equal(w.page.data.busy, false);
  }
  {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500, magic: 'iVBORw0K' });
    await w.ready();
    await w.page.upload();
    assert.equal(w.state.uploads.length, 0);
    assert.equal(w.state.encodesUsed, 0, 'a fake JPEG header must not enter the canvas pipeline as a compliant photo');
    assert.equal(w.page.data.error, PHOTO_FAILED_TEXT);
  }
  {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: LIMIT + 1, width: 1000, height: 1500 });
    w.state.encodes = Array.from({ length: 20 }, () => ({ size: 80 * 1024, type: 'jpeg', magic: 'iVBORw0K' }));
    await w.ready();
    await w.page.upload();
    assert.equal(w.state.encodesUsed, 7);
    assert.equal(w.state.uploads.length, 0);
    assert.equal(w.page.data.error, PHOTO_FAILED_TEXT);
  }
});

test('a canvas export that reuses the original path is rejected and the original is never deleted', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: LIMIT + 1, width: 2000, height: 3000 });
  w.state.hooks.canvasToTempFilePath = arg => arg.success({ tempFilePath: w.state.selectionPath });
  await w.ready();
  await w.page.upload();
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.encodesUsed, 0);
  assert.equal(w.page.data.error, PHOTO_FAILED_TEXT);
  assert.ok(w.state.files.has(w.state.selectionPath), 'a reused original path must never be unlinked');
  assert.equal(w.state.events.filter(event => event[0] === 'unlink').length, 0);
  assert.equal(w.page.data.busy, false);
});

test('a synchronous wx exception is contained and the photo can be selected again', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  await w.ready();
  w.state.hooks.getImageInfo = () => { throw new Error('SYNTHETIC_RAW_ERROR /private/path 999999'); };
  await w.page.upload();
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.page.data.error, PHOTO_FAILED_TEXT);
  assert.equal(w.page.data.busy, false);
  assert.equal(w.page.data.canUpload, true);
  delete w.state.hooks.getImageInfo;
  w.page.onConsent({ detail: { value: ['own-face'] } });
  await w.page.upload();
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.uploads[0].filePath, w.state.selectionPath);
});

test('picker cancel restores the page silently and a later reselect can upload', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  await w.ready();
  w.state.hooks.chooseMedia = arg => arg.fail({ errMsg: 'chooseMedia:fail cancel' });
  await w.page.upload();
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.encodesUsed, 0);
  assert.equal(w.page.data.error, '');
  assert.equal(w.page.data.busy, false);
  assert.equal(w.page.data.photoBusy, false);
  assert.equal(w.page.data.canUpload, true);
  assert.equal(w.page.data.enabled, true);
  delete w.state.hooks.chooseMedia;
  w.page.onConsent({ detail: { value: ['own-face'] } });
  await w.page.upload();
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.page.data.consent, false);
});

test('picker permission failure gives a fixed reselect prompt and no native error or path', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  await w.ready();
  w.state.hooks.chooseMedia = arg => arg.fail({ errMsg: 'chooseMedia:fail auth deny /private/secret/path 200KB' });
  await w.page.upload();
  assert.equal(w.state.uploads.length, 0);
  assert.match(w.page.data.error, /重新选择/);
  assert.match(w.page.data.error, /权限/);
  assert.doesNotMatch(w.page.data.error, /auth deny|private|secret|200|KB|chooseMedia/i);
  assert.equal(w.page.data.busy, false);
  assert.equal(w.page.data.canUpload, true);
  delete w.state.hooks.chooseMedia;
  w.page.onConsent({ detail: { value: ['own-face'] } });
  await w.page.upload();
  assert.equal(w.state.uploads.length, 1);
});

test('hiding the page while the canvas export is pending cancels upload and cleans the generated file', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: LIMIT + 1, width: 2000, height: 3000 });
  w.state.encodes = [{ size: 80 * 1024 }];
  const started = deferred(), release = deferred();
  w.state.hooks.canvasToTempFilePath = (arg, continueEncode) => {
    started.resolve();
    release.promise.then(() => continueEncode());
  };
  await w.ready();
  w.clearEvents();
  const running = w.page.upload();
  await started.promise;
  assert.equal(w.page.data.busy, true);
  assert.equal(w.page.data.photoBusy, true, 'processing feedback is visible while the export is pending');
  w.page.onHide();
  assert.equal(w.page.data.busy, false);
  assert.equal(w.page.data.photoBusy, false);
  assert.equal(w.page.data.canUpload, false);
  release.resolve();
  await running;
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.checks.length, 0);
  assert.equal(w.state.encodesUsed, 1);
  assert.equal(w.state.files.has('wxfile://canvas-1.jpg'), false);
  assert.ok(w.state.events.some(event => event[0] === 'unlink' && event[1] === 'wxfile://canvas-1.jpg'));
  assert.ok(w.state.cancels.includes('face_one'));
});

test('account switch while processing cancels upload and clears the busy state', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: LIMIT + 1, width: 2000, height: 3000 });
  w.state.encodes = [{ size: 80 * 1024 }];
  const started = deferred(), release = deferred();
  w.state.hooks.getImageInfo = arg => {
    started.resolve();
    release.promise.then(() => arg.success({ type: 'jpeg', width: 2000, height: 3000, orientation: 'up' }));
  };
  await w.ready();
  const running = w.page.upload();
  await started.promise;
  w.state.epoch += 1;
  release.resolve();
  await running;
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.checks.length, 0);
  assert.equal(w.page.data.busy, false);
  assert.equal(w.page.data.photoBusy, false);
  assert.equal(w.page.data.consent, false);
});

test('unchecking consent during processing prevents the task recheck and upload and cleans up', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: LIMIT + 1, width: 2000, height: 3000 });
  w.state.encodes = [{ size: 80 * 1024 }];
  const started = deferred(), release = deferred();
  w.state.hooks.getImageInfo = arg => {
    started.resolve();
    release.promise.then(() => arg.success({ type: 'jpeg', width: 2000, height: 3000, orientation: 'up' }));
  };
  await w.ready();
  const running = w.page.upload();
  await started.promise;
  w.page.onConsent({ detail: { value: [] } });
  release.resolve();
  await running;
  assert.equal(w.state.checks.length, 0);
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.encodesUsed, 1);
  assert.equal(w.state.files.has('wxfile://canvas-1.jpg'), false);
  assert.equal(w.page.data.error, '');
  assert.equal(w.page.data.busy, false);
  assert.equal(w.page.data.photoBusy, false);
  assert.equal(w.page.data.canUpload, true);
});

test('a same-task recheck returning invalid, expired, revoked or a different task prevents any upload', async () => {
  const variants = [
    { label: 'invalidated', checkTask: { status: 'INVALIDATED' } },
    { label: 'expired', checkTask: { status: 'EXPIRED' } },
    { label: 'revocation requested', checkTask: { status: 'AWAITING_UPLOAD', revocationRequested: true } },
    { label: 'different task', checkTask: { status: 'AWAITING_UPLOAD', taskId: 'face_other' } }
  ];
  for (const variant of variants) {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    w.state.checkTask = variant.checkTask;
    await w.ready();
    w.clearEvents();
    await w.page.upload();
    assert.equal(w.state.uploads.length, 0, variant.label);
    assert.equal(w.state.creates.length, 0, variant.label);
    assert.ok(w.state.cancels.includes('face_one'), variant.label);
    assert.match(w.page.data.error, /登记状态已变化/, variant.label);
    assert.equal(w.page.data.canUpload, false, variant.label);
    assert.equal(w.page.data.busy, false, variant.label);
    assert.equal(w.page.data.consent, false, variant.label);
    assert.equal(w.state.checks.length, 1, variant.label);
    assert.deepEqual(w.state.checks[0], ['face_one', 'gate', ''], variant.label);
  }
});

test('success follows pick, local processing, same-task recheck, upload, then one create', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: LIMIT + 1, width: 2000, height: 3000 });
  w.state.encodes = [{ size: 90 * 1024 }];
  await w.ready();
  w.clearEvents();
  await Promise.all([w.page.upload(), w.page.upload()]);
  const sequence = w.state.events.map(event => event[0]);
  assert.equal(sequence.filter(name => name === 'pick').length, 1);
  assert.equal(sequence.filter(name => name === 'encode').length, 1);
  assert.equal(w.state.checks.length, 1);
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.creates.length, 1);
  assert.ok(sequence.indexOf('pick') < sequence.lastIndexOf('encode'));
  assert.ok(sequence.lastIndexOf('encode') < sequence.indexOf('check'));
  assert.ok(sequence.indexOf('check') < sequence.indexOf('upload'));
  assert.ok(sequence.indexOf('upload') < sequence.indexOf('create'));
  assert.deepEqual(w.state.checks[0], ['face_one', 'gate', '']);
  assert.equal(w.state.creates[0].consent, true);
  assert.equal(w.state.creates[0].taskId, 'face_one');
  assert.equal(w.state.creates[0].fileId, 'cloud://synthetic-bucket/resident-face/portrait.jpg');
  assert.equal(w.page.data.busy, false);
  assert.equal(w.page.data.consent, false);
  assert.equal(w.page.data.taskId, 'face_one');
  assert.equal(w.page.data.canUpload, false);
});

test('a second tap while the upload is pending never sends another upload or create', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  const started = deferred(), release = deferred();
  w.state.hooks.upload = async () => { started.resolve(); await release.promise; return 'cloud://synthetic-bucket/resident-face/portrait.jpg'; };
  await w.ready();
  const first = w.page.upload();
  await started.promise;
  await w.page.upload();
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.creates.length, 0);
  release.resolve();
  await first;
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.creates.length, 1);
});

test('an unknown upload or create result is shown as pending and never auto-resubmitted', async () => {
  {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    w.state.uploadError = new Error('SYNTHETIC_RAW_ERROR /private/path 999999 bytes');
    await w.ready();
    await w.page.upload();
    assert.equal(w.state.uploads.length, 1);
    assert.equal(w.state.creates.length, 0);
    assert.equal(w.page.data.error, UNKNOWN_TEXT);
    assert.equal(w.page.data.canUpload, false);
    assert.equal(w.page.data.busy, false);
    assert.doesNotMatch(w.page.data.error, /SYNTHETIC|private|999999/);
    w.page.onConsent({ detail: { value: ['own-face'] } });
    await w.page.upload();
    assert.equal(w.state.uploads.length, 1, 'the consumed capability disables any retry');
    assert.equal(w.state.creates.length, 0);
  }
  {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    w.state.hooks.create = async () => { throw new Error('SYNTHETIC_CREATE_FAILURE'); };
    await w.ready();
    await w.page.upload();
    assert.equal(w.state.uploads.length, 1);
    assert.equal(w.state.creates.length, 1);
    assert.equal(w.page.data.error, UNKNOWN_TEXT);
    assert.equal(w.page.data.canUpload, false);
    w.page.onConsent({ detail: { value: ['own-face'] } });
    await w.page.upload();
    assert.equal(w.state.uploads.length, 1);
    assert.equal(w.state.creates.length, 1);
  }
});

test('a selector-query 2D canvas fallback works in synthetic WeChat environments', async () => {
  const w = createWorld({ disableOffscreen: true });
  w.addFile(w.state.selectionPath, { type: 'png', size: 50 * 1024, width: 1200, height: 2400, magic: 'iVBORw0K' });
  w.state.encodes = [{ size: 90 * 1024 }];
  await w.ready();
  w.clearEvents();
  await w.page.upload();
  assert.equal(w.state.canvasCreated, 1);
  assert.equal(w.state.selectorUsed, true);
  assert.equal(w.state.selectorIn, w.page);
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.uploadCompliance[0].type, 'jpeg');
  assert.equal(w.state.uploads[0].filePath, 'wxfile://canvas-1.jpg');
});

test('copy removes manual size/format demands, keeps consent and privacy, and no temp path reaches page data', async () => {
  assert.doesNotMatch(WXML, /200\s*(?:KiB|KB|kb)/i);
  assert.doesNotMatch(WXML, /\bJPEG\b|\bJPG\b/);
  assert.match(WXML, /清晰正脸/);
  assert.match(WXML, /系统会自动在本机处理/);
  assert.match(WXML, /页面不会保存或记录照片路径/);
  assert.match(WXML, /本人确认上传的是本人照片/);
  assert.match(WXML, /photoBusy/);
  assert.match(WXML, /id="photoCanvas"/);
  assert.doesNotMatch(SOURCE, /console\.(?:log|warn|error)|setStorage/);
  assert.doesNotMatch(SOURCE, /200\s*(?:KiB|KB)|不超过\s*200/i);
  assert.match(SOURCE, /unlink/);
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'png', size: 50 * 1024, width: 1200, height: 2400, magic: 'iVBORw0K' });
  w.state.encodes = [{ size: 90 * 1024 }];
  await w.ready();
  w.clearEvents();
  await w.page.upload();
  const patches = JSON.stringify(w.state.setDataLog);
  assert.equal(patches.includes(w.state.selectionPath), false);
  assert.equal(patches.includes('wxfile://canvas-'), false);
  assert.equal(JSON.stringify(w.page.data).includes('wxfile'), false);
  assert.ok(w.state.files.has(w.state.selectionPath));
  assert.equal([...w.state.files.keys()].some(filePath => filePath.includes('canvas-')), false);
});

test('a never-settling image-info call times out without upload and leaves the page retryable', async t => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  await w.ready();
  w.state.hooks.getImageInfo = () => {};
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = w.page.upload();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(w.page.data.busy, true);
  t.mock.timers.tick(8000);
  await running;
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.page.data.error, PHOTO_FAILED_TEXT);
  assert.equal(w.page.data.busy, false);
  assert.equal(w.page.data.photoBusy, false);
  assert.equal(w.page.data.canUpload, true);
  delete w.state.hooks.getImageInfo;
  w.page.onConsent({ detail: { value: ['own-face'] } });
  await w.page.upload();
  assert.equal(w.state.uploads.length, 1);
});

function syntheticNavigationLayout(width, capsule) {
  const source = fs.readFileSync(path.join(ROOT, 'miniprogram/utils/layout.js'), 'utf8');
  const module = { exports: {} };
  const load = vm.runInThisContext(`(function(module,exports,wx){\n${source}\n})`, { filename: 'miniprogram/utils/layout.js' });
  load(module, module.exports, {
    getWindowInfo: () => ({ windowWidth: width, statusBarHeight: 20 }),
    getMenuButtonBoundingClientRect: () => capsule
  });
  return module.exports.getNavigationLayout();
}

function loadPageWithNavigation(api, getLayout) {
  let definition;
  const filename = path.join(ROOT, 'miniprogram/pages/resident-face/index.js');
  const module = { exports: {} };
  const load = vm.runInThisContext(`(function(require,module,exports,Page,wx){\n${SOURCE}\n})`, { filename });
  load(id => {
    if (id === '../../services/api') return api;
    if (id === '../../utils/layout') return { getNavigationLayout: getLayout };
    if (id === '../../utils/require-login') {
      return { requireLogin: async () => true, canActNow: (target, epoch) => target.getLoginEpoch() === epoch && target.isAuthenticated() };
    }
    throw new Error(`Unexpected import: ${id}`);
  }, module, module.exports, value => { definition = value; }, {});
  const page = Object.assign({}, definition);
  page.data = structuredClone(definition.data);
  page.setData = function setData(patch) { Object.assign(this.data, patch); };
  return page;
}

test('PROFILE_NAME_REQUIRED gives actionable name completion on eligibility and refresh and never echoes raw text', async () => {
  for (const stage of ['overview', 'prepare']) {
    const w = createWorld();
    const raw = '服务端中文原文：请去东门找张三现场办理';
    if (stage === 'overview') {
      w.api.getAccessOverview = async () => { throw Object.assign(new Error(raw), { code: 'PROFILE_NAME_REQUIRED' }); };
    } else {
      w.api.prepareResidentFace = async () => { throw Object.assign(new Error(raw), { code: 'PROFILE_NAME_REQUIRED' }); };
    }
    await w.page.onLoad({ id: 'gate' });
    assert.match(w.page.data.error, /缺少本人姓名/, stage);
    assert.match(w.page.data.error, /补录/, stage);
    assert.match(w.page.data.error, /重新核对资格/, stage);
    assert.equal(w.page.data.error.includes(raw), false, stage);
    assert.equal(w.page.data.canUpload, false, stage);
    assert.equal(w.page.data.taskId, '', stage);
  }
  {
    const w = createWorld();
    w.state.task = safeFace({ profileId: 'pf_synthetic' });
    await w.ready();
    w.state.hooks.getTask = async () => { throw Object.assign(new Error('服务端中文原文：刷新失败'), { code: 'PROFILE_NAME_REQUIRED' }); };
    await w.page.refresh();
    assert.match(w.page.data.error, /缺少本人姓名/);
    assert.match(w.page.data.error, /补录/);
    assert.match(w.page.data.error, /重新核对资格/);
    assert.deepEqual(w.state.checks.at(-1), ['face_one', 'gate', 'pf_synthetic']);
    assert.equal(w.page.data.taskId, '');
    assert.equal(w.page.data.statusLabel, '尚未读取资格');
  }
  for (const code of ['NOT_A_KNOWN_CODE', '']) {
    const w = createWorld();
    w.api.prepareResidentFace = async () => {
      const error = new Error('服务端中文原文：请住户去东门现场找人工处理');
      if (code) error.code = code;
      throw error;
    };
    await w.page.onLoad({ id: 'gate' });
    assert.equal(w.page.data.error, '申请人脸登记失败，请稍后重试或联系物业。');
    assert.equal(w.page.data.error.includes('东门'), false);
  }
});

test('a failed eligibility recheck or status refresh clears old task, upload permission and confirmed wording without resending', async () => {
  {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    await w.ready();
    assert.equal(w.page.data.canUpload, true);
    assert.equal(w.page._taskId, 'face_one');
    w.api.getAccessOverview = async () => { throw Object.assign(new Error('服务端中文原文：复核失败'), { code: 'INVALID_INPUT' }); };
    const prepares = w.state.events.filter(event => event[0] === 'prepare').length;
    await w.page.load();
    assert.equal(w.page.data.error, '核对门禁授权失败，请稍后重试或联系物业。');
    assert.equal(w.page.data.canUpload, false);
    assert.equal(w.page.data.taskId, '');
    assert.equal(w.page.data.statusLabel, '尚未读取资格');
    assert.equal(w.page._taskId, '');
    assert.equal(w.page._profileId, '');
    assert.ok(w.state.cancels.includes('face_one'));
    assert.equal(w.state.events.filter(event => event[0] === 'prepare').length, prepares);
  }
  {
    const w = createWorld({ task: safeFace({ status: 'DEVICE_ENROLLMENT_CONFIRMED' }) });
    await w.ready();
    assert.match(w.page.data.statusLabel, /设备登记已确认/);
    assert.equal(w.page.data.taskId, 'face_one');
    w.state.hooks.getTask = async () => { throw Object.assign(new Error('中文服务端原文'), { code: 'SERVICE_UNAVAILABLE' }); };
    await w.page.refresh();
    assert.equal(w.page.data.statusLabel, '尚未读取资格');
    assert.equal(w.page.data.error, '状态暂未确认，请联系物业；不会重发登记任务。');
    assert.equal(w.page.data.canUpload, false);
    assert.equal(w.page.data.taskId, '');
    assert.equal(w.page._taskId, '');
    assert.equal(w.page._profileId, '');
    assert.ok(w.state.cancels.includes('face_one'));
    const checks = w.state.checks.length;
    const prepares = w.state.events.filter(event => event[0] === 'prepare').length;
    await w.page.refresh();
    await w.page.upload();
    assert.equal(w.state.checks.length, checks);
    assert.equal(w.state.events.filter(event => event[0] === 'prepare').length, prepares);
    assert.equal(w.state.uploads.length, 0);
  }
});

test('a session that changes while a refresh or eligibility request is in flight clears old state and the loading lock', async () => {
  {
    const w = createWorld();
    await w.ready();
    assert.equal(w.page.data.canUpload, true);
    w.state.hooks.getTask = async () => {
      w.state.authenticated = false;
      return safeFace({ status: 'DEVICE_ENROLLMENT_CONFIRMED' });
    };
    await w.page.refresh();
    assert.equal(w.page.data.statusLabel, '尚未读取资格');
    assert.equal(w.page.data.taskId, '');
    assert.equal(w.page.data.canUpload, false);
    assert.equal(w.page._taskId, '');
    assert.equal(w.page._profileId, '');
    assert.equal(w.page.data.busy, false);
    assert.match(w.page.data.error, /登录状态/);
  }
  {
    const w = createWorld();
    await w.ready();
    assert.equal(w.page.data.canUpload, true);
    w.api.getAccessOverview = async () => {
      w.state.authenticated = false;
      return { locks: [{ id: 'gate', deviceId: 'gate', platform: 'hikvision', houseId: 'public', canEnrollFace: true, name: '合成大门' }] };
    };
    await w.page.load();
    assert.equal(w.page.data.loading, false);
    assert.equal(w.page.data.canUpload, false);
    assert.equal(w.page.data.taskId, '');
    assert.equal(w.page.data.statusLabel, '尚未读取资格');
    assert.equal(w.page._taskId, '');
  }
  {
    const w = createWorld({ task: safeFace({ status: 'DEVICE_ENROLLMENT_CONFIRMED' }) });
    await w.ready();
    assert.match(w.page.data.statusLabel, /设备登记已确认/);
    w.state.authenticated = false;
    await w.page.refresh();
    assert.equal(w.page.data.statusLabel, '尚未读取资格');
    assert.equal(w.page.data.taskId, '');
    assert.equal(w.page.data.canUpload, false);
    assert.equal(w.page._taskId, '');
    assert.equal(w.page._profileId, '');
    assert.match(w.page.data.error, /登录状态/);
  }
});

test('expired, revoked and already-confirmed tasks never upload again, and a queued task is not shown as onsite success', async () => {
  for (const [label, task] of [
    ['expired', safeFace({ status: 'EXPIRED' })],
    ['revoked', safeFace({ status: 'AWAITING_UPLOAD', revocationRequested: true })],
    ['confirmed', safeFace({ status: 'DEVICE_ENROLLMENT_CONFIRMED' })]
  ]) {
    const w = createWorld({ task });
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    await w.ready();
    assert.equal(w.page.data.canUpload, false, label);
    w.page.onConsent({ detail: { value: ['own-face'] } });
    await w.page.upload();
    assert.equal(w.state.checks.length, 0, label);
    assert.equal(w.state.uploads.length, 0, label);
    assert.equal(w.state.creates.length, 0, label);
  }
  {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    await w.ready();
    w.state.checkTask = { status: 'DEVICE_ENROLLMENT_CONFIRMED' };
    await w.page.upload();
    assert.equal(w.state.checks.length, 1);
    assert.equal(w.state.uploads.length, 0);
    assert.equal(w.state.creates.length, 0);
    assert.ok(w.state.cancels.includes('face_one'));
    assert.equal(w.page.data.canUpload, false);
    assert.equal(w.page.data.statusLabel, '设备登记已确认，待本人现场刷脸验证');
  }
  {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    await w.ready();
    await w.page.upload();
    assert.equal(w.state.creates.length, 1);
    assert.equal(w.page.data.statusLabel, '登记任务已入队');
    assert.doesNotMatch(w.page.data.statusLabel, /成功|通过|已验证|现场识别/);
    assert.match(WXML, /设备登记确认后，仍待本人到现场验证；本页不证明照片身份或现场识别成功。/);
    assert.equal(w.page.data.canUpload, false);
    w.page.onConsent({ detail: { value: ['own-face'] } });
    await w.page.upload();
    assert.equal(w.state.uploads.length, 1);
    assert.equal(w.state.creates.length, 1);
  }
});

test('320px capsule layout leaves room for the whole title and overrides the default WeChat button size', () => {
  const capsule = { left: 225, right: 312, width: 87, top: 28, height: 32 };
  const layout = syntheticNavigationLayout(320, capsule);
  assert.equal(layout.windowWidth, 320);
  assert.equal(layout.navHeight, 48);
  assert.equal(layout.navSideWidth, 103);
  assert.equal(layout.navSideWidth, 320 - capsule.left + 8);

  const navigationMarkup = WXML.split('\n').find(line => line.includes('class="navigation"'));
  assert.ok(navigationMarkup);
  assert.match(navigationMarkup, /style="height:\{\{navHeight\}\}px;padding-right:\{\{navSideWidth\}\}px;"/);
  assert.match(navigationMarkup, /<button bindtap="back">返回<\/button>/);
  assert.match(navigationMarkup, /<text>本人刷脸通行<\/text>/);

  const navRule = WXSS.match(/\.navigation\{([^}]+)\}/);
  const buttonRule = WXSS.match(/\.navigation button\{([^}]+)\}/);
  const titleRule = WXSS.match(/\.navigation text\{([^}]+)\}/);
  assert.ok(navRule && buttonRule && titleRule);
  assert.match(navRule[1], /(?:^|;)overflow:hidden(?:;|$)/);
  assert.match(buttonRule[1], /(?:^|;)width:auto(?:;|$)/);
  assert.match(buttonRule[1], /(?:^|;)padding:0 20rpx(?:;|$)/);
  assert.match(buttonRule[1], /(?:^|;)min-width:96rpx(?:;|$)/);
  assert.match(buttonRule[1], /(?:^|;)max-width:none(?:;|$)/);
  assert.match(buttonRule[1], /(?:^|;)height:44px(?:;|$)/);
  assert.match(buttonRule[1], /(?:^|;)box-sizing:border-box(?:;|$)/);
  assert.match(buttonRule[1], /(?:^|;)text-overflow:ellipsis(?:;|$)/);
  assert.match(titleRule[1], /(?:^|;)flex:1 1 auto(?:;|$)/);
  assert.match(titleRule[1], /(?:^|;)min-width:0(?:;|$)/);
  assert.match(titleRule[1], /(?:^|;)overflow:hidden(?:;|$)/);
  assert.match(titleRule[1], /(?:^|;)text-overflow:ellipsis(?:;|$)/);
  assert.match(titleRule[1], /(?:^|;)white-space:nowrap(?:;|$)/);

  const rpx = value => value * 320 / 750;
  const numberIn = (rule, pattern) => { const match = pattern.exec(rule); assert.ok(match, String(pattern)); return Number(match[1]); };
  const gap = numberIn(navRule[1], /(?:^|;)gap:(\d+)rpx(?:;|$)/);
  const buttonPadding = numberIn(buttonRule[1], /(?:^|;)padding:0 (\d+)rpx(?:;|$)/);
  const buttonFont = numberIn(buttonRule[1], /(?:^|;)font-size:(\d+)rpx(?:;|$)/);
  const buttonMin = numberIn(buttonRule[1], /(?:^|;)min-width:(\d+)rpx(?:;|$)/);
  const titleFont = numberIn(titleRule[1], /(?:^|;)font-size:(\d+)rpx(?:;|$)/);
  const available = 320 - 2 * rpx(28) - layout.navSideWidth;
  const buttonWidth = Math.max(rpx(buttonMin), Array.from('返回').length * rpx(buttonFont) + 2 * rpx(buttonPadding));
  const titleWidth = Array.from('本人刷脸通行').length * rpx(titleFont);
  assert.ok(buttonWidth + rpx(gap) + titleWidth <= available,
    `normal-size title needs ${buttonWidth + rpx(gap) + titleWidth}px of ${available}px`);
  assert.ok(184 + rpx(gap) + titleWidth > available, 'the WeChat default 184px button would have crowded out the title');

  let current = layout;
  const page = loadPageWithNavigation({ residentFaceEnabled: () => false }, () => current);
  page.onLoad({ id: 'gate' });
  assert.equal(page.data.statusBarHeight, 20);
  assert.equal(page.data.navHeight, layout.navHeight);
  assert.equal(page.data.navSideWidth, layout.navSideWidth);
  current = { ...layout, navHeight: 44, navSideWidth: 104 };
  page.onResize();
  assert.equal(page.data.navHeight, 44);
  assert.equal(page.data.navSideWidth, 104);
});

const tick = () => new Promise(resolve => setImmediate(resolve));
const CHOOSE_TIMEOUT_MS = Number((SOURCE.match(/const PHOTO_CHOOSE_TIMEOUT_MS = (\d+);/) || [])[1]);
const PENDING_TTL_MS = Number((SOURCE.match(/const PHOTO_PENDING_TTL_MS = (\d+);/) || [])[1]);
assert.ok(CHOOSE_TIMEOUT_MS > 0 && PENDING_TTL_MS > 0, 'the page exposes bounded picker and pending-photo windows');
const PHOTO_UNSENT_TEXT = '照片尚未上传，请重新选择清晰正脸照片并上传。';

async function startPicker(w) {
  const opened = deferred();
  let picker = null;
  w.state.hooks.chooseMedia = arg => { picker = arg; opened.resolve(); };
  const running = w.page.upload();
  await opened.promise;
  return { picker, running };
}

async function retainedPickerWorld(options = {}) {
  const w = createWorld();
  w.addFile(w.state.selectionPath, options.file || { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  await w.ready();
  w.clearEvents();
  const { picker, running } = await startPicker(w);
  w.page.onHide();
  picker.success({ tempFiles: [{ tempFilePath: w.state.selectionPath }] });
  await running;
  await w.page.onShow();
  assert.equal(w.page.data.photoReady, true);
  assert.equal(w.page.data.photoHint, '照片已选择，尚未上传');
  return w;
}

test('hide, picker success while hidden, then show offers the selected photo with zero sends until re-consent', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  await w.ready();
  w.clearEvents();
  const { picker, running } = await startPicker(w);
  w.page.onHide();
  assert.equal(w.page.data.consent, false, 'old consent is invalidated by the temporary hide');
  assert.equal(w.page.data.canUpload, false, 'old upload eligibility is invalidated by the temporary hide');
  assert.ok(w.state.cancels.includes('face_one'));
  picker.success({ tempFiles: [{ tempFilePath: w.state.selectionPath }] });
  await running;
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.creates.length, 0);
  assert.equal(w.state.checks.length, 0);
  assert.equal(w.state.encodesUsed, 0);
  assert.equal(w.page.data.photoReady, false, 'nothing is advertised while the page is still hidden');
  assert.equal(JSON.stringify(w.state.setDataLog).includes(w.state.selectionPath), false, 'the path never reaches setData');
  assert.equal(JSON.stringify(w.page.data).includes('wxfile://'), false);
  await w.page.onShow();
  assert.equal(w.page.data.enabled, true);
  assert.equal(w.page.data.canUpload, true);
  assert.equal(w.page.data.consent, false, 'the user must re-check consent after returning');
  assert.equal(w.page.data.photoReady, true);
  assert.equal(w.page.data.photoHint, '照片已选择，尚未上传');
  assert.match(WXML, /照片已选择，尚未上传/);
  assert.match(WXML, /上传所选照片/);
  assert.match(WXML, /reselectPhoto/);
  assert.equal(w.state.uploads.length, 0, 'returning does not upload');
  assert.equal(w.state.creates.length, 0, 'returning does not create a task');
  assert.equal(w.state.checks.length, 0, 'returning does not recheck or send photo bytes');
  await w.page.upload();
  assert.equal(w.state.uploads.length, 0, 'no consent means no upload');
  assert.equal(w.state.creates.length, 0);
  assert.equal(w.page.data.photoReady, true, 'the retained photo survives tapping without consent');
  const picksBefore = w.state.events.filter(event => event[0] === 'pick').length;
  w.page.onConsent({ detail: { value: ['own-face'] } });
  await w.page.upload();
  assert.equal(w.state.events.filter(event => event[0] === 'pick').length, picksBefore, 'the retained photo does not reopen the picker');
  assert.equal(w.state.checks.length, 1);
  assert.deepEqual(w.state.checks[0], ['face_one', 'gate', '']);
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.uploads[0].filePath, w.state.selectionPath);
  assert.equal(w.state.creates.length, 1);
  assert.equal(w.state.creates[0].consent, true);
  assert.equal(w.page.data.photoReady, false);
  assert.equal(w.page.data.busy, false);
  assert.equal(JSON.stringify(w.state.setDataLog).includes(w.state.selectionPath), false, 'even the upload path stays out of page data');
});

test('hide, show, then picker success also retains the photo for explicit confirmation', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  await w.ready();
  w.clearEvents();
  const { picker, running } = await startPicker(w);
  w.page.onHide();
  await w.page.onShow();
  assert.equal(w.page.data.canUpload, true);
  assert.equal(w.page.data.photoReady, false);
  picker.success({ tempFiles: [{ tempFilePath: w.state.selectionPath }] });
  await running;
  assert.equal(w.page.data.photoReady, true);
  assert.equal(w.page.data.photoHint, '照片已选择，尚未上传');
  assert.equal(w.page.data.consent, false);
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.creates.length, 0);
  assert.equal(w.state.checks.length, 0, 'no automatic verification or send follows the late success');
  assert.equal(w.state.encodesUsed, 0);
  w.page.onConsent({ detail: { value: ['own-face'] } });
  await w.page.upload();
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.creates.length, 1);
  assert.equal(w.state.uploads[0].filePath, w.state.selectionPath);
});

test('a retained photo is still compressed, rechecked and then uploaded and created exactly once', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'png', size: 50 * 1024, width: 1200, height: 2400, magic: 'iVBORw0K' });
  w.state.encodes = [{ size: 90 * 1024 }];
  await w.ready();
  const { picker, running } = await startPicker(w);
  w.page.onHide();
  picker.success({ tempFiles: [{ tempFilePath: w.state.selectionPath }] });
  await running;
  await w.page.onShow();
  w.clearEvents();
  w.page.onConsent({ detail: { value: ['own-face'] } });
  await w.page.upload();
  const sequence = w.state.events.map(event => event[0]);
  assert.equal(w.state.encodesUsed, 1);
  assert.equal(w.state.checks.length, 1);
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.creates.length, 1);
  assert.equal(w.state.uploads[0].filePath, 'wxfile://canvas-1.jpg');
  assert.equal(sequence.includes('pick'), false, 'confirmation reuses the retained path');
  assert.ok(sequence.indexOf('encode') < sequence.indexOf('check'));
  assert.ok(sequence.indexOf('check') < sequence.indexOf('upload'));
  assert.ok(sequence.indexOf('upload') < sequence.indexOf('create'));
  assert.deepEqual(w.state.checks[0], ['face_one', 'gate', '']);
});

test('a retained photo is discarded when the pre-upload same-task check no longer allows upload', async () => {
  const w = await retainedPickerWorld();
  w.state.checkTask = { status: 'INVALIDATED' };
  w.clearEvents();
  w.page.onConsent({ detail: { value: ['own-face'] } });
  await w.page.upload();
  assert.equal(w.state.checks.length, 1);
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.creates.length, 0);
  assert.equal(w.page._pendingPhoto, null);
  assert.equal(w.page.data.photoReady, false);
  assert.equal(w.page.data.canUpload, false);
  assert.match(w.page.data.error, /登记状态已变化/);
});

test('double tapping upload with a retained photo still sends one upload and one create', async () => {
  const w = await retainedPickerWorld();
  const picks = w.state.events.filter(event => event[0] === 'pick').length;
  w.page.onConsent({ detail: { value: ['own-face'] } });
  await Promise.all([w.page.upload(), w.page.upload()]);
  assert.equal(w.state.events.filter(event => event[0] === 'pick').length, picks);
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.creates.length, 1);
  assert.equal(w.page.data.busy, false);
});

test('a picker that never calls back times out with a retryable notice and its late success cannot replace a newer operation', async t => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  w.addFile('wxfile://old-late.jpg', { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  await w.ready();
  w.clearEvents();
  const args = [];
  w.state.hooks.chooseMedia = arg => { args.push(arg); };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = w.page.upload();
  await tick();
  assert.equal(args.length, 1);
  t.mock.timers.tick(CHOOSE_TIMEOUT_MS);
  await first;
  assert.equal(w.page.data.busy, false);
  assert.equal(w.page.data.canUpload, true);
  assert.equal(w.page.data.photoReady, false);
  assert.match(w.page.data.error, /超时/);
  assert.match(w.page.data.error, /重新选择/);
  assert.equal(w.page.data.consent, false);
  w.page.onConsent({ detail: { value: ['own-face'] } });
  const second = w.page.upload();
  await tick();
  assert.equal(args.length, 2);
  args[0].success({ tempFiles: [{ tempFilePath: 'wxfile://old-late.jpg' }] });
  await tick();
  assert.equal(w.state.events.some(event => event[0] === 'imageInfo' && event[1] === 'wxfile://old-late.jpg'), false);
  args[1].success({ tempFiles: [{ tempFilePath: w.state.selectionPath }] });
  await second;
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.uploads[0].filePath, w.state.selectionPath);
  assert.equal(w.state.creates.length, 1);
});

test('an account switch clears a retained picker result instead of showing or uploading it', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  await w.ready();
  const { picker, running } = await startPicker(w);
  w.page.onHide();
  picker.success({ tempFiles: [{ tempFilePath: w.state.selectionPath }] });
  await running;
  w.state.epoch += 1;
  await w.page.onShow();
  assert.equal(w.page._pendingPhoto, null);
  assert.equal(w.page.data.photoReady, false);
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.creates.length, 0);
  {
    const w2 = createWorld();
    w2.addFile(w2.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    await w2.ready();
    const { picker: picker2, running: running2 } = await startPicker(w2);
    w2.page.onHide();
    w2.state.epoch += 1;
    picker2.success({ tempFiles: [{ tempFilePath: w2.state.selectionPath }] });
    await running2;
    await w2.page.onShow();
    assert.equal(w2.page._pendingPhoto, null);
    assert.equal(w2.page.data.photoReady, false);
    assert.equal(w2.state.uploads.length, 0);
    assert.equal(w2.state.creates.length, 0);
  }
});

test('a changed task or a revoked task on return discards the retained photo without uploading it', async () => {
  for (const [label, task] of [
    ['task change', safeFace({ taskId: 'face_other' })],
    ['revocation', safeFace({ revocationRequested: true })]
  ]) {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    await w.ready();
    const { picker, running } = await startPicker(w);
    w.page.onHide();
    picker.success({ tempFiles: [{ tempFilePath: w.state.selectionPath }] });
    await running;
    w.state.task = task;
    await w.page.onShow();
    assert.equal(w.page._pendingPhoto, null, label);
    assert.equal(w.page.data.photoReady, false, label);
    assert.equal(w.state.uploads.length, 0, label);
    assert.equal(w.state.creates.length, 0, label);
    if (label === 'revocation') assert.equal(w.page.data.canUpload, false, label);
    else assert.equal(w.page.data.canUpload, true, label);
  }
  {
    const w = await retainedPickerWorld();
    w.page.setTask(safeFace({ taskId: 'face_other' }));
    assert.equal(w.page._pendingPhoto, null);
    assert.equal(w.page.data.photoReady, false);
  }
});

test('unloading invalidates late picker success and both unload and cancel leave no upload behind', async () => {
  {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    await w.ready();
    const { picker, running } = await startPicker(w);
    w.page.onHide();
    w.page.onUnload();
    picker.success({ tempFiles: [{ tempFilePath: w.state.selectionPath }] });
    await running;
    assert.equal(w.page._pendingPhoto, null);
    assert.equal(w.page.data.photoReady, false);
    assert.equal(w.state.uploads.length, 0);
    assert.equal(w.state.creates.length, 0);
  }
  {
    const w = await retainedPickerWorld();
    w.page.onUnload();
    assert.equal(w.page._pendingPhoto, null);
    assert.equal(w.page.data.photoReady, false);
  }
  {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    await w.ready();
    const { picker, running } = await startPicker(w);
    w.page.onHide();
    picker.fail({ errMsg: 'chooseMedia:fail cancel' });
    await running;
    await w.page.onShow();
    assert.equal(w.page.data.error, '');
    assert.equal(w.page.data.photoReady, false);
    assert.equal(w.page.data.canUpload, true);
    assert.equal(w.state.uploads.length, 0);
    assert.equal(w.state.creates.length, 0);
    w.state.hooks.chooseMedia = arg => arg.success({ tempFiles: [{ tempFilePath: w.state.selectionPath }] });
    w.page.onConsent({ detail: { value: ['own-face'] } });
    await w.page.upload();
    assert.equal(w.state.uploads.length, 1);
    assert.equal(w.state.creates.length, 1);
  }
});

test('a picker permission failure after hiding is reported on return without leaking native text', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  await w.ready();
  const { picker, running } = await startPicker(w);
  w.page.onHide();
  picker.fail({ errMsg: 'chooseMedia:fail auth deny /private/secret/path 200KB' });
  await running;
  await w.page.onShow();
  assert.match(w.page.data.error, /重新选择/);
  assert.match(w.page.data.error, /权限/);
  assert.doesNotMatch(w.page.data.error, /auth deny|private|secret|200|KB|chooseMedia/i);
  assert.equal(w.page.data.photoReady, false);
  assert.equal(w.page.data.canUpload, true);
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.creates.length, 0);
});

test('a second hide discards the retained photo and shows a recoverable not-uploaded notice on return', async () => {
  const w = await retainedPickerWorld();
  w.page.onHide();
  assert.equal(w.page._pendingPhoto, null);
  assert.equal(w.page.data.photoReady, false);
  await w.page.onShow();
  assert.equal(w.page.data.photoReady, false);
  assert.equal(w.page.data.canUpload, true);
  assert.match(w.page.data.error, /尚未上传/);
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.creates.length, 0);
});

test('an explicit eligibility recheck drops the retained photo and forces a fresh picker', async () => {
  const w = await retainedPickerWorld();
  w.addFile('wxfile://fresh.jpg', { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  await w.page.load();
  assert.equal(w.page._pendingPhoto, null);
  assert.equal(w.page.data.photoReady, false);
  assert.equal(w.state.uploads.length, 0);
  w.state.hooks.chooseMedia = arg => arg.success({ tempFiles: [{ tempFilePath: 'wxfile://fresh.jpg' }] });
  w.page.onConsent({ detail: { value: ['own-face'] } });
  await w.page.upload();
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.uploads[0].filePath, 'wxfile://fresh.jpg');
  assert.notEqual(w.state.uploads[0].filePath, w.state.selectionPath);
});

test('a retained photo expires after its short window and later upload cannot reuse it', async t => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  await w.ready();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { picker, running } = await startPicker(w);
  w.page.onHide();
  picker.success({ tempFiles: [{ tempFilePath: w.state.selectionPath }] });
  await running;
  await w.page.onShow();
  assert.equal(w.page.data.photoReady, true);
  t.mock.timers.tick(PENDING_TTL_MS);
  assert.equal(w.page._pendingPhoto, null);
  assert.equal(w.page.data.photoReady, false);
  assert.match(w.page.data.error, /失效/);
  const picks = w.state.events.filter(event => event[0] === 'pick').length;
  w.state.hooks.chooseMedia = arg => arg.fail({ errMsg: 'chooseMedia:fail cancel' });
  w.page.onConsent({ detail: { value: ['own-face'] } });
  await w.page.upload();
  assert.equal(w.state.events.filter(event => event[0] === 'pick').length, picks + 1, 'an expired photo needs a new selection');
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.creates.length, 0);
});

test('hiding while the photo is being processed aborts it and only reports not-uploaded on return', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  const started = deferred(), release = deferred();
  w.state.hooks.getImageInfo = arg => {
    started.resolve();
    release.promise.then(() => arg.success({ type: 'jpeg', width: 1000, height: 1500, orientation: 'up' }));
  };
  await w.ready();
  w.clearEvents();
  const running = w.page.upload();
  await started.promise;
  w.page.onHide();
  release.resolve();
  await running;
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.checks.length, 0);
  await w.page.onShow();
  assert.equal(w.page.data.photoReady, false);
  assert.equal(w.page._pendingPhoto, null);
  assert.equal(w.page.data.error, PHOTO_UNSENT_TEXT);
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.creates.length, 0);
});

test('hiding during the same-task check leaves no retained photo, no bulk send and an explicit not-uploaded notice', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  const started = deferred(), release = deferred();
  w.state.hooks.getTask = () => {
    started.resolve();
    return release.promise.then(() => safeFace());
  };
  await w.ready();
  const running = w.page.upload();
  await started.promise;
  w.page.onHide();
  assert.equal(w.page._returnNotice.text, PHOTO_UNSENT_TEXT);
  release.resolve();
  await running;
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.creates.length, 0);
  await w.page.onShow();
  assert.equal(w.page._returnNotice, null);
  assert.equal(w.page.data.photoReady, false);
  assert.equal(w.page.data.error, PHOTO_UNSENT_TEXT);
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.creates.length, 0);
});

test('hiding after the upload was sent reports a pending result and blocks any automatic or tap resend', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  const started = deferred(), release = deferred();
  w.state.hooks.upload = async () => {
    started.resolve();
    await release.promise;
    return 'cloud://synthetic-bucket/resident-face/portrait.jpg';
  };
  await w.ready();
  w.clearEvents();
  const running = w.page.upload();
  await started.promise;
  w.page.onHide();
  release.resolve();
  await running;
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.creates.length, 0, 'the hidden page does not continue to create');
  await w.page.onShow();
  assert.equal(w.page.data.error, UNKNOWN_TEXT);
  assert.equal(w.page.data.canUpload, false);
  assert.equal(w.page.data.photoReady, false);
  assert.equal(w.state.creates.length, 0);
  w.page.onConsent({ detail: { value: ['own-face'] } });
  await w.page.upload();
  assert.equal(w.state.uploads.length, 1, 'the pending result is not resent by tapping');
  assert.equal(w.state.creates.length, 0);
});

test('a definitive queued or rejected result on return wins over the pending-result notice', async () => {
  for (const [label, status, statusLabel] of [
    ['queued', 'QUEUED', '登记任务已入队'],
    ['rejected', 'INVALIDATED', '资格或绑定已变化，任务已失效']
  ]) {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    const started = deferred(), release = deferred();
    w.state.hooks.upload = async () => {
      started.resolve();
      await release.promise;
      w.state.task = safeFace({ status });
      return 'cloud://synthetic-bucket/resident-face/portrait.jpg';
    };
    await w.ready();
    const running = w.page.upload();
    await started.promise;
    w.page.onHide();
    release.resolve();
    await running;
    await w.page.onShow();
    assert.equal(w.page.data.statusLabel, statusLabel, label);
    assert.equal(w.page.data.canUpload, false, label);
    assert.equal(w.page.data.error, '', label);
    assert.equal(w.page.data.photoReady, false, label);
    assert.equal(w.state.creates.length, 0, label);
  }
});

test('hiding while create is in flight does not overwrite the queued result on return', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  const started = deferred(), release = deferred();
  w.state.hooks.create = async () => {
    started.resolve();
    await release.promise;
    w.state.task = safeFace({ status: 'QUEUED' });
    return safeFace({ status: 'QUEUED' });
  };
  await w.ready();
  const running = w.page.upload();
  await started.promise;
  w.page.onHide();
  release.resolve();
  await running;
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.creates.length, 1);
  await w.page.onShow();
  assert.equal(w.page.data.statusLabel, '登记任务已入队');
  assert.equal(w.page.data.error, '');
  assert.equal(w.page.data.canUpload, false);
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.creates.length, 1);
});

test('the retained photo can be replaced by an explicit fresh pick without uploading either photo first', async () => {
  const w = await retainedPickerWorld();
  w.addFile('wxfile://fresh.jpg', { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  w.state.hooks.chooseMedia = arg => arg.success({ tempFiles: [{ tempFilePath: 'wxfile://fresh.jpg' }] });
  await w.page.reselectPhoto();
  assert.equal(w.page._pendingPhoto.path, 'wxfile://fresh.jpg');
  assert.equal(w.page.data.photoReady, true);
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.creates.length, 0);
  assert.equal(JSON.stringify(w.state.setDataLog).includes('wxfile://fresh.jpg'), false);
  w.page.onConsent({ detail: { value: ['own-face'] } });
  await w.page.upload();
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.uploads[0].filePath, 'wxfile://fresh.jpg');
  assert.notEqual(w.state.uploads[0].filePath, w.state.selectionPath);
});

test('hiding while the upload session check is pending reports not-uploaded after return', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  await w.ready();
  const started = deferred(), release = deferred();
  const originalSession = w.page.session;
  w.page.session = async function session(action) {
    started.resolve();
    await release.promise;
    return originalSession.call(this, action);
  };
  const running = w.page.upload();
  await started.promise;
  w.page.onHide();
  release.resolve();
  await running;
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.creates.length, 0);
  await w.page.onShow();
  assert.equal(w.page.data.photoReady, false);
  assert.equal(w.page.data.error, PHOTO_UNSENT_TEXT);
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.creates.length, 0);
});

const PHOTO_CHOOSE_EMPTY_TEXT = '未选择到可用照片，照片未上传，请重新选择清晰正脸照片。';
const PHOTO_TASK_CHANGED_TEXT = '登记状态已变化，照片未上传，请重新选择清晰正脸照片并上传。';

test('an empty picker success after hiding gives a clear reselect prompt in both callback orders and never sends', async () => {
  const results = [{ tempFiles: [] }, { tempFiles: [{ tempFilePath: '' }] }, {}];
  for (const order of ['success-before-show', 'show-before-success']) {
    for (const result of results) {
      const label = `${order} ${JSON.stringify(result)}`;
      const w = createWorld();
      w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
      await w.ready();
      w.clearEvents();
      const { picker, running } = await startPicker(w);
      w.page.onHide();
      if (order === 'success-before-show') {
        picker.success(result);
        await running;
        await w.page.onShow();
      } else {
        await w.page.onShow();
        picker.success(result);
        await running;
      }
      assert.equal(w.page.data.error, PHOTO_CHOOSE_EMPTY_TEXT, label);
      assert.match(w.page.data.error, /重新选择/, label);
      assert.equal(w.page.data.photoReady, false, label);
      assert.equal(w.page._pendingPhoto, null, label);
      assert.equal(w.page.data.canUpload, true, label);
      assert.equal(w.page.data.consent, false, label);
      assert.equal(w.state.uploads.length, 0, label);
      assert.equal(w.state.creates.length, 0, label);
      assert.equal(w.state.checks.length, 0, label);
      assert.equal(w.state.encodesUsed, 0, label);
      w.state.hooks.chooseMedia = arg => arg.success({ tempFiles: [{ tempFilePath: w.state.selectionPath }] });
      w.page.onConsent({ detail: { value: ['own-face'] } });
      await w.page.upload();
      assert.equal(w.state.uploads.length, 1, label);
      assert.equal(w.state.uploads[0].filePath, w.state.selectionPath, label);
      assert.equal(w.state.creates.length, 1, label);
    }
  }
});

test('an empty picker result without hiding and an empty reselect both prompt to reselect and never send', async () => {
  for (const result of [{ tempFiles: [] }, { tempFiles: [{ tempFilePath: '' }] }, {}]) {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    await w.ready();
    w.state.hooks.chooseMedia = arg => arg.success(result);
    await w.page.upload();
    assert.equal(w.page.data.error, PHOTO_CHOOSE_EMPTY_TEXT);
    assert.equal(w.page.data.busy, false);
    assert.equal(w.page.data.canUpload, true);
    assert.equal(w.page.data.consent, false);
    assert.equal(w.page.data.photoReady, false);
    assert.equal(w.page._pendingPhoto, null);
    assert.equal(w.state.uploads.length, 0);
    assert.equal(w.state.creates.length, 0);
    assert.equal(w.state.checks.length, 0);
    assert.equal(w.state.encodesUsed, 0);
  }
  {
    const w = await retainedPickerWorld();
    w.state.hooks.chooseMedia = arg => arg.success({ tempFiles: [] });
    await w.page.reselectPhoto();
    assert.equal(w.page.data.error, PHOTO_CHOOSE_EMPTY_TEXT);
    assert.equal(w.page.data.photoReady, false);
    assert.equal(w.page._pendingPhoto, null);
    assert.equal(w.page.data.canUpload, true);
    assert.equal(w.page.data.consent, false);
    assert.equal(w.state.uploads.length, 0);
    assert.equal(w.state.creates.length, 0);
  }
});

test('a changed uploadable task or profile clears the old photo and requires reselection in both callback orders', async () => {
  const variants = [
    ['task', safeFace({ taskId: 'face_other' }), 'face_other'],
    ['profile', safeFace({ profileId: 'pf_other' }), 'face_one']
  ];
  for (const [label, task, taskId] of variants) {
    for (const order of ['success-before-show', 'show-before-success']) {
      const context = `${label} ${order}`;
      const w = createWorld();
      w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
      await w.ready();
      w.clearEvents();
      const { picker, running } = await startPicker(w);
      w.page.onHide();
      if (order === 'success-before-show') {
        picker.success({ tempFiles: [{ tempFilePath: w.state.selectionPath }] });
        await running;
        w.state.task = task;
        await w.page.onShow();
      } else {
        w.state.task = task;
        await w.page.onShow();
        assert.equal(w.page.data.error, PHOTO_TASK_CHANGED_TEXT, context);
        picker.success({ tempFiles: [{ tempFilePath: w.state.selectionPath }] });
        await running;
      }
      assert.equal(w.page.data.error, PHOTO_TASK_CHANGED_TEXT, context);
      assert.match(w.page.data.error, /登记状态已变化/, context);
      assert.match(w.page.data.error, /照片未上传/, context);
      assert.match(w.page.data.error, /重新选择/, context);
      assert.doesNotMatch(w.page.data.error, /face_one|face_other|pf_other|wxfile|\/private/, context);
      assert.equal(w.page.data.photoReady, false, context);
      assert.equal(w.page._pendingPhoto, null, context);
      assert.equal(w.page.data.taskId, taskId, context);
      assert.equal(w.page.data.canUpload, true, context);
      assert.equal(w.page.data.statusLabel, '尚未上传照片', context);
      assert.equal(w.state.uploads.length, 0, context);
      assert.equal(w.state.creates.length, 0, context);
      assert.equal(w.state.checks.length, 0, context);
      if (label === 'task') assert.equal(JSON.stringify(w.page.data).includes('face_one'), false, context);
      const picks = w.state.events.filter(event => event[0] === 'pick').length;
      w.state.hooks.chooseMedia = arg => arg.fail({ errMsg: 'chooseMedia:fail cancel' });
      w.page.onConsent({ detail: { value: ['own-face'] } });
      await w.page.upload();
      assert.equal(w.state.events.filter(event => event[0] === 'pick').length, picks + 1, `${context}: old photo must not be reused`);
      assert.equal(w.state.uploads.length, 0, context);
      assert.equal(w.state.creates.length, 0, context);
    }
  }
});

test('the state-change notice never overrides queued, rejected or account-switch outcomes', async () => {
  for (const [label, task, statusLabel] of [
    ['queued', safeFace({ taskId: 'face_other', status: 'QUEUED' }), '登记任务已入队'],
    ['rejected', safeFace({ taskId: 'face_other', status: 'INVALIDATED' }), '资格或绑定已变化，任务已失效']
  ]) {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    await w.ready();
    const { picker, running } = await startPicker(w);
    w.page.onHide();
    picker.success({ tempFiles: [{ tempFilePath: w.state.selectionPath }] });
    await running;
    w.state.task = task;
    await w.page.onShow();
    assert.equal(w.page.data.statusLabel, statusLabel, label);
    assert.equal(w.page.data.error, '', label);
    assert.equal(w.page.data.canUpload, false, label);
    assert.equal(w.page.data.photoReady, false, label);
    assert.equal(w.page._pendingPhoto, null, label);
    assert.equal(w.state.uploads.length, 0, label);
    assert.equal(w.state.creates.length, 0, label);
  }
  {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    await w.ready();
    const { picker, running } = await startPicker(w);
    w.page.onHide();
    w.state.task = safeFace({ taskId: 'face_other', status: 'QUEUED' });
    await w.page.onShow();
    assert.equal(w.page.data.statusLabel, '登记任务已入队');
    assert.equal(w.page.data.error, '');
    picker.success({ tempFiles: [{ tempFilePath: w.state.selectionPath }] });
    await running;
    assert.equal(w.page.data.statusLabel, '登记任务已入队');
    assert.equal(w.page.data.error, '');
    assert.equal(w.page.data.photoReady, false);
    assert.equal(w.page._pendingPhoto, null);
    assert.equal(w.state.uploads.length, 0);
    assert.equal(w.state.creates.length, 0);
  }
  {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    await w.ready();
    const { picker, running } = await startPicker(w);
    w.page.onHide();
    picker.success({ tempFiles: [{ tempFilePath: w.state.selectionPath }] });
    await running;
    w.state.epoch += 1;
    await w.page.onShow();
    assert.notEqual(w.page.data.error, PHOTO_TASK_CHANGED_TEXT);
    assert.equal(w.page.data.photoReady, false);
    assert.equal(w.page._pendingPhoto, null);
    assert.equal(w.state.uploads.length, 0);
    assert.equal(w.state.creates.length, 0);
  }
  {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    await w.ready();
    const { picker, running } = await startPicker(w);
    w.page.onHide();
    picker.success({ tempFiles: [{ tempFilePath: w.state.selectionPath }] });
    await running;
    w.state.epoch += 1;
    w.state.task = safeFace({ taskId: 'face_other' });
    await w.page.onShow();
    assert.notEqual(w.page.data.error, PHOTO_TASK_CHANGED_TEXT);
    assert.equal(w.page.data.taskId, 'face_other');
    assert.equal(w.page.data.canUpload, true);
    assert.equal(w.page.data.photoReady, false);
    assert.equal(w.page._pendingPhoto, null);
    assert.equal(w.state.uploads.length, 0);
    assert.equal(w.state.creates.length, 0);
  }
});

test('checking consent before reselecting another photo requires consent again once the new photo is ready', async () => {
  const w = await retainedPickerWorld();
  w.page.onConsent({ detail: { value: ['own-face'] } });
  assert.equal(w.page.data.consent, true);
  w.addFile('wxfile://fresh-consent.jpg', { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  w.state.hooks.chooseMedia = arg => arg.success({ tempFiles: [{ tempFilePath: 'wxfile://fresh-consent.jpg' }] });
  await w.page.reselectPhoto();
  assert.equal(w.page.data.photoReady, true);
  assert.equal(w.page.data.consent, false, 'the old consent cannot carry over to the replacement photo');
  assert.equal(w.page._pendingPhoto.path, 'wxfile://fresh-consent.jpg');
  await w.page.upload();
  assert.equal(w.state.uploads.length, 0, 'an unchecked consent blocks the active upload tap');
  assert.equal(w.state.creates.length, 0);
  assert.equal(w.page.data.photoReady, true);
  w.page.onConsent({ detail: { value: ['own-face'] } });
  await w.page.upload();
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.uploads[0].filePath, 'wxfile://fresh-consent.jpg');
  assert.equal(w.state.creates.length, 1);
});

test('checking consent after return does not survive a late picker success for the new photo', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  await w.ready();
  const { picker, running } = await startPicker(w);
  w.page.onHide();
  await w.page.onShow();
  assert.equal(w.page.data.canUpload, true);
  w.page.onConsent({ detail: { value: ['own-face'] } });
  assert.equal(w.page.data.consent, true);
  picker.success({ tempFiles: [{ tempFilePath: w.state.selectionPath }] });
  await running;
  assert.equal(w.page.data.photoReady, true);
  assert.equal(w.page.data.consent, false, 'the late photo is new state and needs a fresh consent');
  await w.page.upload();
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.creates.length, 0);
  assert.equal(w.page.data.photoReady, true);
  w.page.onConsent({ detail: { value: ['own-face'] } });
  await w.page.upload();
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.uploads[0].filePath, w.state.selectionPath);
  assert.equal(w.state.creates.length, 1);
});

test('revoking consent while the upload is in flight never creates and shows a pending result even when consent is rechecked before the receipt', async () => {
  for (const recheck of [false, true]) {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    const started = deferred(), release = deferred();
    w.state.hooks.upload = async () => {
      started.resolve();
      await release.promise;
      return 'cloud://synthetic-bucket/resident-face/portrait.jpg';
    };
    await w.ready();
    const running = w.page.upload();
    await started.promise;
    assert.equal(w.state.uploads.length, 1, 'the photo bytes were already sent');
    w.page.onConsent({ detail: { value: [] } });
    if (recheck) w.page.onConsent({ detail: { value: ['own-face'] } });
    release.resolve();
    await running;
    assert.equal(w.state.uploads.length, 1, `recheck=${recheck}`);
    assert.equal(w.state.creates.length, 0, `a withdrawn consent can never create (recheck=${recheck})`);
    assert.equal(w.page.data.error, UNKNOWN_TEXT, `recheck=${recheck}`);
    assert.match(w.page.data.error, /待核/, `recheck=${recheck}`);
    assert.match(w.page.data.error, /查询|联系物业/, `recheck=${recheck}`);
    assert.doesNotMatch(w.page.data.error, /未上传/, `recheck=${recheck}`);
    assert.match(w.page.data.statusLabel, /待核/, `recheck=${recheck}`);
    assert.equal(w.page.data.canUpload, false, `recheck=${recheck}`);
    assert.equal(w.page.data.consent, false, `recheck=${recheck}`);
    assert.equal(w.page.data.photoReady, false, `recheck=${recheck}`);
    assert.equal(w.page._pendingPhoto, null, `recheck=${recheck}`);
    assert.equal(w.page.data.busy, false, `recheck=${recheck}`);
    w.page.onConsent({ detail: { value: ['own-face'] } });
    await w.page.upload();
    assert.equal(w.state.uploads.length, 1, `recheck=${recheck}: no repeat upload after the receipt`);
    assert.equal(w.state.creates.length, 0, `recheck=${recheck}: no registration after the receipt`);
  }
});

test('withdrawing consent before the upload is sent still prevents sending even if consent is rechecked while processing', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  const started = deferred(), release = deferred();
  w.state.hooks.getImageInfo = arg => {
    started.resolve();
    release.promise.then(() => arg.success({ type: 'jpeg', width: 1000, height: 1500, orientation: 'up' }));
  };
  await w.ready();
  const running = w.page.upload();
  await started.promise;
  w.page.onConsent({ detail: { value: [] } });
  w.page.onConsent({ detail: { value: ['own-face'] } });
  release.resolve();
  await running;
  assert.equal(w.state.checks.length, 0);
  assert.equal(w.state.uploads.length, 0);
  assert.equal(w.state.creates.length, 0);
  assert.notEqual(w.page.data.error, UNKNOWN_TEXT);
  assert.equal(w.page.data.canUpload, true, 'an unsent pick stays retryable with a fresh explicit consent');
  assert.equal(w.page.data.consent, false);
  assert.equal(w.page.data.busy, false);
});

test('an unknown upload result stays pending across hide/show, manual recheck and refresh for the same awaiting task', async () => {
  for (const cause of ['upload', 'create']) {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    if (cause === 'upload') w.state.uploadError = new Error('SYNTHETIC_RAW_ERROR /private/path 999999 bytes');
    else w.state.hooks.create = async () => { throw new Error('SYNTHETIC_CREATE_FAILURE'); };
    await w.ready();
    await w.page.upload();
    assert.equal(w.state.uploads.length, 1, cause);
    assert.equal(w.state.creates.length, cause === 'create' ? 1 : 0, cause);
    assert.equal(w.page.data.error, UNKNOWN_TEXT, cause);
    assert.equal(w.page.data.canUpload, false, cause);
    for (let cycle = 0; cycle < 3; cycle += 1) {
      w.page.onHide();
      await w.page.onShow();
      assert.equal(w.page.data.error, UNKNOWN_TEXT, `${cause}: hide/show ${cycle}`);
      assert.match(w.page.data.statusLabel, /待核/, `${cause}: hide/show ${cycle}`);
      assert.equal(w.page.data.canUpload, false, `${cause}: hide/show ${cycle}`);
    }
    await w.page.load();
    assert.equal(w.page.data.error, UNKNOWN_TEXT, `${cause}: manual recheck`);
    assert.equal(w.page.data.canUpload, false, `${cause}: manual recheck`);
    await w.page.refresh();
    assert.equal(w.page.data.error, UNKNOWN_TEXT, `${cause}: status refresh`);
    assert.equal(w.page.data.canUpload, false, `${cause}: status refresh`);
    const checks = w.state.checks.length;
    w.page.onConsent({ detail: { value: ['own-face'] } });
    await w.page.upload();
    assert.equal(w.state.checks.length, checks, `${cause}: no new verification`);
    assert.equal(w.state.uploads.length, 1, `${cause}: no duplicate upload`);
    assert.equal(w.state.creates.length, cause === 'create' ? 1 : 0, `${cause}: no duplicate create`);
    assert.doesNotMatch(w.page.data.error, /SYNTHETIC|private|999999/);
  }
});

test('a pending result from hiding a sent upload is not cleared by the one-time return notice or later hide/show cycles', async () => {
  const w = createWorld();
  w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
  const started = deferred(), release = deferred();
  w.state.hooks.upload = async () => {
    started.resolve();
    await release.promise;
    return 'cloud://synthetic-bucket/resident-face/portrait.jpg';
  };
  await w.ready();
  const running = w.page.upload();
  await started.promise;
  w.page.onHide();
  release.resolve();
  await running;
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.creates.length, 0);
  await w.page.onShow();
  assert.equal(w.page.data.error, UNKNOWN_TEXT);
  assert.equal(w.page.data.canUpload, false);
  for (let cycle = 0; cycle < 3; cycle += 1) {
    w.page.onHide();
    await w.page.onShow();
    assert.equal(w.page.data.error, UNKNOWN_TEXT, `hide/show ${cycle}`);
    assert.match(w.page.data.statusLabel, /待核/, `hide/show ${cycle}`);
    assert.equal(w.page.data.canUpload, false, `hide/show ${cycle}`);
  }
  await w.page.refresh();
  assert.equal(w.page.data.error, UNKNOWN_TEXT);
  assert.equal(w.page.data.canUpload, false);
  w.page.onConsent({ detail: { value: ['own-face'] } });
  await w.page.upload();
  assert.equal(w.state.uploads.length, 1);
  assert.equal(w.state.creates.length, 0);
});

test('definitive server states resolve a pending result while new tasks and new accounts never inherit it', async () => {
  for (const [label, task, statusLabel] of [
    ['queued', safeFace({ status: 'QUEUED' }), '登记任务已入队'],
    ['rejected', safeFace({ status: 'INVALIDATED' }), '资格或绑定已变化，任务已失效'],
    ['revoked', safeFace({ revocationRequested: true }), '撤权已请求，设备清理结果待核实'],
    ['expired', safeFace({ status: 'EXPIRED' }), '租期或任务已过期']
  ]) {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    w.state.uploadError = new Error('SYNTHETIC_RAW_ERROR');
    await w.ready();
    await w.page.upload();
    assert.equal(w.page.data.error, UNKNOWN_TEXT, label);
    w.state.hooks.getTask = async () => task;
    await w.page.refresh();
    assert.equal(w.page.data.statusLabel, statusLabel, label);
    assert.equal(w.page.data.error, '', label);
    assert.equal(w.page.data.canUpload, false, label);
  }
  {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    w.state.uploadError = new Error('SYNTHETIC_RAW_ERROR');
    await w.ready();
    await w.page.upload();
    w.state.task = safeFace({ taskId: 'face_new' });
    await w.page.load();
    assert.equal(w.page.data.taskId, 'face_new');
    assert.equal(w.page.data.statusLabel, '尚未上传照片');
    assert.equal(w.page.data.error, '');
    assert.equal(w.page.data.canUpload, true);
    assert.equal(JSON.stringify(w.page.data).includes(UNKNOWN_TEXT), false);
  }
  {
    const w = createWorld();
    w.addFile(w.state.selectionPath, { type: 'jpeg', size: 1024, width: 1000, height: 1500 });
    w.state.uploadError = new Error('SYNTHETIC_RAW_ERROR');
    await w.ready();
    await w.page.upload();
    w.state.epoch += 1;
    await w.page.load();
    assert.equal(w.page.data.taskId, 'face_one');
    assert.equal(w.page.data.statusLabel, '尚未上传照片');
    assert.equal(w.page.data.error, '');
    assert.equal(w.page.data.canUpload, true);
    assert.equal(JSON.stringify(w.page.data).includes(UNKNOWN_TEXT), false);
  }
});
