const api = require('../../services/api');
const { getNavigationLayout } = require('../../utils/layout');
const { requireLogin, canActNow } = require('../../utils/require-login');

function chooseDocument() {
  return new Promise((resolve, reject) => {
    if (wx.chooseMedia) return wx.chooseMedia({ count: 1, mediaType: ['image'], sourceType: ['album', 'camera'],
      success: value => resolve(value.tempFiles && value.tempFiles[0] && value.tempFiles[0].tempFilePath || ''), fail: reject });
    wx.chooseImage({ count: 1, sourceType: ['album', 'camera'], success: value => resolve(value.tempFilePaths && value.tempFilePaths[0] || ''), fail: reject });
  });
}
function viewMember(member) {
  return { ...member, statusText: member.status === 'auto_approved' ? '资料审核已通过'
    : member.status === 'owner' ? '房主' : '待人工审核',
    statusTone: member.status === 'auto_approved' || member.status === 'owner' ? 'approved' : 'pending' };
}

Page({
  data: { statusBarHeight: 20, navHeight: 44, navSideWidth: 104, loading: false, submitting: false,
    uploading: '', error: '', formError: '', rooms: [], roomNames: [], members: [], roomIndex: 0,
    relationships: ['配偶', '父母', '子女', '亲属', '其他'], relationshipIndex: 0, name: '', idNumber: '',
    frontReady: false, backReady: false, consent: false, uploadConfigured: false, reviewConfigured: false,
    receipt: '' },
  onLoad() { this._alive = true; this._formVersion = 0; this._requestVersion = 0; this.setData(getNavigationLayout()); },
  onShow() { this._alive = true; return this.load(); },
  onHide() {
    this._alive = false; this._requestVersion++;
    // Native media selection can temporarily hide the page. Its result still
    // passes the login/form checks before preparing or uploading anything.
    if (!this._choosingDocument) this.clearForm();
    this.setData({ loading: false });
  },
  onResize() { this.setData(getNavigationLayout()); },
  onUnload() { this._alive = false; this.clearPrivate(); },
  valid(epoch) { return this._alive && this._loginEpoch === epoch && canActNow(api, epoch); },
  clearDocuments() {
    this._application = null; this._frontFileID = ''; this._backFileID = '';
    this.setData({ frontReady: false, backReady: false });
  },
  clearForm() {
    this._formVersion = (this._formVersion || 0) + 1;
    this.clearDocuments();
    this.setData({ name: '', idNumber: '', consent: false, uploading: '', submitting: false, formError: '' });
  },
  clearPrivate() {
    this._requestVersion = (this._requestVersion || 0) + 1;
    this.clearForm();
    this.setData({ rooms: [], roomNames: [], members: [], roomIndex: 0, receipt: '', error: '',
      loading: false, uploadConfigured: false, reviewConfigured: false });
  },
  syncLogin() {
    const epoch = canActNow(api) ? api.getLoginEpoch() : null;
    if (epoch === null || this._loginEpoch !== epoch) this.clearPrivate();
    this._loginEpoch = epoch;
    return epoch;
  },
  async load() {
    const epoch = this.syncLogin();
    if (epoch === null) {
      await requireLogin(api, '查看家庭成员'); return;
    }
    if (this.data.loading) return;
    const version = ++this._requestVersion;
    this.setData({ loading: true, error: '' });
    try {
      const result = await api.getFamilyOverview();
      if (!this.valid(epoch) || version !== this._requestVersion) return;
      const rooms = Array.isArray(result.rooms) ? result.rooms : [];
      const oldHouse = this.data.rooms[this.data.roomIndex];
      let roomIndex = oldHouse ? rooms.findIndex(room => room.houseId === oldHouse.houseId) : 0;
      if (roomIndex < 0) { roomIndex = 0; this.clearForm(); }
      const members = (Array.isArray(result.members) ? result.members : []).map(viewMember);
      if (result.self && typeof result.self === 'object') members.unshift(viewMember(result.self));
      this.setData({ rooms, roomNames: rooms.map(room => room.name), roomIndex,
        members,
        uploadConfigured: result.uploadConfigured === true, reviewConfigured: result.reviewConfigured === true });
    } catch (error) {
      if (!canActNow(api) && version === this._requestVersion) this.clearPrivate();
      if (this.valid(epoch) && version === this._requestVersion) this.setData({ error: error.message || '家庭成员加载失败，请重试' });
    } finally { if (this._alive && version === this._requestVersion) this.setData({ loading: false }); }
  },
  nameInput(event) { if (!this.data.submitting) this.setData({ name: event.detail.value }); },
  idInput(event) { if (!this.data.submitting) this.setData({ idNumber: event.detail.value }); },
  relationChange(event) { if (!this.data.submitting) this.setData({ relationshipIndex: Number(event.detail.value) || 0 }); },
  consentChange(event) { if (!this.data.submitting) this.setData({ consent: Array.isArray(event.detail.value) && event.detail.value.includes('consent') }); },
  roomChange(event) {
    if (this.data.submitting || this.data.uploading) return;
    this.clearForm(); this.setData({ roomIndex: Number(event.detail.value) || 0, receipt: '' });
  },
  async chooseSide(event) {
    const side = event.currentTarget.dataset.side;
    const epoch = this.syncLogin();
    if (epoch === null) { await requireLogin(api, '上传家庭成员证件'); return; }
    if (!['front', 'back'].includes(side) || this.data.uploading || this.data.submitting || !this.data.uploadConfigured) return;
    const room = this.data.rooms[this.data.roomIndex];
    if (!room) { this.setData({ formError: '请先由物业关联本人房屋' }); return; }
    const formVersion = this._formVersion;
    const current = () => this.valid(epoch) && formVersion === this._formVersion;
    this.setData({ uploading: side, formError: '', receipt: '' });
    try {
      let filePath;
      this._choosingDocument = true;
      try { filePath = await chooseDocument(); } finally { this._choosingDocument = false; }
      if (!current() || !filePath) return;
      if (this._application && this._application.expiresAt <= Date.now()) this.clearDocuments();
      if (!this._application) {
        const application = await api.prepareFamilyUpload({ houseId: room.houseId });
        if (!current()) return;
        this._application = application;
      }
      if (!current()) return;
      const cloudPath = side === 'front' ? this._application.frontCloudPath : this._application.backCloudPath;
      const fileID = await api.uploadFamilyDocument({ applicationId: this._application.applicationId, side, filePath, cloudPath });
      if (!current()) return;
      if (side === 'front') this._frontFileID = fileID; else this._backFileID = fileID;
      this.setData({ [side === 'front' ? 'frontReady' : 'backReady']: true });
    } catch (error) {
      if (!canActNow(api) && this._loginEpoch === epoch) this.clearPrivate();
      if (current() && !/cancel/i.test(String(error && error.errMsg || ''))) {
        if (['APPLICATION_EXPIRED', 'ROOM_CHANGED', 'APPLICATION_FORBIDDEN', 'STORAGE_UNCONFIGURED'].includes(error.code)) this.clearDocuments();
        this.setData({ formError: error.message || '证件选择或上传未完成，请重试' });
      }
    } finally { if (current() || (!this._alive && formVersion === this._formVersion)) this.setData({ uploading: '' }); }
  },
  async submit() {
    const epoch = this.syncLogin();
    if (epoch === null) { await requireLogin(api, '提交家庭成员资料'); return; }
    if (this.data.submitting || this.data.uploading) return;
    if (this._application && this._application.expiresAt <= Date.now()) {
      this.clearDocuments(); this.setData({ formError: '上传申请已过期，请重新选择证件' }); return;
    }
    if (!this.data.name.trim() || !/^[1-9]\d{16}[\dXx]$/.test(this.data.idNumber)
      || !this._application || !this._frontFileID || !this._backFileID || !this.data.consent) {
      this.setData({ formError: '请填写姓名、身份证号、上传正反面并确认用途' }); return;
    }
    const formVersion = this._formVersion;
    this.setData({ submitting: true, formError: '', receipt: '' });
    try {
      const result = await api.submitFamily({ applicationId: this._application.applicationId,
        name: this.data.name.trim(), idNumber: this.data.idNumber.toUpperCase(),
        relationship: this.data.relationships[this.data.relationshipIndex],
        frontFileID: this._frontFileID, backFileID: this._backFileID, consent: true });
      if (!this.valid(epoch) || formVersion !== this._formVersion) return;
      this.clearForm();
      this.setData({ receipt: result.status === 'auto_approved'
        ? '家庭成员资料审核已通过。门禁通行权限另行办理。' : '资料已收件，待物业人工审核；尚未授予门禁通行权限。' });
      await this.load();
    } catch (error) {
      if (!canActNow(api) && this._loginEpoch === epoch) this.clearPrivate();
      if (this.valid(epoch) && formVersion === this._formVersion) {
        if (['APPLICATION_EXPIRED', 'ROOM_CHANGED', 'APPLICATION_FORBIDDEN', 'STORAGE_UNCONFIGURED'].includes(error.code)) this.clearDocuments();
        this.setData({ formError: error.message || '提交未完成，请稍后重试' });
      }
    } finally { if (this.valid(epoch) && formVersion === this._formVersion) this.setData({ submitting: false }); }
  },
  async openFace() {
    if (!(await requireLogin(api, '登记本人人脸')) || !canActNow(api)) return;
    wx.navigateTo({ url: '/pages/resident-face/index' });
  },
  back() { if (getCurrentPages().length > 1) wx.navigateBack(); else wx.switchTab({ url: '/pages/profile/index' }); },
});
