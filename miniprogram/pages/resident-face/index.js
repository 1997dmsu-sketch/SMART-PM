const api = require('../../services/api');
const { getNavigationLayout } = require('../../utils/layout');
const { requireLogin, canActNow } = require('../../utils/require-login');
const safeId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const views = {
  AWAITING_UPLOAD: '尚未上传照片', QUEUED: '登记任务已入队', CLAIMED: '执行器已领取', EXECUTING: '设备处理中',
  DEVICE_ENROLLMENT_CONFIRMED: '设备登记已确认，待本人现场刷脸验证', FAILED: '登记失败，待物业核查',
  UNKNOWN_NO_RETRY: '结果未知，不会自动重发', INVALIDATED: '资格或绑定已变化，任务已失效', EXPIRED: '租期或任务已过期'
};
const PHOTO_LIMIT_BYTES = 200 * 1024;
const PHOTO_IO_TIMEOUT_MS = 8000;
const PHOTO_CANVAS_TIMEOUT_MS = 12000;
const PHOTO_CLEANUP_TIMEOUT_MS = 2000;
// 相册/相机没有回调时不能永久锁死上传入口；超时后旧回调由 choosePhoto 丢弃。
const PHOTO_CHOOSE_TIMEOUT_MS = 60000;
// 选图期间临时隐藏后，只在本页内存里短期保留已选照片，等待本人重新同意。
const PHOTO_PENDING_TTL_MS = 120000;
// 先调质量，再降长边；最多尝试 PHOTO_STEPS.length 次，绝不以不合规原图兜底。
const PHOTO_STEPS = [[1280, 0.82], [1280, 0.66], [1024, 0.7], [1024, 0.54], [800, 0.58], [640, 0.5], [480, 0.45]];
const PHOTO_FAILED_TEXT = '照片自动处理未完成，请重新选择清晰正脸照片。';
const PHOTO_CHOOSE_FAILED_TEXT = '未能选择照片，请检查相册或相机权限后重新选择清晰正脸照片。';
const PHOTO_CHOOSE_TIMEOUT_TEXT = '选择照片超时，请重新选择清晰正脸照片。';
const PHOTO_CHOOSE_EMPTY_TEXT = '未选择到可用照片，照片未上传，请重新选择清晰正脸照片。';
const PHOTO_TASK_CHANGED_TEXT = '登记状态已变化，照片未上传，请重新选择清晰正脸照片并上传。';
const PHOTO_SELECTED_TEXT = '照片已选择，尚未上传';
const PHOTO_UNSENT_TEXT = '照片尚未上传，请重新选择清晰正脸照片并上传。';
const PHOTO_EXPIRED_TEXT = '所选照片已失效，请重新选择清晰正脸照片。';
const PHOTO_RESULT_PENDING_TEXT = '照片或任务结果待核，请查询状态或联系物业；不会自动重发。';
const PHOTO_RESULT_PENDING_STATUS = '上传结果待核，请查询状态或联系物业';
const PHOTO_ROTATED = { left: true, right: true, 'left-mirrored': true, 'right-mirrored': true };
const FACE_ERROR_TEXT = Object.freeze({
  PROFILE_NAME_REQUIRED: '账号缺少本人姓名。请先联系物业补录本人真实姓名，补录完成后点击“重新核对资格”。',
  FACE_GATE_NOT_ELIGIBLE: '当前大门没有可用的人脸登记资格，请联系物业核对门禁授权。',
  LEASE_REQUIRED: '当前没有有效租约或可登记的大门，请确认已入住、租约在有效期内，并联系物业核对大门绑定。',
  TASK_REVIEW_REQUIRED: '人脸登记结果待物业人工核对，请勿重复上传，请联系物业处理。',
  FACE_DISABLED: '人脸登记暂未开放，请联系物业。',
  FACE_DISPATCH_DISABLED: '人脸登记派发尚未开启，请联系物业。',
  FACE_CONFIGURATION_CHANGED: '人脸登记配置已变化，请联系物业核对。',
  FACE_CONFIGURATION_INVALID: '人脸登记配置不完整，请联系物业核对。',
  PROFILE_REQUIRED: '请更新小程序后重新核对人脸登记资格。',
  TASK_FORBIDDEN: '登记记录与当前账号不一致，请重新登录后核对。',
  IDENTITY_UNVERIFIED: '账号身份待核实，请重新登录或联系物业。',
  GATEWAY_CHANGED: '大门绑定信息已变化，请联系物业重新核对。',
  TASK_NOT_UPLOADABLE: '当前登记状态已变化，不会重复上传，请联系物业核对。',
  FILE_OWNERSHIP_INVALID: '照片归属校验未通过，请重新核对资格后选择本人照片。',
  PILOT_AUTHORIZATION_REQUIRED: '本次登记尚无可用的精确授权，请联系物业核对。',
  PILOT_AUTHORIZATION_INVALID: '本次登记授权无效，请联系物业核对。',
  PILOT_AUTHORIZATION_CONFLICT: '本次登记授权与当前任务不一致，请联系物业核对。',
  PILOT_AUTHORIZATION_EXPIRED: '本次登记授权已失效，请重新核对资格并联系物业。',
  GATEWAY_ROUTE_REQUIRED: '当前大门尚未配置可用的人脸服务路由，请联系物业核对。',
  UPLOAD_GENERATION_REQUIRED: '人脸登记上传窗口已更新，请重新核对资格后再上传。',
  UPLOAD_GENERATION_MISMATCH: '人脸登记上传窗口已更新，请重新核对资格后再上传。'
});
function faceErrorText(error, fallback) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  if (code && Object.hasOwn(FACE_ERROR_TEXT, code)) return FACE_ERROR_TEXT[code];
  // error.message may contain arbitrary server or SDK text, even when it is
  // Chinese. Only the curated text above is a presentation contract.
  return fallback || '人脸登记暂不可用，请稍后重试或联系物业。';
}
const SESSION_CHANGED_TEXT = '登录状态已变化，请重新登录或重新核对资格。';
const PHOTO_MATRICES = {
  up: (sx, sy) => [sx, 0, 0, sy, 0, 0],
  'up-mirrored': (sx, sy, w) => [-sx, 0, 0, sy, w, 0],
  down: (sx, sy, w, h) => [-sx, 0, 0, -sy, w, h],
  'down-mirrored': (sx, sy, w, h) => [sx, 0, 0, -sy, 0, h],
  right: (sx, sy, w) => [0, sy, -sx, 0, w, 0],
  'right-mirrored': (sx, sy, w, h) => [0, -sy, -sx, 0, w, h],
  left: (sx, sy, w, h) => [0, -sx, sy, 0, 0, h],
  'left-mirrored': (sx, sy) => [0, sx, sy, 0, 0, 0]
};

function photoIssue(code) { const error = new Error(code); error.photoCode = code; return error; }
function isPhotoCancel(error) {
  return !!error && (error.photoCode === 'PHOTO_CANCELLED' || /cancel/i.test(String(error.errMsg || error.message || '')));
}
function residentFaceAllowed() { return typeof api.residentFaceEnabled !== 'function' || api.residentFaceEnabled() !== false; }
function photoFileManager() {
  if (typeof wx.getFileSystemManager !== 'function') return null;
  try { return wx.getFileSystemManager(); } catch (_) { return null; }
}
function photoCall(start, timeoutMs) {
  return new Promise((resolve, reject) => {
    let done = false;
    let timer = null;
    const finish = (callback, value) => { if (done) return; done = true; if (timer !== null) clearTimeout(timer); callback(value); };
    timer = setTimeout(() => finish(reject, photoIssue('PHOTO_TIMEOUT')), timeoutMs);
    const success = value => finish(resolve, value);
    const failure = () => finish(reject, photoIssue('PHOTO_IO_FAILED'));
    try { start(success, failure); } catch (_) { failure(); }
  });
}
function extractPickedPath(result) {
  if (!result) return '';
  if (Array.isArray(result.tempFiles) && result.tempFiles.length) {
    const first = result.tempFiles[0];
    if (typeof first === 'string') return first;
    if (first && typeof first.tempFilePath === 'string') return first.tempFilePath;
    if (first && typeof first.path === 'string') return first.path;
  }
  return Array.isArray(result.tempFilePaths) && typeof result.tempFilePaths[0] === 'string' ? result.tempFilePaths[0] : '';
}
function choosePhoto() {
  return new Promise((resolve, reject) => {
    let done = false;
    let timer = null;
    const finish = (callback, value) => { if (done) return; done = true; if (timer !== null) clearTimeout(timer); callback(value); };
    const success = result => finish(resolve, extractPickedPath(result));
    const failure = error => finish(reject, isPhotoCancel(error) ? photoIssue('PHOTO_CANCELLED') : error || photoIssue('PHOTO_CHOOSE_FAILED'));
    timer = setTimeout(() => finish(reject, photoIssue('PHOTO_CHOOSE_TIMEOUT')), PHOTO_CHOOSE_TIMEOUT_MS);
    try {
      if (typeof wx.chooseMedia === 'function') {
        wx.chooseMedia({ count: 1, mediaType: ['image'], sourceType: ['album', 'camera'], success, fail: failure });
      } else if (typeof wx.chooseImage === 'function') {
        wx.chooseImage({ count: 1, sizeType: ['original', 'compressed'], sourceType: ['album', 'camera'], success, fail: failure });
      } else failure(photoIssue('PHOTO_UNSUPPORTED'));
    } catch (error) { failure(error); }
  });
}
function getPhotoImageInfo(filePath) {
  if (typeof wx.getImageInfo !== 'function') return Promise.reject(photoIssue('PHOTO_UNSUPPORTED'));
  return photoCall((success, failure) => wx.getImageInfo({ src: filePath, success, fail: failure }), PHOTO_IO_TIMEOUT_MS);
}
function getPhotoSize(filePath) {
  if (typeof wx.getFileInfo === 'function') {
    return photoCall((success, failure) => wx.getFileInfo({ filePath, success, fail: failure }), PHOTO_IO_TIMEOUT_MS)
      .then(result => result && result.size);
  }
  const fs = photoFileManager();
  if (fs && typeof fs.statSync === 'function') {
    try { return Promise.resolve(fs.statSync(filePath).size); } catch (_) { return Promise.reject(photoIssue('PHOTO_UNREADABLE')); }
  }
  return Promise.reject(photoIssue('PHOTO_UNSUPPORTED'));
}
async function inspectPhoto(filePath) {
  if (typeof filePath !== 'string' || !filePath) throw photoIssue('PHOTO_UNREADABLE');
  let info, size;
  try { [info, size] = await Promise.all([getPhotoImageInfo(filePath), getPhotoSize(filePath)]); }
  catch (error) { throw error && error.photoCode ? error : photoIssue('PHOTO_UNREADABLE'); }
  if (!info || typeof info !== 'object' || !Number.isSafeInteger(size) || size < 0) throw photoIssue('PHOTO_UNREADABLE');
  const width = Number(info.width), height = Number(info.height);
  return {
    type: String(info.type || '').toLowerCase(), size,
    width: Number.isFinite(width) && width > 0 ? Math.round(width) : 0,
    height: Number.isFinite(height) && height > 0 ? Math.round(height) : 0,
    orientation: String(info.orientation || 'up').toLowerCase()
  };
}
function isJpegPhoto(info) { return !!info && (info.type === 'jpg' || info.type === 'jpeg'); }
async function hasJpegHeader(filePath) {
  const fs = photoFileManager();
  if (!fs || typeof fs.readFile !== 'function') return true;
  let result;
  try {
    result = await photoCall((success, failure) => fs.readFile({ filePath, encoding: 'base64', position: 0, length: 4, success, fail: failure }), PHOTO_IO_TIMEOUT_MS);
  } catch (_) { return false; }
  const data = typeof result === 'string' ? result : result && result.data;
  return typeof data === 'string' && data.startsWith('/9j/');
}
async function discardPhotoFile(filePath) {
  if (!filePath) return;
  const fs = photoFileManager();
  try {
    if (fs && typeof fs.unlink === 'function') {
      await photoCall((success, failure) => fs.unlink({ filePath, success: () => success(true), fail: failure }), PHOTO_CLEANUP_TIMEOUT_MS);
      return;
    }
    if (typeof wx.removeSavedFile === 'function') {
      await photoCall((success, failure) => wx.removeSavedFile({ filePath, success: () => success(true), fail: failure }), PHOTO_CLEANUP_TIMEOUT_MS);
    }
  } catch (_) { /* 清理失败不阻断流程，也不展示本地路径 */ }
}
function photoOrientation(value) {
  const name = String(value || 'up').toLowerCase();
  return Object.prototype.hasOwnProperty.call(PHOTO_MATRICES, name) ? name : 'up';
}
function photoGeometry(info, image) {
  let width = info.width, height = info.height;
  let orientation = photoOrientation(info.orientation);
  const imageWidth = Math.round(Number(image && image.width) || 0);
  const imageHeight = Math.round(Number(image && image.height) || 0);
  if (!width || !height) {
    width = imageWidth; height = imageHeight; orientation = 'up';
  } else if (PHOTO_ROTATED[orientation] && width !== height && imageWidth === height && imageHeight === width) {
    // 某些平台的画布 Image 已按 EXIF 自动纠正方向，不能再次旋转。
    width = imageWidth; height = imageHeight; orientation = 'up';
  }
  if (!width || !height) throw photoIssue('PHOTO_UNREADABLE');
  return { width, height, orientation };
}
function acquirePhotoCanvas(page) {
  if (typeof wx.createOffscreenCanvas === 'function') {
    try {
      const canvas = wx.createOffscreenCanvas({ type: '2d', width: 1, height: 1 });
      if (canvas && typeof canvas.getContext === 'function' && typeof canvas.createImage === 'function') return Promise.resolve(canvas);
    } catch (_) {}
  }
  if (typeof wx.createSelectorQuery !== 'function') return Promise.reject(photoIssue('PHOTO_UNSUPPORTED'));
  return photoCall((success, failure) => {
    try {
      let query = wx.createSelectorQuery();
      if (page && query && typeof query.in === 'function') query = query.in(page) || query;
      if (!query || typeof query.select !== 'function') return failure();
      const selector = query.select('#photoCanvas');
      if (!selector || typeof selector.fields !== 'function') return failure();
      const target = selector.fields({ node: true, size: true });
      if (!target || typeof target.exec !== 'function') return failure();
      target.exec(result => {
        const canvas = result && result[0] && result[0].node;
        if (canvas && typeof canvas.getContext === 'function' && typeof canvas.createImage === 'function') success(canvas);
        else failure();
      });
    } catch (_) { failure(); }
  }, PHOTO_IO_TIMEOUT_MS);
}
function loadPhotoCanvasImage(canvas, sourcePath) {
  return new Promise((resolve, reject) => {
    let done = false;
    let timer = null;
    const finish = (callback, value) => { if (done) return; done = true; if (timer !== null) clearTimeout(timer); callback(value); };
    timer = setTimeout(() => finish(reject, photoIssue('PHOTO_TIMEOUT')), PHOTO_CANVAS_TIMEOUT_MS);
    try {
      const image = canvas.createImage();
      image.onload = () => finish(resolve, image);
      image.onerror = () => finish(reject, photoIssue('PHOTO_UNREADABLE'));
      image.src = sourcePath;
    } catch (_) { finish(reject, photoIssue('PHOTO_UNREADABLE')); }
  });
}
function drawPhotoCanvas(canvas, image, geometry, maxEdge) {
  const rotated = !!PHOTO_ROTATED[geometry.orientation];
  const displayWidth = rotated ? geometry.height : geometry.width;
  const displayHeight = rotated ? geometry.width : geometry.height;
  const scale = Math.min(1, maxEdge / Math.max(displayWidth, displayHeight));
  const width = Math.max(1, Math.round(displayWidth * scale));
  const height = Math.max(1, Math.round(displayHeight * scale));
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw photoIssue('PHOTO_ENCODE_FAILED');
  const sx = width / displayWidth, sy = height / displayHeight;
  const matrix = PHOTO_MATRICES[geometry.orientation](sx, sy, width, height);
  context.save();
  context.setTransform(1, 0, 0, 1, 0, 0);
  // JPEG 没有透明通道：先铺白底，避免透明 PNG 变成黑底。
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  context.setTransform(matrix[0], matrix[1], matrix[2], matrix[3], matrix[4], matrix[5]);
  context.drawImage(image, 0, 0, geometry.width, geometry.height);
  context.restore();
  return { width, height, context };
}
function exportPhotoCanvas(canvas, width, height, quality) {
  if (typeof wx.canvasToTempFilePath !== 'function') return Promise.reject(photoIssue('PHOTO_UNSUPPORTED'));
  return new Promise((resolve, reject) => {
    let done = false;
    let timer = null;
    const finish = (callback, value) => { if (done) return; done = true; if (timer !== null) clearTimeout(timer); callback(value); };
    timer = setTimeout(() => finish(reject, photoIssue('PHOTO_TIMEOUT')), PHOTO_CANVAS_TIMEOUT_MS);
    try {
      wx.canvasToTempFilePath({
        canvas, x: 0, y: 0, width, height, destWidth: width, destHeight: height,
        fileType: 'jpg', quality,
        success: result => {
          const filePath = result && result.tempFilePath;
          if (typeof filePath === 'string' && filePath) finish(resolve, filePath);
          else finish(reject, photoIssue('PHOTO_ENCODE_FAILED'));
        },
        fail: () => finish(reject, photoIssue('PHOTO_ENCODE_FAILED'))
      });
    } catch (_) { finish(reject, photoIssue('PHOTO_ENCODE_FAILED')); }
  });
}
function releasePhotoCanvas(canvas, context) {
  if (!canvas) return;
  try {
    if (context && typeof context.setTransform === 'function') context.setTransform(1, 0, 0, 1, 0, 0);
    if (context && typeof context.clearRect === 'function') context.clearRect(0, 0, Number(canvas.width) || 0, Number(canvas.height) || 0);
  } catch (_) {}
  try { canvas.width = 1; canvas.height = 1; } catch (_) {}
}
async function prepareResidentPortrait(sourcePath, options) {
  const active = options && options.active;
  const page = options && options.page;
  const created = new Set();
  let canvas = null;
  let context = null;
  let handedOff = false;
  const ensureActive = () => { if (typeof active === 'function' && !active()) throw photoIssue('PHOTO_CANCELLED'); };
  try {
    ensureActive();
    const source = await inspectPhoto(sourcePath);
    if (!source.size) throw photoIssue('PHOTO_UNREADABLE');
    ensureActive();
    if (isJpegPhoto(source) && source.size <= PHOTO_LIMIT_BYTES) {
      if (!(await hasJpegHeader(sourcePath))) throw photoIssue('PHOTO_UNREADABLE');
      return { path: sourcePath, generated: false };
    }
    if (typeof wx.canvasToTempFilePath !== 'function') throw photoIssue('PHOTO_UNSUPPORTED');
    canvas = await acquirePhotoCanvas(page);
    ensureActive();
    const image = await loadPhotoCanvasImage(canvas, sourcePath);
    ensureActive();
    const geometry = photoGeometry(source, image);
    for (const [maxEdge, quality] of PHOTO_STEPS) {
      ensureActive();
      const drawn = drawPhotoCanvas(canvas, image, geometry, maxEdge);
      context = drawn.context;
      ensureActive();
      const output = await exportPhotoCanvas(canvas, drawn.width, drawn.height, quality);
      if (!output || output === sourcePath) throw photoIssue('PHOTO_ENCODE_FAILED');
      created.add(output);
      ensureActive();
      let verified = null;
      try { verified = await inspectPhoto(output); } catch (_) { verified = null; }
      if (verified && isJpegPhoto(verified) && verified.size > 0 && verified.size <= PHOTO_LIMIT_BYTES && await hasJpegHeader(output)) {
        for (const leftover of Array.from(created)) {
          if (leftover === output) continue;
          created.delete(leftover);
          await discardPhotoFile(leftover);
        }
        handedOff = true;
        return { path: output, generated: true };
      }
      created.delete(output);
      await discardPhotoFile(output);
    }
    throw photoIssue('PHOTO_TOO_LARGE');
  } catch (error) {
    if (error && error.photoCode === 'PHOTO_CANCELLED') throw error;
    throw photoIssue('PHOTO_PROCESSING_FAILED');
  } finally {
    if (!handedOff) {
      for (const leftover of Array.from(created)) {
        created.delete(leftover);
        await discardPhotoFile(leftover);
      }
    }
    releasePhotoCanvas(canvas, context);
  }
}
function leaseText(task) {
  if (!task) return '由服务端租期决定';
  return `${new Date(task.validFrom).toISOString()} 至 ${new Date(task.validTo).toISOString()}（UTC，结束时刻不含）`;
}

Page({
  data: { statusBarHeight: 20, navHeight: 44, navSideWidth: 104, featureUnavailable: false, loading: false, busy: false,
    enabled: false, canUpload: false, consent: false, photoBusy: false, photoReady: false, photoHint: '', statusLabel: '尚未读取资格',
    leaseText: '由服务端租期决定', taskId: '', error: '', deviceName: '大门人脸通行' },
  onLoad(options) {
    this.setData(getNavigationLayout());
    this._version = 1; this._hidden = false; this._deviceId = ''; this._taskId = ''; this._profileId = ''; this._uploadRun = 0;
    this._task = null; this._flow = null; this._pendingPhoto = null; this._pendingPhotoTimer = null;
    this._returnNotice = null; this._startingUploads = 0; this._verifying = false; this._unloaded = false;
    this._resultPending = null; this._consentVersion = 0;
    if (this.blockUnavailable()) return;
    try { this._deviceId = decodeURIComponent(options && options.id || ''); } catch (_) {}
    if (!safeId(this._deviceId)) { this.setData({ error: '请选择已授权的大门' }); return; }
    return this.load();
  },
  onResize() { this.setData(getNavigationLayout()); },
  onShow() {
    if (!this._hidden) return;
    this._hidden = false;
    if (this._flow && this._flow.stage === 'choose') this._flow.resumed = true;
    return this.load('resume');
  },
  onHide() {
    const pending = this._pendingPhoto;
    const flow = this._flow;
    const starting = (this._startingUploads || 0) > 0;
    const currentTaskId = this._taskId;
    let keptPicker = false;
    if (flow && flow.stage === 'choose' && !flow.hidden && !flow.resumed) {
      // 相册/相机可能让本页暂时隐藏：只保留这一次尚未返回的选图上下文。
      flow.hidden = true; keptPicker = true;
    }
    if (!keptPicker && flow) this._flow = null;
    this._hidden = true; this._version += 1; this._uploadRun = (this._uploadRun || 0) + 1;
    if (this._taskId) api.cancelResidentFacePreparation(this._taskId);
    this._taskId = ''; this._profileId = ''; this._task = null;
    if (!this._unloaded) {
      if (pending) this._returnNotice = { epoch: pending.epoch, taskId: pending.taskId, text: PHOTO_UNSENT_TEXT };
      else if (flow && !keptPicker) {
        this._returnNotice = { epoch: flow.epoch, taskId: flow.taskId,
          text: flow.attempted ? '照片或任务结果待核，请查询状态或联系物业；不会自动重发。' : PHOTO_UNSENT_TEXT,
          blockUpload: flow.attempted === true };
      } else if (starting) {
        this._returnNotice = { epoch: api.getLoginEpoch(), taskId: currentTaskId, text: PHOTO_UNSENT_TEXT };
      }
    }
    this.clearPendingPhoto();
    this.setData({ consent: false, busy: false, photoBusy: false, loading: false, canUpload: false, enabled: false,
      taskId: '', leaseText: '由服务端租期决定', statusLabel: '尚未读取资格', photoReady: false, photoHint: '' });
  },
  onUnload() {
    this._unloaded = true;
    this._flow = null;
    this.onHide();
    this._returnNotice = null;
  },
  back() { wx.navigateBack({ delta: 1 }); },
  current(stamp) { return !this._hidden && stamp.version === this._version && canActNow(api, stamp.epoch); },
  pendingResultFor(task) {
    const pending = this._resultPending;
    if (!pending || !task) return false;
    return pending.epoch === api.getLoginEpoch() && pending.deviceId === this._deviceId
      && pending.taskId === task.taskId && pending.profileId === (task.profileId || '');
  },
  resultPendingForScope(taskId, profileId, deviceId) {
    const pending = this._resultPending;
    return !!pending && pending.epoch === api.getLoginEpoch() && pending.deviceId === deviceId
      && pending.taskId === taskId && pending.profileId === (profileId || '');
  },
  markResultPending(stamp, taskId, profileId) {
    // Page-instance memory only: the same account/task/profile/device must stay
    // pending until a definitive server state arrives. Never persisted.
    this._resultPending = { epoch: stamp.epoch, taskId, deviceId: this._deviceId, profileId: profileId || '' };
  },
  showPendingResult() {
    this.clearPendingPhoto();
    this.setData({ canUpload: false, consent: false, photoReady: false, photoHint: '',
      statusLabel: PHOTO_RESULT_PENDING_STATUS, error: PHOTO_RESULT_PENDING_TEXT });
  },
  clearPendingPhoto() {
    if (this._pendingPhotoTimer !== null && this._pendingPhotoTimer !== undefined) clearTimeout(this._pendingPhotoTimer);
    this._pendingPhotoTimer = null;
    const had = !!this._pendingPhoto;
    this._pendingPhoto = null;
    if (this.data.photoReady || this.data.photoHint) this.setData({ photoReady: false, photoHint: '' });
    return had;
  },
  reconcilePendingPhoto() {
    const pending = this._pendingPhoto;
    if (!pending) {
      if (this.data.photoReady || this.data.photoHint) this.setData({ photoReady: false, photoHint: '' });
      return false;
    }
    if (this._unloaded) return false;
    if (Date.now() >= pending.expiresAt || pending.epoch !== api.getLoginEpoch()) { this.clearPendingPhoto(); return false; }
    if (this._hidden) {
      if (this.data.photoReady || this.data.photoHint) this.setData({ photoReady: false, photoHint: '' });
      return false;
    }
    const task = this._task;
    if (!task) {
      if (this.data.loading || this._verifying) return false;
      this.clearPendingPhoto();
      return false;
    }
    if (task.taskId !== pending.taskId || (task.profileId || '') !== pending.profileId
        || this._taskId !== pending.taskId || this._profileId !== pending.profileId || this._deviceId !== pending.deviceId) {
      this.clearPendingPhoto();
      // 重新核验后变成另一个仍可上传的任务/档案：旧图和旧选择都作废，并明确告诉本人需要重选。
      if (task.status === 'AWAITING_UPLOAD' && !task.revocationRequested
          && this.data.canUpload && this.data.enabled) {
        this._returnNotice = { epoch: api.getLoginEpoch(), taskId: task.taskId, text: PHOTO_TASK_CHANGED_TEXT };
      }
      return false;
    }
    if (task.status !== 'AWAITING_UPLOAD' || task.revocationRequested
        || !this.data.canUpload || !this.data.enabled) {
      this.clearPendingPhoto();
      return false;
    }
    if (this.data.busy) {
      if (this.data.photoReady || this.data.photoHint) this.setData({ photoReady: false, photoHint: '' });
      return false;
    }
    if (!this.data.photoReady || this.data.photoHint !== PHOTO_SELECTED_TEXT) {
      this.setData({ photoReady: true, photoHint: PHOTO_SELECTED_TEXT, error: '' });
    }
    return true;
  },
  applyReturnNotice(task) {
    const notice = this._returnNotice;
    if (!notice) return;
    if (this._unloaded || this._hidden || !task) return;
    this._returnNotice = null;
    if (notice.epoch !== api.getLoginEpoch()) return;
    if (task.taskId !== notice.taskId || task.status !== 'AWAITING_UPLOAD' || task.revocationRequested) return;
    if (!this.data.canUpload || this.data.photoReady) return;
    this.setData(notice.blockUpload ? { error: notice.text, canUpload: false } : { error: notice.text });
  },
  rememberPickedPhoto(flow, filePath) {
    if (this._unloaded || this._flow !== flow) return false;
    if (!filePath) {
      this.settlePickFailure(flow, PHOTO_CHOOSE_EMPTY_TEXT);
      return false;
    }
    if (flow.epoch !== api.getLoginEpoch() || (typeof api.isAuthenticated === 'function' && !api.isAuthenticated())) {
      this._flow = null;
      return false;
    }
    if (Date.now() >= flow.expiresAt) {
      this._flow = null;
      if (this._hidden) this._returnNotice = { epoch: flow.epoch, taskId: flow.taskId, text: PHOTO_EXPIRED_TEXT };
      else if (this._task && this._task.taskId === flow.taskId && this.data.canUpload) this.setData({ error: PHOTO_EXPIRED_TEXT });
      return false;
    }
    this.clearPendingPhoto();
    // 新照片就绪即作废换图前的勾选，本人必须重新确认。
    this.setData({ consent: false });
    const pending = { path: filePath, epoch: flow.epoch, taskId: flow.taskId, deviceId: flow.deviceId,
      profileId: flow.profileId, expiresAt: flow.expiresAt };
    this._pendingPhoto = pending;
    const timer = setTimeout(() => {
      if (this._pendingPhoto !== pending) return;
      this._pendingPhoto = null; this._pendingPhotoTimer = null;
      if (this._unloaded) return;
      if (this._hidden) {
        this._returnNotice = { epoch: pending.epoch, taskId: pending.taskId, text: PHOTO_EXPIRED_TEXT };
        return;
      }
      this.setData({ photoReady: false, photoHint: '', error: PHOTO_EXPIRED_TEXT });
    }, Math.max(0, flow.expiresAt - Date.now()));
    if (timer && typeof timer.unref === 'function') timer.unref();
    this._pendingPhotoTimer = timer;
    this._flow = null;
    this._returnNotice = null;
    this.reconcilePendingPhoto();
    return true;
  },
  settlePickFailure(flow, text) {
    if (this._flow !== flow) return;
    this._flow = null;
    if (this._hidden || this.data.loading || this._verifying) {
      this._returnNotice = { epoch: flow.epoch, taskId: flow.taskId, text };
      return;
    }
    if (flow.epoch !== api.getLoginEpoch()) return;
    const task = this._task;
    if (task && task.taskId === flow.taskId && (task.profileId || '') === flow.profileId
        && task.status === 'AWAITING_UPLOAD' && !task.revocationRequested && this.data.canUpload && this.data.enabled) {
      this.setData({ error: text });
    }
  },
  async session(action) {
    if (this.blockUnavailable()) return null;
    const stamp = { version: this._version, epoch: api.getLoginEpoch() };
    return await requireLogin(api, action) && this.current(stamp) ? stamp : null;
  },
  setTask(task) {
    this._task = task;
    this._taskId = task.taskId;
    this._profileId = task.profileId || '';
    const awaitingUpload = !task.revocationRequested && task.status === 'AWAITING_UPLOAD';
    const pending = this.pendingResultFor(task);
    // A definitive server state (queued, rejected, revoked, expired, ...) resolves
    // the uncertainty; a still-awaiting same task keeps the resend lock.
    if (pending && !awaitingUpload) this._resultPending = null;
    const locked = pending && awaitingUpload;
    this.setData({ gateCount: task.gateCount || 1, taskId: task.taskId,
      statusLabel: locked ? PHOTO_RESULT_PENDING_STATUS : (task.revocationRequested ? '撤权已请求，设备清理结果待核实' : views[task.status] || '结果待核'),
      leaseText: leaseText(task),
      canUpload: !locked && awaitingUpload && api.residentAccessEnabled(), consent: false,
      photoReady: false, photoHint: '',
      error: locked ? PHOTO_RESULT_PENDING_TEXT : (pending && !awaitingUpload ? '' : this.data.error) });
    if (this._flow && this._flow.stage === 'choose'
        && (this._flow.taskId !== task.taskId || this._flow.profileId !== this._profileId || this._flow.deviceId !== this._deviceId)) {
      const invalidatedFlow = this._flow;
      this._flow = null;
      if (!this._unloaded && !this._hidden && invalidatedFlow.epoch === api.getLoginEpoch()
          && task.status === 'AWAITING_UPLOAD' && !task.revocationRequested
          && this.data.canUpload && this.data.enabled) {
        this._returnNotice = { epoch: api.getLoginEpoch(), taskId: task.taskId, text: PHOTO_TASK_CHANGED_TEXT };
      }
    }
    this.reconcilePendingPhoto();
    this.applyReturnNotice(task);
  },
  resetTask(keepPending) {
    if (this._taskId && typeof api.cancelResidentFacePreparation === 'function') api.cancelResidentFacePreparation(this._taskId);
    this._taskId = '';
    this._profileId = '';
    this._task = null;
    if (!keepPending) this.clearPendingPhoto();
    this.setData({ taskId: '', gateCount: 1, canUpload: false, enabled: false, consent: false,
      statusLabel: '尚未读取资格', leaseText: '由服务端租期决定', photoReady: false, photoHint: '' });
  },
  blockUnavailable() {
    if (typeof api.residentFaceEnabled !== 'function' || api.residentFaceEnabled()) return false;
    this._flow = null;
    this._returnNotice = null;
    this.resetTask();
    this.setData({ featureUnavailable: true, loading: false, busy: false, photoBusy: false, enabled: false, canUpload: false, consent: false, error: '', taskId: '', photoReady: false, photoHint: '' });
    return true;
  },
  async load(resume) {
    if (this.blockUnavailable()) return;
    if (this.data.loading || this.data.busy || !safeId(this._deviceId)) return;
    const resumeAfterHide = resume === 'resume';
    const pendingBeforeLoad = this._taskId
      ? this.resultPendingForScope(this._taskId, this._profileId, this._deviceId)
      : !!(this._resultPending && this._resultPending.epoch === api.getLoginEpoch()
        && this._resultPending.deviceId === this._deviceId);
    if (!resumeAfterHide) {
      this.clearPendingPhoto();
      this._flow = null;
      this._returnNotice = null;
    }
    if (this._pendingPhoto && (this._pendingPhoto.epoch !== api.getLoginEpoch() || Date.now() >= this._pendingPhoto.expiresAt)) this.clearPendingPhoto();
    if (this._flow && this._flow.epoch !== api.getLoginEpoch()) this._flow = null;
    let stamp = null;
    const verifyRun = (this._verifyRun || 0) + 1;
    this._verifyRun = verifyRun;
    this._verifying = true;
    try {
      stamp = await this.session('查看本人租期内人脸登记');
      if (!stamp) {
        this._flow = null; this._returnNotice = null;
        this.resetTask();
        this.setData({ loading: false, error: SESSION_CHANGED_TEXT });
        return;
      }
      if (this._resultPending && this._resultPending.epoch !== stamp.epoch) this._resultPending = null;
      if (!api.residentAccessEnabled()) {
        this._flow = null; this._returnNotice = null;
        this.resetTask();
        this.setData({ enabled: false, canUpload: false, consent: false, error: '设备操作暂未开放，不会申请或上传人脸照片' });
        return;
      }
      // Rechecking eligibility clears every old task reference and upload capability
      // before the first network call, so a failure can never show a stale success.
      this.resetTask(resumeAfterHide);
      this.setData({ loading: true, canUpload: false, enabled: false, error: '' });
      let stage = '核对门禁授权';
      try {
        const overview = await api.getAccessOverview();
        if (!this.current(stamp)) return;
        const rows = (overview.locks || []).filter(row => row && row.deviceId === this._deviceId && row.id === this._deviceId);
        const lock = rows.length === 1 && rows[0];
        if (!lock || lock.platform !== 'hikvision' || lock.houseId !== 'public' || lock.canEnrollFace !== true) {
          throw Object.assign(new Error('FACE_GATE_NOT_ELIGIBLE'), { code: 'FACE_GATE_NOT_ELIGIBLE' });
        }
        stage = '申请人脸登记';
        const task = await api.prepareResidentFace({ deviceId: this._deviceId });
        if (!this.current(stamp)) { api.cancelResidentFacePreparation(task.taskId); return; }
        this.setData({ enabled: true, deviceName: lock.name || '大门人脸通行' });
        this.setTask(task);
      } catch (error) {
        if (this.current(stamp)) {
          this._flow = null; this._returnNotice = null;
          const keepPending = pendingBeforeLoad;
          this.resetTask();
          this.setData({ error: keepPending ? PHOTO_RESULT_PENDING_TEXT : faceErrorText(error, stage + '失败，请稍后重试或联系物业。'),
            canUpload: false, enabled: false, ...(keepPending ? { statusLabel: PHOTO_RESULT_PENDING_STATUS } : {}) });
        }
      }
    } finally {
      if (this._verifyRun === verifyRun) this._verifying = false;
      // A session can expire while a request is in flight. Clear the loading
      // flag for this still-mounted page so a later recheck is not blocked.
      if (stamp && !this._hidden && stamp.version === this._version) {
        this.setData({ loading: false });
        this.reconcilePendingPhoto();
      }
    }
  },
  onConsent(event) {
    this._consentVersion = (this._consentVersion || 0) + 1;
    this.setData({ consent: Array.isArray(event.detail.value) && event.detail.value.includes('own-face') });
  },
  async upload() {
    if (this.data.busy || !this.data.canUpload || !this.data.consent || !this.data.enabled) return;
    if (this.pendingResultFor(this._task)) return;
    const consentVersion = this._consentVersion || 0;
    this._startingUploads = (this._startingUploads || 0) + 1;
    let stamp = null;
    try { stamp = await this.session('上传本人照片'); }
    finally { this._startingUploads = Math.max(0, (this._startingUploads || 0) - 1); }
    if (!stamp) {
      if (!this._hidden) {
        this.resetTask();
        this.setData({ busy: false, photoBusy: false, loading: false, error: SESSION_CHANGED_TEXT });
      }
      return;
    }
    if (!stamp || !this.current(stamp) || this.data.busy || !this.data.canUpload
        || this._consentVersion !== consentVersion || !this.data.consent) return;
    const pending = this._pendingPhoto;
    if (pending && (pending.epoch !== stamp.epoch || Date.now() >= pending.expiresAt
        || pending.taskId !== this._taskId || pending.deviceId !== this._deviceId || pending.profileId !== this._profileId)) {
      this.clearPendingPhoto();
      if (pending.epoch !== stamp.epoch) this.setData({ error: SESSION_CHANGED_TEXT });
      else if (Date.now() >= pending.expiresAt) this.setData({ error: PHOTO_EXPIRED_TEXT });
      return;
    }
    const taskId = this._taskId, deviceId = this._deviceId, profileId = this._profileId;
    this._uploadRun = (this._uploadRun || 0) + 1;
    const run = this._uploadRun;
    const now = Date.now();
    const taskExpiresAt = this._task && Number.isSafeInteger(this._task.expiresAt) ? this._task.expiresAt : Infinity;
    const flow = { run, mode: 'upload', epoch: stamp.epoch, taskId, deviceId, profileId,
      stage: 'choose', hidden: false, resumed: false, attempted: false,
      expiresAt: Math.min(now + PHOTO_PENDING_TTL_MS, taskExpiresAt) };
    this._flow = flow;
    this.setData({ busy: true, error: '', photoBusy: false });
    let attempted = false;
    let uploadPath = '';
    let generated = false;
    try {
      let picked = '';
      if (pending) {
        picked = pending.path;
        this.clearPendingPhoto();
        flow.stage = 'processing';
      } else {
        try { picked = await choosePhoto(); }
        catch (error) {
          if (isPhotoCancel(error)) {
            if (this._flow === flow) this._flow = null;
            return;
          }
          if (this._flow !== flow) return;
          this.settlePickFailure(flow, error && error.photoCode === 'PHOTO_CHOOSE_TIMEOUT' ? PHOTO_CHOOSE_TIMEOUT_TEXT : PHOTO_CHOOSE_FAILED_TEXT);
          return;
        }
      }
      if (!picked) {
        if (this._flow === flow) this.settlePickFailure(flow, PHOTO_CHOOSE_EMPTY_TEXT);
        return;
      }
      if (!this.current(stamp)) {
        if (this._flow === flow) this.rememberPickedPhoto(flow, picked);
        return;
      }
      flow.stage = 'processing';
      this.setData({ photoBusy: true });
      const photo = await prepareResidentPortrait(picked, { active: () => this.current(stamp), page: this });
      uploadPath = photo.path;
      generated = photo.generated === true;
      if (!this.current(stamp)) return;
      this.setData({ photoBusy: false });
      if (this._consentVersion !== consentVersion || !this.data.consent
          || !api.residentAccessEnabled() || !residentFaceAllowed()) return;
      // 选图和本机处理都可能耗时：发送照片字节前重查同一任务及授权。
      flow.stage = 'checking';
      const currentTask = await api.getResidentFaceTask(taskId, deviceId, profileId);
      if (!this.current(stamp) || this._consentVersion !== consentVersion || !this.data.consent
          || !api.residentAccessEnabled() || !residentFaceAllowed()) return;
      if (!currentTask || currentTask.taskId !== taskId || currentTask.status !== 'AWAITING_UPLOAD' || currentTask.revocationRequested) {
        if (currentTask) this.setTask(currentTask);
        api.cancelResidentFacePreparation(taskId);
        this.setData({ canUpload: false, error: '登记状态已变化，照片未上传。请重新核对资格。' });
        return;
      }
      flow.stage = 'uploading'; flow.attempted = true;
      attempted = true;
      this.markResultPending(stamp, taskId, profileId);
      const fileId = await api.uploadResidentFace({ taskId, filePath: uploadPath });
      if (!this.current(stamp) || this._consentVersion !== consentVersion || !this.data.consent) {
        // Once the bytes are sent, a withdrawn consent (even if re-checked
        // before the receipt) cannot authorize create; the result is pending.
        if (this.current(stamp)) this.showPendingResult();
        return;
      }
      flow.stage = 'creating';
      const task = await api.createResidentFaceTask({ taskId, fileId, consent: true });
      if (!this.current(stamp)) return;
      this.setTask(task);
    } catch (error) {
      if (this.current(stamp)) {
        if (error && error.photoCode === 'PHOTO_CANCELLED') {
          // 页面状态已变化，本次不再上传，也不展示本地细节。
        } else if (attempted) {
          this.showPendingResult();
        } else if (error && error.photoCode) {
          this.setData({ error: PHOTO_FAILED_TEXT, canUpload: this.data.canUpload });
        } else {
          this.setData({ error: faceErrorText(error, '上传失败，请稍后重试或联系物业。'), canUpload: this.data.canUpload });
        }
      }
    } finally {
      if (this._flow === flow) this._flow = null;
      if (generated && uploadPath) await discardPhotoFile(uploadPath);
      if (this._uploadRun === run) {
        if (!this.current(stamp) && !this._hidden && stamp.version === this._version) {
          this.resetTask();
          this.setData({ error: SESSION_CHANGED_TEXT });
        }
        this.setData({ busy: false, photoBusy: false, consent: false });
      }
    }
  },
  async reselectPhoto() {
    if (this.data.busy || this.data.loading || !this.data.canUpload || !this.data.enabled) return;
    this.clearPendingPhoto();
    this.setData({ error: '', consent: false });
    const epoch = api.getLoginEpoch();
    const taskId = this._taskId, deviceId = this._deviceId, profileId = this._profileId;
    const taskExpiresAt = this._task && Number.isSafeInteger(this._task.expiresAt) ? this._task.expiresAt : Infinity;
    const flow = { run: this._uploadRun, mode: 'reselect', epoch, taskId, deviceId, profileId,
      stage: 'choose', hidden: false, resumed: false, attempted: false,
      expiresAt: Math.min(Date.now() + PHOTO_PENDING_TTL_MS, taskExpiresAt) };
    this._flow = flow;
    let picked = '';
    try { picked = await choosePhoto(); }
    catch (error) {
      if (isPhotoCancel(error)) { if (this._flow === flow) this._flow = null; return; }
      if (this._flow !== flow) return;
      const text = error && error.photoCode === 'PHOTO_CHOOSE_TIMEOUT' ? PHOTO_CHOOSE_TIMEOUT_TEXT : PHOTO_CHOOSE_FAILED_TEXT;
      if (this._hidden) { this._flow = null; this._returnNotice = { epoch, taskId, text }; }
      else this.settlePickFailure(flow, text);
      return;
    }
    if (this._flow !== flow) return;
    if (!picked) { this.settlePickFailure(flow, PHOTO_CHOOSE_EMPTY_TEXT); return; }
    this.rememberPickedPhoto(flow, picked);
  },
  async refresh() {
    if (!this._taskId || this.data.busy) return;
    this.clearPendingPhoto();
    this._flow = null;
    this._returnNotice = null;
    const stamp = await this.session('查询本人登记状态');
    if (!stamp) {
      this.resetTask();
      this.setData({ busy: false, error: SESSION_CHANGED_TEXT });
      return;
    }
    if (this._resultPending && this._resultPending.epoch !== stamp.epoch) this._resultPending = null;
    this.setData({ busy: true });
    try {
      const task = await api.getResidentFaceTask(this._taskId, this._deviceId, this._profileId);
      if (this.current(stamp)) {
        this.setTask(task);
        const locked = this.pendingResultFor(task) && task.status === 'AWAITING_UPLOAD' && !task.revocationRequested;
        // A status read cannot recreate a cancelled or consumed upload capability.
        this.setData({ canUpload: false, error: locked ? PHOTO_RESULT_PENDING_TEXT : '' });
      } else if (!this._hidden && stamp.version === this._version) {
        // The session changed while the read was in flight: drop the old
        // confirmed state and upload capability instead of leaving them visible.
        this.resetTask();
        this.setData({ error: SESSION_CHANGED_TEXT, canUpload: false });
      }
    } catch (error) {
      if (this.current(stamp)) {
        const keepPending = this.resultPendingForScope(this._taskId, this._profileId, this._deviceId);
        // A failed refresh cannot keep showing an old "confirmed" state or
        // retain an upload capability from the previous task generation.
        this.resetTask();
        this.setData({ error: keepPending ? PHOTO_RESULT_PENDING_TEXT : faceErrorText(error, '状态暂未确认，请联系物业；不会重发登记任务。'),
          canUpload: false, ...(keepPending ? { statusLabel: PHOTO_RESULT_PENDING_STATUS } : {}) });
      } else if (!this._hidden && stamp.version === this._version) {
        this.resetTask();
        this.setData({ error: SESSION_CHANGED_TEXT, canUpload: false });
      }
    }
    finally { if (!this._hidden && stamp.version === this._version) this.setData({ busy: false }); }
  }
});
