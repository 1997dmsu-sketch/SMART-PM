const api = require('../../services/api');
const { getNavigationLayout } = require('../../utils/layout');
const { requireLogin, canActNow } = require('../../utils/require-login');
const safeId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const STATUS_TEXT = {
  AWAITING_UPLOAD: '尚未上传照片', QUEUED: '登记任务已入队', CLAIMED: '执行器已领取', EXECUTING: '设备处理中',
  DEVICE_ENROLLMENT_CONFIRMED: '设备登记已确认，待本人现场刷脸验证', FAILED: '登记失败，待物业核查',
  UNKNOWN_NO_RETRY: '结果未知，不会自动重发', INVALIDATED: '资格或绑定已变化，任务已失效', EXPIRED: '租期或任务已过期',
};
const TASK_TEXT = {
  AWAITING_UPLOAD: '尚未上传', QUEUED: '待下发', CLAIMED: '已领取', EXECUTING: '设备处理中',
  DEVICE_ENROLLMENT_CONFIRMED: '已登记', FAILED: '登记失败', UNKNOWN_NO_RETRY: '结果未知', INVALIDATED: '已失效', EXPIRED: '已过期',
};
function chooseImage() {
  return new Promise((resolve, reject) => {
    if (wx.chooseMedia) wx.chooseMedia({ count: 1, mediaType: ['image'], sourceType: ['album', 'camera'], success: result => resolve(result.tempFiles && result.tempFiles[0] && result.tempFiles[0].tempFilePath), fail: reject });
    else wx.chooseImage({ count: 1, sizeType: ['compressed'], sourceType: ['album', 'camera'], success: result => resolve(result.tempFilePaths && result.tempFilePaths[0]), fail: reject });
  });
}
async function requireJpeg(path) {
  if (!path || typeof wx.getImageInfo !== 'function' || typeof wx.getFileInfo !== 'function') throw new Error('无法核对照片格式，请使用支持照片检查的微信版本');
  const info = await new Promise((resolve, reject) => wx.getImageInfo({ src: path, success: resolve, fail: reject }));
  const file = await new Promise((resolve, reject) => wx.getFileInfo({ filePath: path, success: resolve, fail: reject }));
  if (!info || !['jpg', 'jpeg'].includes(info.type) || !file || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > 200 * 1024) throw new Error('请使用不超过200KiB的本人JPEG照片');
  return path;
}
// 归一化照片：转 JPEG 并自动压到 ≤200KiB，用户无需手动压缩。
const PHOTO_LIMIT_BYTES = 200 * 1024;
function fileSize(filePath) {
  return new Promise((resolve) => {
    if (!wx.getFileInfo) return resolve(-1);
    wx.getFileInfo({ filePath, success: (r) => resolve(r.size), fail: () => resolve(-1) });
  });
}
function imageInfo(filePath) {
  return new Promise((resolve) => {
    if (!wx.getImageInfo) return resolve(null);
    wx.getImageInfo({ src: filePath, success: (r) => resolve(r), fail: () => resolve(null) });
  });
}
function canvasToJpeg(filePath, info, maxWidth, quality) {
  return new Promise((resolve) => {
    if (!wx.createSelectorQuery || !wx.canvasToTempFilePath) return resolve(filePath);
    wx.createSelectorQuery().select('#photoCanvas').fields({ node: true, size: true }).exec((res) => {
      const canvas = res && res[0] && res[0].node;
      if (!canvas) return resolve(filePath);
      const scale = Math.min(1, maxWidth / Math.max(1, info.width || 1));
      canvas.width = Math.max(1, Math.round((info.width || 1) * scale));
      canvas.height = Math.max(1, Math.round((info.height || 1) * scale));
      const ctx = canvas.getContext('2d');
      const img = canvas.createImage();
      img.onload = () => {
        try {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          wx.canvasToTempFilePath({ canvas, fileType: 'jpg', quality, success: (r) => resolve(r && r.tempFilePath ? r.tempFilePath : filePath), fail: () => resolve(filePath) });
        } catch (_) { resolve(filePath); }
      };
      img.onerror = () => resolve(filePath);
      img.src = filePath;
    });
  });
}
async function normalizePhoto(filePath) {
  if (!filePath) return '';
  if (!wx.getImageInfo || !wx.createSelectorQuery || !wx.canvasToTempFilePath) return filePath;
  const info = await imageInfo(filePath);
  if (!info) return filePath;
  if (info.type === 'jpg' || info.type === 'jpeg') {
    const size = await fileSize(filePath);
    if (size >= 0 && size <= PHOTO_LIMIT_BYTES) return filePath;
  }
  for (const [maxWidth, quality] of [[900, 0.85], [640, 0.7], [480, 0.55]]) {
    const out = await canvasToJpeg(filePath, info, maxWidth, quality);
    if (!out || out === filePath) continue;
    const size = await fileSize(out);
    if (size >= 0 && size <= PHOTO_LIMIT_BYTES) return out;
  }
  return filePath;
}
function leaseText(tasks) {
  const first = Array.isArray(tasks) && tasks[0];
  return first && Number.isSafeInteger(first.validFrom) && Number.isSafeInteger(first.validTo)
    ? `${new Date(first.validFrom).toISOString()} 至 ${new Date(first.validTo).toISOString()}（UTC，结束时刻不含）`
    : '由服务端租期决定';
}
function taskView(task) {
  return { ...task, statusText: TASK_TEXT[task.status] || task.status, done: task.status === 'DEVICE_ENROLLMENT_CONFIRMED' };
}

Page({
  data: { statusBarHeight: 20, navHeight: 44, navSideWidth: 104, loading: false, busy: false,
    enabled: false, canUpload: false, consent: false, statusLabel: '尚未读取资格', leaseText: '由服务端租期决定',
    profileId: '', tasks: [], error: '', notice: '' },
  onLoad() {
    this.setData(getNavigationLayout());
    this._version = 1; this._hidden = false; this._profileId = '';
    return this.load();
  },
  onShow() { if (this._hidden) { this._hidden = false; return this.load(); } },
  onHide() {
    // Choosing a photo triggers onHide/onShow; keep the prepared profile alive
    // so the in-flight upload can complete against the same stamp.
    if (this._choosingPhoto) { this._hidden = true; return; }
    this._hidden = true; this._version += 1;
    if (this._profileId) api.cancelResidentFacePreparation(this._profileId);
    this._profileId = '';
    this.setData({ consent: false, busy: false, loading: false, canUpload: false, enabled: false,
      profileId: '', tasks: [], leaseText: '由服务端租期决定', statusLabel: '尚未读取资格' });
  },
  onUnload() { if (this._refreshTimer) clearTimeout(this._refreshTimer); this.onHide(); },
  back() { wx.navigateBack({ delta: 1 }); },
  current(stamp) { return !this._hidden && stamp.version === this._version && canActNow(api, stamp.epoch); },
  async session(action) {
    const stamp = { version: this._version, epoch: api.getLoginEpoch() };
    return await requireLogin(api, action) && this.current(stamp) ? stamp : null;
  },
  setProfile(profile) {
    this._profileId = profile.profileId;
    this.setData({ profileId: profile.profileId, statusLabel: STATUS_TEXT[profile.status] || profile.status,
      leaseText: leaseText(profile.tasks), tasks: (profile.tasks || []).map(taskView),
      canUpload: profile.status === 'AWAITING_UPLOAD' && api.residentAccessEnabled(), consent: false });
  },
  async load() {
    if (this.data.loading || this.data.busy) return;
    const stamp = await this.session('查看本人租期内人脸登记');
    if (!stamp) { this.setData({ enabled: false, canUpload: false, consent: false, tasks: [], profileId: '' }); return; }
    if (!api.residentAccessEnabled()) { this.setData({ enabled: false, canUpload: false, consent: false, error: '设备操作暂未开放，不会申请或上传人脸照片' }); return; }
    this.setData({ loading: true, canUpload: false, enabled: false, error: '' });
    try {
      const profile = await api.prepareResidentFace();
      if (!this.current(stamp)) return;
      this.setData({ enabled: true });
      this.setProfile(profile);
    } catch (error) { if (this.current(stamp)) this.setData({ error: error.message || '人脸登记暂不可用', canUpload: false, enabled: false, tasks: [], profileId: '' }); }
    finally { if (this.current(stamp)) this.setData({ loading: false }); }
  },
  onConsent(event) { this.setData({ consent: Array.isArray(event.detail.value) && event.detail.value.includes('own-face') }); },
  async upload() {
    if (this.data.busy || !this.data.canUpload || !this.data.consent || !this.data.enabled || !this._profileId) return;
    const stamp = await this.session('上传本人照片');
    if (!stamp || !this.current(stamp) || this.data.busy || !this.data.canUpload) return;
    this.setData({ busy: true, error: '' });
    let attempted = false; let path = '';
    this._choosingPhoto = true;
    try {
      path = await chooseImage();
      this._choosingPhoto = false;
      if (!this.current(stamp)) return;
      path = await normalizePhoto(path);
      if (!this.current(stamp)) return;
      await requireJpeg(path);
      if (!this.current(stamp) || !this.data.consent || !api.residentAccessEnabled()) return;
      attempted = true;
      const fileId = await api.uploadResidentFace({ profileId: this._profileId, filePath: path });
      path = '';
      if (!this.current(stamp) || !this.data.consent) return;
      const profile = await api.createResidentFaceTask({ profileId: this._profileId, fileId, consent: true });
      if (!this.current(stamp)) return;
      this.setProfile(profile);
      this.setData({ notice: '照片上传成功，正在下发到门禁机，请稍后查看状态。' });
      if (this._refreshTimer) clearTimeout(this._refreshTimer);
      this._refreshTimer = setTimeout(() => { if (!this._hidden) this.refresh(); }, 3000);
    } catch (error) {
      if (this.current(stamp)) this.setData({ error: error.message || '未选择合规照片', canUpload: !attempted && this.data.canUpload });
    } finally { this._choosingPhoto = false; path = ''; if (this.current(stamp)) this.setData({ busy: false, consent: false }); }
  },
  async refresh() {
    if (!this._profileId || this.data.busy) return;
    const stamp = await this.session('查询本人登记状态');
    if (!stamp) return;
    this.setData({ busy: true });
    try {
      const profile = await api.getResidentFaceTask(this._profileId);
      if (this.current(stamp)) { this.setProfile(profile); this.setData({ canUpload: false, error: '' }); }
    } catch (_) { if (this.current(stamp)) this.setData({ error: '状态暂未确认，请联系物业；不会重发登记任务。', canUpload: false }); }
    finally { if (this.current(stamp)) this.setData({ busy: false }); }
  },
});
