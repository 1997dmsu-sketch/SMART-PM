const api = require('../../services/api');
const { requireLogin, hasLogin, canActNow } = require('../../utils/require-login');
const { getNavigationLayout } = require('../../utils/layout');

const { resolveAuthorizedLock, canOpenRemotely } = require('../../utils/access-cards');

function isFaceGate(lock) {
  return !!lock && lock.platform === 'hikvision' && lock.houseId === 'public' && lock.canEnrollFace === true;
}
function isPasswordDoor(lock) {
  return !!lock && lock.platform === 'ttlock' && lock.type === 'unit'
    && typeof lock.houseId === 'string' && lock.houseId.length > 0 && lock.houseId !== 'public'
    && lock.canManagePassword === true;
}
function authorizedOnly(locks) {
  const list = Array.isArray(locks) ? locks : [];
  return list.filter(lock => lock && typeof lock === 'object'
    && resolveAuthorizedLock(list, lock.deviceId) === lock);
}
function loginEpoch() {
  return typeof api.getLoginEpoch === 'function' ? api.getLoginEpoch() : null;
}
function faceServiceEnabled() {
  return typeof api.residentFaceEnabled === 'function' && !!api.residentFaceEnabled();
}
function credentialServiceEnabled() {
  return typeof api.lockCredentialEnabled === 'function' && !!api.lockCredentialEnabled();
}

const DEFAULT_LAYOUT = '单间';
const DEFAULT_AREA = '50㎡';

function defaultPropertyFacts() {
  return { layout: DEFAULT_LAYOUT, layoutDefault: true, area: DEFAULT_AREA, areaDefault: true };
}
function readableLayout(property) {
  for (const value of [property && property.layout, property && property.layoutName, property && property.houseType]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const key of ['name', 'label', 'title']) {
        if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim();
      }
    }
  }
  return '';
}
function positiveAreaText(value) {
  if (typeof value === 'string') value = value.trim();
  if ((typeof value !== 'number' && typeof value !== 'string') || value === '') return '';
  const area = Number(value);
  return Number.isFinite(area) && area > 0 ? `${area}㎡` : '';
}
function propertyFacts(property) {
  const layout = readableLayout(property);
  const area = positiveAreaText(property && property.area);
  return {
    layout: layout || DEFAULT_LAYOUT,
    layoutDefault: !layout,
    area: area || DEFAULT_AREA,
    areaDefault: !area
  };
}

Page({
  data: {
    statusBarHeight: 20,
    navHeight: 44,
    navSideWidth: 104,
    demo: false,
    section: 'basic',
    property: null,
    propertyLoading: true,
    propertyError: '',
    propertyPending: false,
    propertyFacts: defaultPropertyFacts(),
    locks: [],
    loading: true,
    error: '',
    canOpenAny: false,
    canEnrollFace: false,
    canManagePassword: false,
    noteExpanded: false,
    noteDraft: '',
    noteSaved: false,
    actions: [
      { id: 'recharge', label: '充值记录' },
      { id: 'fees', label: '费用明细' },
      { id: 'operations', label: '操作记录' },
      { id: 'unlock', label: '开门' }
    ]
  },
  onLoad() {
    this._destroyed = false;
    this.setData({ ...getNavigationLayout(), demo: api.isDemo() });
    return this.loadAll();
  },
  onResize() { this.setData(getNavigationLayout()); },
  onShow() { this._destroyed = false; this.clearPrivate(); return this.loadAll(); },
  onHide() { this._viewVersion = (this._viewVersion || 0) + 1; },
  onUnload() { this._lockRequest = (this._lockRequest || 0) + 1; this._viewVersion = (this._viewVersion || 0) + 1; this._destroyed = true; },
  clearPrivate() {
    this._viewVersion = (this._viewVersion || 0) + 1;
    this._lockRequest = (this._lockRequest || 0) + 1;
    this._noteKey = null;
    this.setData({ property: null, locks: [], canOpenAny: false, canEnrollFace: false, canManagePassword: false,
      propertyFacts: defaultPropertyFacts(),
      noteDraft: '', noteSaved: false, noteExpanded: false, propertyPending: false,
      propertyLoading: false, loading: false, propertyError: '', error: '' });
  },
  async requirePrivate(action) {
    // 已知未登录先清旧视图，不等待用户关闭登录提示。
    if (!canActNow(api)) this.clearPrivate();
    if (!await hasLogin(api) || !canActNow(api)) this.clearPrivate();
    if (await requireLogin(api, action)) return true;
    this.clearPrivate();
    return false;
  },
  canUsePrivate(expectedEpoch) {
    const allowed = arguments.length ? canActNow(api, expectedEpoch) : canActNow(api);
    if (!allowed) this.clearPrivate();
    return allowed;
  },
  onPullDownRefresh() { this.loadAll().finally(() => wx.stopPullDownRefresh()); },
  async loadAll() { await Promise.all([this.loadProperty(), this.loadLocks()]); },
  async loadProperty() {
    if (typeof api.propertyDetailsEnabled === 'function' && !api.propertyDetailsEnabled()) {
      this._noteKey = null;
      this.setData({ property: null, propertyLoading: false, propertyError: '', propertyPending: true,
        propertyFacts: defaultPropertyFacts() });
      return;
    }
    const version = this._viewVersion || 0;
    this.setData({ propertyLoading: true, propertyError: '', propertyPending: false });
    try {
      if (!await this.requirePrivate('查看我的房屋') || !this.canUsePrivate()) return;
      if (this._destroyed || version !== (this._viewVersion || 0)) return;
      const epoch = loginEpoch();
      if (!this.canUsePrivate(epoch)) return;
      const property = await api.getProperty();
      if (this._destroyed || version !== (this._viewVersion || 0)) return;
      if (!this.canUsePrivate(epoch)) return;
      if (!await this.requirePrivate('查看我的房屋') || !this.canUsePrivate(epoch)) return;
      if (this._destroyed || version !== (this._viewVersion || 0)) return;
      const propertyId = property && (property.id || property._id);
      const key = propertyId ? `property-note-draft:${api.isDemo() ? 'demo' : 'live'}:${propertyId}` : null;
      this._noteKey = key;
      this.setData({ property: property || null, propertyFacts: propertyFacts(property),
        noteDraft: key ? wx.getStorageSync(key) || '' : '', noteSaved: false });
    } catch (error) {
      if (!this._destroyed && version === (this._viewVersion || 0)) {
        this.setData({ propertyError: error.message || '房源信息加载失败，请稍后重试', property: null,
          propertyFacts: defaultPropertyFacts() });
      }
    } finally { if (!this._destroyed && version === (this._viewVersion || 0)) this.setData({ propertyLoading: false }); }
  },
  applyLocks(rawLocks) {
    const valid = authorizedOnly(rawLocks);
    const faceEnabled = faceServiceEnabled();
    const credentialEnabled = credentialServiceEnabled();
    const locks = valid.map(item => {
      const status = item.status;
      const online = ['online', '在线', '已连接', true, 1].includes(status);
      const offline = ['offline', '离线', false, 0].includes(status);
      return {
        ...item,
        name: item.name || '智能门锁',
        statusText: online ? '在线' : offline ? '离线' : status || '状态未知',
        statusClass: online ? 'online' : offline ? 'offline' : 'unknown',
        canOpen: canOpenRemotely(item),
        canEnrollFace: faceEnabled && isFaceGate(item),
        canManagePassword: credentialEnabled && isPasswordDoor(item)
      };
    });
    this.setData({
      locks,
      canOpenAny: locks.some(item => item.canOpen),
      canEnrollFace: locks.some(item => item.canEnrollFace),
      canManagePassword: locks.some(item => item.canManagePassword),
      loading: false,
      error: ''
    });
    return valid;
  },
  async loadLocks() {
    const request = this._lockRequest = (this._lockRequest || 0) + 1;
    const version = this._viewVersion || 0;
    this.setData({ loading: true, error: '', locks: [], canOpenAny: false, canEnrollFace: false, canManagePassword: false });
    try {
      if (!await this.requirePrivate('查看门锁') || !this.canUsePrivate()) return;
      if (request !== this._lockRequest || this._destroyed || version !== (this._viewVersion || 0)) return;
      const epoch = loginEpoch();
      if (!this.canUsePrivate(epoch)) return;
      const overview = await api.getAccessOverview();
      if (request !== this._lockRequest || this._destroyed || version !== (this._viewVersion || 0)) return;
      if (!this.canUsePrivate(epoch)) return;
      this.applyLocks(overview && overview.locks);
    } catch (_) {
      if (request === this._lockRequest && !this._destroyed && version === (this._viewVersion || 0)) {
        this.setData({ locks: [], canOpenAny: false, canEnrollFace: false, canManagePassword: false,
          error: '门锁暂时无法加载，请重试' });
      }
    } finally { if (request === this._lockRequest && !this._destroyed && version === (this._viewVersion || 0)) this.setData({ loading: false }); }
  },
  async verifyLocks(action) {
    if (!await this.requirePrivate(action) || !this.canUsePrivate()) return null;
    const version = this._viewVersion || 0;
    if (this._destroyed || version !== (this._viewVersion || 0)) return null;
    const epoch = loginEpoch();
    if (!this.canUsePrivate(epoch)) return null;
    const request = this._lockRequest = (this._lockRequest || 0) + 1;
    try {
      const overview = await api.getAccessOverview();
      if (request !== this._lockRequest || this._destroyed || version !== (this._viewVersion || 0)) return null;
      if (!this.canUsePrivate(epoch)) return null;
      return this.applyLocks(overview && overview.locks);
    } catch (error) {
      if (request === this._lockRequest && !this._destroyed && version === (this._viewVersion || 0)) {
        this.setData({ locks: [], canOpenAny: false, canEnrollFace: false, canManagePassword: false,
          loading: false, error: '门锁暂时无法加载，请重试' });
      }
      throw error;
    }
  },
  changeSection(event) { this.setData({ section: event.currentTarget.dataset.section }); },
  async toggleNote() { if (await this.requirePrivate('查看房屋备注') && this.canUsePrivate()) this.setData({ noteExpanded: !this.data.noteExpanded }); },
  editNote(event) { this.setData({ noteDraft: event.detail.value, noteSaved: false }); },
  async saveNoteDraft() {
    if (!await this.requirePrivate('保存房屋备注') || !this.canUsePrivate()) return;
    if (!this._noteKey) { this.explainUnavailable(); return; }
    try {
      wx.setStorageSync(this._noteKey, this.data.noteDraft.trim());
      this.setData({ noteSaved: true });
    } catch (_) { wx.showToast({ title: '本地草稿保存失败', icon: 'none' }); }
  },
  openResidentFace(event) { return this.openResidentService(false, event); },
  openRoomPassword(event) { return this.openResidentService(true, event); },
  async openResidentService(password, event) {
    const explain = content => wx.showModal({ title: password ? '房门改密' : '人脸登记', content, showCancel: false });
    const dataset = event && event.currentTarget && event.currentTarget.dataset;
    const deviceId = dataset && typeof dataset.id === 'string' ? dataset.id : '';
    const enabled = password ? credentialServiceEnabled() : faceServiceEnabled();
    if (!enabled) {
      explain(password ? '房门改密暂未开放，请联系物业。' : '人脸登记暂未开放，请联系物业。远程开门不需要先登记人脸。');
      return;
    }
    if (this._checkingAccess) return;
    this._checkingAccess = true;
    const version = this._viewVersion || 0;
    const active = () => !this._destroyed && version === (this._viewVersion || 0);
    try {
      const valid = await this.verifyLocks(password ? '修改本人房门密码' : '登记本人门禁人脸');
      if (!valid || !active()) return;
      if (password ? !credentialServiceEnabled() : !faceServiceEnabled()) {
        explain(password ? '房门改密暂未开放，请联系物业。' : '人脸登记暂未开放，请联系物业。远程开门不需要先登记人脸。');
        return;
      }
      let gates;
      if (deviceId) {
        const lock = resolveAuthorizedLock(valid, deviceId);
        if (!lock || !(password ? isPasswordDoor(lock) : isFaceGate(lock))) {
          explain(password ? '该房门的改密资格已失效，请刷新后重试。' : '该门锁的人脸登记资格已失效，请刷新后重试。');
          return;
        }
        gates = [lock];
      } else {
        gates = valid.filter(password ? isPasswordDoor : isFaceGate);
      }
      if (!gates.length) {
        explain(password ? '暂无可改密的房门，请联系物业核对有效租约和房门授权。' : '暂无可登记的大门，请联系物业核对有效租期和门禁授权。');
      } else if (gates.length === 1) {
        wx.navigateTo({ url: (password ? '/pages/lock-password/index?id=' : '/pages/resident-face/index?id=') + encodeURIComponent(gates[0].deviceId) });
      } else {
        wx.switchTab({ url: '/pages/unlock/index' });
      }
    } catch (_) {
      if (active()) explain('暂时无法核对门禁资格，请稍后重试。');
    } finally { this._checkingAccess = false; }
  },
  async openAction(event) {
    if (event.currentTarget.dataset.id === 'unlock') {
      let locks;
      try { locks = await this.verifyLocks('查看门锁'); }
      catch (_) {
        wx.showModal({ title: '开门', content: '暂时无法核对门锁授权，请稍后重试。', showCancel: false });
        return;
      }
      if (!locks) return;
      if (!locks.some(canOpenRemotely)) {
        wx.showModal({ title: '暂无可开门门锁', content: '请联系物业核对有效租约和门锁授权。', showCancel: false });
        return;
      }
      wx.switchTab({ url: '/pages/unlock/index' }); return;
    }
    wx.showModal({ title: event.currentTarget.dataset.label, content: '未开发', showCancel: false });
  },
  async openLock(event) {
    const deviceId = event && event.currentTarget && event.currentTarget.dataset
      ? event.currentTarget.dataset.id : '';
    let locks;
    try { locks = await this.verifyLocks('开门'); }
    catch (_) {
      wx.showModal({ title: '开门', content: '暂时无法核对门锁授权，请稍后重试。', showCancel: false });
      return;
    }
    if (!locks) return;
    const lock = resolveAuthorizedLock(locks, deviceId);
    if (!lock || !canOpenRemotely(lock)) {
      wx.showModal({ title: '暂无可开门门锁', content: '请联系物业核对有效租约和门锁授权。', showCancel: false });
      return;
    }
    wx.switchTab({ url: '/pages/unlock/index' });
  },
  async explainUnavailable(event) {
    const title = event && event.currentTarget && event.currentTarget.dataset.title || '房源管理';
    wx.showModal({ title, content: '未开发', showCancel: false });
  },
  back() { wx.navigateBack({ fail: () => wx.switchTab({ url: '/pages/profile/index' }) }); }
});
