const api = require('../../services/api');
const { getNavigationLayout } = require('../../utils/layout');
const { requireLogin, canActNow } = require('../../utils/require-login');
const safeId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const views = {
  AWAITING_UPLOAD: '尚未上传照片', QUEUED: '登记任务已入队', CLAIMED: '执行器已领取', EXECUTING: '设备处理中',
  DEVICE_ENROLLMENT_CONFIRMED: '设备登记已确认，待本人现场刷脸验证', FAILED: '登记失败，待物业核查',
  UNKNOWN_NO_RETRY: '结果未知，不会自动重发', INVALIDATED: '资格或绑定已变化，任务已失效', EXPIRED: '租期或任务已过期'
};
function chooseImage() {
  return new Promise((resolve, reject) => {
    if (wx.chooseMedia) wx.chooseMedia({ count: 1, mediaType: ['image'], sizeType: ['compressed'], sourceType: ['album','camera'], success: result => resolve(result.tempFiles && result.tempFiles[0] && result.tempFiles[0].tempFilePath), fail: reject });
    else wx.chooseImage({ count: 1, sizeType: ['compressed'], sourceType: ['album','camera'], success: result => resolve(result.tempFilePaths && result.tempFilePaths[0]), fail: reject });
  });
}
async function requireJpeg(path) {
  const manager = typeof wx.getFileSystemManager === 'function' && wx.getFileSystemManager();
  const files = manager && typeof manager.getFileInfo === 'function' ? manager : wx;
  if (!path || typeof wx.getImageInfo !== 'function' || typeof files.getFileInfo !== 'function') throw new Error('无法核对照片格式，请使用支持照片检查的微信版本');
  const info = await new Promise((resolve, reject) => wx.getImageInfo({ src: path, success: resolve, fail: reject }));
  const file = await new Promise((resolve, reject) => files.getFileInfo({ filePath: path, success: resolve, fail: reject }));
  if (!info || !['jpg','jpeg'].includes(info.type) || !file || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > 200 * 1024) throw new Error('请使用不超过200KiB的本人JPEG照片');
  return path;
}
function leaseText(task) {
  if (!task) return '由服务端租期决定';
  return `${new Date(task.validFrom).toISOString()} 至 ${new Date(task.validTo).toISOString()}（UTC，结束时刻不含）`;
}

Page({
  data: { statusBarHeight: 20, navHeight: 44, navSideWidth: 104, featureUnavailable: false, loading: false, busy: false,
    enabled: false, canUpload: false, consent: false, statusLabel: '尚未读取资格',
    leaseText: '由服务端租期决定', taskId: '', error: '', deviceName: '大门人脸通行' },
  onLoad(options) {
    this.setData(getNavigationLayout());
    this._version = 1; this._hidden = false; this._deviceId = ''; this._taskId = '';
    if (this.blockUnavailable()) return;
    try { this._deviceId = decodeURIComponent(options && options.id || ''); } catch (_) {}
    if (!safeId(this._deviceId)) { this.setData({ error: '请选择已授权的大门' }); return; }
    return this.load();
  },
  onShow() { if (this._hidden) { this._hidden = false; return this.load(); } },
  onHide() {
    this._hidden = true; this._version += 1;
    if (this._taskId) api.cancelResidentFacePreparation(this._taskId);
    this._taskId = '';
    this.setData({ consent: false, busy: false, loading: false, canUpload: false, enabled: false,
      taskId: '', leaseText: '由服务端租期决定', statusLabel: '尚未读取资格' });
  },
  onUnload() { this.onHide(); },
  back() { wx.navigateBack({ delta: 1 }); },
  current(stamp) { return !this._hidden && stamp.version === this._version && canActNow(api, stamp.epoch); },
  async session(action) {
    if (this.blockUnavailable()) return null;
    const stamp = { version: this._version, epoch: api.getLoginEpoch() };
    return await requireLogin(api, action) && this.current(stamp) ? stamp : null;
  },
  setTask(task) {
    this._taskId = task.taskId;
    const revoked = task.removalStatus === 'DEVICE_REMOVAL_CONFIRMED' ? '设备已确认移除本次人脸权限'
      : task.removalStatus === 'DEVICE_REMOVAL_UNKNOWN' ? '撤权结果待物业核查，不会自动重发' : '撤权已请求，设备清理结果待核实';
    this.setData({ taskId: task.taskId, statusLabel: task.revocationRequested ? revoked : views[task.status] || '结果待核', leaseText: leaseText(task),
      canUpload: !task.revocationRequested && task.status === 'AWAITING_UPLOAD' && api.residentAccessEnabled(), consent: false });
  },
  blockUnavailable() {
    if (typeof api.residentFaceEnabled !== 'function' || api.residentFaceEnabled()) return false;
    this.setData({ featureUnavailable: true, loading: false, busy: false, enabled: false, canUpload: false, consent: false, error: '', taskId: '' });
    return true;
  },
  async load() {
    if (this.blockUnavailable()) return;
    if (this.data.loading || this.data.busy || !safeId(this._deviceId)) return;
    const stamp = await this.session('查看本人租期内人脸登记');
    if (!stamp) { this.setData({ enabled: false, canUpload: false, consent: false, taskId: '' }); return; }
    if (!api.residentAccessEnabled()) { this.setData({ enabled: false, canUpload: false, consent: false, error: '设备操作暂未开放，不会申请或上传人脸照片' }); return; }
    this.setData({ loading: true, canUpload: false, enabled: false, error: '' });
    try {
      const overview = await api.getAccessOverview();
      if (!this.current(stamp)) return;
      const rows = (overview.locks || []).filter(row => row && row.deviceId === this._deviceId && row.id === this._deviceId);
      const lock = rows.length === 1 && rows[0];
      if (!lock || lock.platform !== 'hikvision' || lock.houseId !== 'public' || lock.canEnrollFace !== true) throw new Error('当前大门没有可用的人脸登记资格，请联系物业');
      const task = await api.prepareResidentFace({ deviceId: this._deviceId });
      if (!this.current(stamp)) { api.cancelResidentFacePreparation(task.taskId); return; }
      this.setData({ enabled: true, deviceName: lock.name || '大门人脸通行' });
      this.setTask(task);
    } catch (error) { if (this.current(stamp)) this.setData({ error: error.message || '人脸登记暂不可用', canUpload: false, enabled: false }); }
    finally { if (this.current(stamp)) this.setData({ loading: false }); }
  },
  onConsent(event) { this.setData({ consent: Array.isArray(event.detail.value) && event.detail.value.includes('own-face') }); },
  async upload() {
    if (this.data.busy || !this.data.canUpload || !this.data.consent || !this.data.enabled) return;
    const stamp = await this.session('上传本人照片');
    if (!stamp || !this.current(stamp) || this.data.busy || !this.data.canUpload) return;
    this.setData({ busy: true, error: '' });
    let attempted = false;
    let path = '';
    try {
      path = await chooseImage();
      if (!this.current(stamp)) return;
      await requireJpeg(path);
      if (!this.current(stamp) || !this.data.consent || !api.residentAccessEnabled()) return;
      attempted = true;
      const fileId = await api.uploadResidentFace({ taskId: this._taskId, filePath: path });
      path = '';
      if (!this.current(stamp) || !this.data.consent) return;
      const task = await api.createResidentFaceTask({ taskId: this._taskId, fileId, consent: true });
      if (!this.current(stamp)) return;
      this.setTask(task);
    } catch (error) {
      if (this.current(stamp)) this.setData({ error: attempted ? '照片或任务结果待核，请查询状态或联系物业；不会自动重发。' : error.message || '未选择合规照片', canUpload: !attempted && this.data.canUpload });
    } finally { path = ''; if (this.current(stamp)) this.setData({ busy: false, consent: false }); }
  },
  async refresh() {
    if (!this._taskId || this.data.busy) return;
    const stamp = await this.session('查询本人登记状态');
    if (!stamp) return;
    this.setData({ busy: true });
    try {
      const task = await api.getResidentFaceTask(this._taskId);
      if (this.current(stamp)) {
        this.setTask(task);
        // A status read cannot recreate a cancelled or consumed upload capability.
        this.setData({ canUpload: false, error: '' });
      }
    } catch (_) { if (this.current(stamp)) this.setData({ error: '状态暂未确认，请联系物业；不会重发登记任务。', canUpload: false }); }
    finally { if (this.current(stamp)) this.setData({ busy: false }); }
  }
});
