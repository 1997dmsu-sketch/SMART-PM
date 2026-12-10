const api = require('../../services/api');
const { requireLogin, hasLogin, canActNow } = require('../../utils/require-login');
const { buildAccessCards, resolveAuthorizedLock, getResidenceSummary, getProfileResidences } = require('../../utils/access-cards');

Page({
  data: {
    statusBarHeight: 20,
    demo: true,
    loading: false,
    defaultGate: null,
    locks: [],
    passwordDoors: [],
    faceGates: [],
    accessCards: buildAccessCards({}),
    ownHouseIds: [],
    records: [],
    error: '',
    recordsError: '',
    pendingId: '',
    confirming: false,
    showAllRecords: false,
    familyOpen: false,
    familyLoading: false,
    family: [],
    familyError: '',
    community: '栖山苑',
    residenceSummary: '我的房间',
    residences: [],
    address: '',
  },
  onLoad(options) {
    this._destroyed = false;
    this.configureDefaultGate();
    const app = getApp();
    this.setData({
      statusBarHeight: app.globalData.statusBarHeight || 20,
      demo: api.isDemo(),
      community: '栖山苑',
    });
    const loading = this.load();
    if (options && options.family === '1') this.openFamily();
    return loading;
  },
  onShow() {
    this._destroyed = false;
    this.clearPrivate();
    this.configureDefaultGate();
    const tab = this.getTabBar && this.getTabBar();
    if (tab) tab.setData({ selected: 'unlock' });
    const app = getApp();
    if (app.globalData.openFamily) {
      app.globalData.openFamily = false;
      this.openFamily();
    }
    return this.load();
  },
  configureDefaultGate() {
    const defaultGate = typeof api.getDefaultGate === 'function' ? api.getDefaultGate() : null;
    this.setData({ defaultGate, accessCards: buildAccessCards({ locks: this.data.locks,
      residences: this.data.residences, ownHouseIds: this.data.ownHouseIds, defaultGate }) });
  },
  clearPrivate() {
    this.cancelDoorCommandWatch();
    this._viewVersion = (this._viewVersion || 0) + 1;
    this.setData({ locks: [], passwordDoors: [], faceGates: [], records: [], family: [], residences: [], ownHouseIds: [],
      accessCards: buildAccessCards({ defaultGate: this.data.defaultGate }), address: '', community: '栖山苑', residenceSummary: '我的房间',
      loading: false, familyLoading: false, familyError: '', error: '', recordsError: '', pendingId: '', confirming: false, showAllRecords: false });
    this.closeFamily();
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
  async load() {
    if (this.data.loading) return;
    const version = this._viewVersion || 0;
    this.setData({ loading: true, error: '', recordsError: '' });
    if (!await this.requirePrivate('查看门锁与开门记录') || !this.canUsePrivate()) { wx.stopPullDownRefresh(); return; }
    if (version !== (this._viewVersion || 0) || this._destroyed) return;
    const loginEpoch = typeof api.getLoginEpoch === 'function' ? api.getLoginEpoch() : null;
    if (!this.canUsePrivate(loginEpoch)) return;
    const overviewRequest = typeof api.getAccessOverview === 'function' ? api.getAccessOverview()
      : api.listLocks().then(locks => ({ locks, residences: [] }));
    // getProfile is the existing in-memory login profile, not a new device or cloud request.
    const profileRequest = typeof api.getProfile === 'function' ? api.getProfile() : Promise.resolve(null);
    await Promise.all([
      Promise.all([overviewRequest, profileRequest]).then(async ([overview, profile]) => {
        if (version !== (this._viewVersion || 0) || this._destroyed) return;
        if (!await this.requirePrivate('查看门锁') || !this.canUsePrivate(loginEpoch)) return;
        if (version !== (this._viewVersion || 0) || this._destroyed) return;
        const locks = Array.isArray(overview.locks) ? overview.locks : [];
        const overviewResidences = Array.isArray(overview.residences) ? overview.residences : [];
        const ownProfile = getProfileResidences(profile);
        const residences = overviewResidences.concat(ownProfile.residences.filter(room =>
          !overviewResidences.some(actual => actual && actual.houseId === room.houseId)));
        const accessCards = buildAccessCards({ locks, residences, ownHouseIds: ownProfile.ownHouseIds,
          defaultGate: this.data.defaultGate });
        const valid = lock => lock && resolveAuthorizedLock(locks, lock.deviceId) === lock;
        const passwordDoors = locks.filter(lock => valid(lock) && lock.platform === 'ttlock'
          && lock.houseId !== 'public' && lock.canManagePassword === true);
        const faceGates = locks.filter(lock => valid(lock) && lock.platform === 'hikvision'
          && lock.houseId === 'public' && lock.canEnrollFace === true);
        this.setData({ locks, passwordDoors, faceGates, residences, ownHouseIds: ownProfile.ownHouseIds, accessCards,
          address: accessCards[0].address, residenceSummary: getResidenceSummary(residences) });
      }).catch(() => {
        if (version === (this._viewVersion || 0) && !this._destroyed) this.setData({ locks: [], passwordDoors: [], faceGates: [], residences: [], ownHouseIds: [],
          accessCards: buildAccessCards({ defaultGate: this.data.defaultGate }), residenceSummary: '我的房间',
          error: '门锁暂时无法加载，请重试' });
      }),
      api.listUnlockRecords().then(async records => {
        if (version !== (this._viewVersion || 0) || this._destroyed) return;
        if (!await this.requirePrivate('查看开门记录') || !this.canUsePrivate(loginEpoch)) return;
        if (version !== (this._viewVersion || 0) || this._destroyed) return;
        this.setData({ records: (records || []).map(record => ({
          ...record,
          successful: record.success === true || record.status === '指令成功' || record.status === 'command_accepted',
        })) });
      }).catch(() => { if (version === (this._viewVersion || 0) && !this._destroyed) this.setData({ records: [], recordsError: '开门记录暂时无法加载，请重试' }); }),
    ]);
    if (version === (this._viewVersion || 0) && !this._destroyed) this.setData({ loading: false });
    wx.stopPullDownRefresh();
  },
  onPullDownRefresh() { return this.load(); },
  refresh() { return this.load(); },
  async showRecords() { if (await this.requirePrivate('查看开门记录') && this.canUsePrivate()) this.setData({ showAllRecords: !this.data.showAllRecords }); },
  async primaryUnlock() {
    if (!await this.requirePrivate('开门') || !this.canUsePrivate()) return;
    const loginEpoch = typeof api.getLoginEpoch === 'function' ? api.getLoginEpoch() : null;
    if (!this.canUsePrivate(loginEpoch)) return;
    // Kept for compatibility, without a separate visible control or first-door fallback.
    const gate = buildAccessCards({ locks: this.data.locks, residences: this.data.residences,
      ownHouseIds: this.data.ownHouseIds, defaultGate: this.data.defaultGate }).find(row => row.kind === 'gate');
    const lock = gate && gate.canOpen ? resolveAuthorizedLock(this.data.locks, gate.deviceId) : null;
    if (lock) return this.requestUnlock(lock, loginEpoch);
    wx.showToast({ title: '无权限', icon: 'none' });
  },
  async onUnlock(event) {
    if (!await this.requirePrivate('开门') || !this.canUsePrivate()) return;
    const loginEpoch = typeof api.getLoginEpoch === 'function' ? api.getLoginEpoch() : null;
    if (!this.canUsePrivate(loginEpoch)) return;
    const dataset = event && event.currentTarget && event.currentTarget.dataset || {};
    let lock;
    if (dataset.cardKey !== undefined) {
      const cards = buildAccessCards({ locks: this.data.locks, residences: this.data.residences,
        ownHouseIds: this.data.ownHouseIds, defaultGate: this.data.defaultGate });
      const matches = cards.filter(row => row.key === dataset.cardKey && row.canOpen);
      lock = matches.length === 1 ? resolveAuthorizedLock(this.data.locks, matches[0].deviceId) : null;
    } else lock = resolveAuthorizedLock(this.data.locks, dataset.id);
    if (lock) return this.requestUnlock(lock, loginEpoch);
    wx.showToast({ title: '无权限', icon: 'none' });
  },
  async manageLockPassword(event) {
    if (!await this.requirePrivate('管理房门开锁密码') || !this.canUsePrivate()) return;
    const id = event && event.currentTarget && event.currentTarget.dataset && event.currentTarget.dataset.id;
    const lock = resolveAuthorizedLock(this.data.locks, id);
    if (!lock || lock.platform !== 'ttlock' || lock.houseId === 'public' || lock.canManagePassword !== true) {
      wx.showToast({ title: '无可用的房门密码管理资格', icon: 'none' }); return;
    }
    wx.navigateTo({ url: `/pages/lock-password/index?id=${encodeURIComponent(id)}` });
  },
  async enrollResidentFace(event) {
    if (!await this.requirePrivate('登记本人门禁人脸') || !this.canUsePrivate()) return;
    const id = event && event.currentTarget && event.currentTarget.dataset && event.currentTarget.dataset.id;
    const lock = resolveAuthorizedLock(this.data.locks, id);
    if (!lock || lock.platform !== 'hikvision' || lock.houseId !== 'public' || lock.canEnrollFace !== true) {
      wx.showToast({ title: '无可用的大门人脸登记资格', icon: 'none' }); return;
    }
    wx.navigateTo({ url: `/pages/resident-face/index?id=${encodeURIComponent(id)}` });
  },
  cancelDoorCommandWatch() {
    const watch = this._doorCommandWatch;
    if (watch) watch.cancel();
  },
  followDoorCommand(initial, { version, loginEpoch, currentLock }) {
    const pending = status => ['QUEUED', 'CLAIMED', 'EXECUTING'].includes(status);
    if (!initial || !initial.data || !pending(initial.data.status)) return Promise.resolve(initial);
    if (typeof api.getDoorCommandStatus !== 'function') return Promise.resolve({ ...initial,
      observationTimedOut: true, msg: '结果暂未确认，请勿重复操作。' });
    this.cancelDoorCommandWatch();
    return new Promise(resolve => {
      let last = initial;
      const watch = { finished: false, deadline: null, next: null, cancel: () => finish(null) };
      const finish = value => {
        if (watch.finished) return;
        watch.finished = true;
        clearTimeout(watch.deadline);
        clearTimeout(watch.next);
        if (this._doorCommandWatch === watch) this._doorCommandWatch = null;
        resolve(value);
      };
      const active = () => !watch.finished && !this._destroyed
        && version === (this._viewVersion || 0) && this.canUsePrivate(loginEpoch) && currentLock();
      const unconfirmed = () => ({ ...last, observationTimedOut: true,
        msg: '请求已提交，结果暂未确认，请勿重复操作。' });
      const schedule = () => {
        if (!active()) { finish(null); return; }
        watch.next = setTimeout(async () => {
          watch.next = null;
          if (!active()) { finish(null); return; }
          let data;
          try { data = await api.getDoorCommandStatus(initial.data.commandId, loginEpoch); }
          catch (_) { finish(active() ? unconfirmed() : null); return; }
          if (!active()) { finish(null); return; }
          if (!data || typeof data !== 'object' || data.commandId !== initial.data.commandId
              || !['QUEUED','CLAIMED','EXECUTING','COMMAND_ACCEPTED','DEVICE_REJECTED','UNKNOWN_NO_RETRY',
                'REPLAY_REJECTED','INVALID_COMMAND','INVALIDATED','EXPIRED'].includes(data.status)) {
            finish(unconfirmed()); return;
          }
          last = { code: 0, data };
          if (!pending(data.status)) finish(last);
          else schedule();
        }, 600);
      };
      this._doorCommandWatch = watch;
      watch.deadline = setTimeout(() => finish(active() ? unconfirmed() : null), 12000);
      schedule();
    });
  },
  async requestUnlock(lock, expectedEpoch) {
    const loginEpoch = expectedEpoch === undefined
      ? (typeof api.getLoginEpoch === 'function' ? api.getLoginEpoch() : null) : expectedEpoch;
    if (this.data.pendingId || this.data.confirming) return;
    if (!await this.requirePrivate('开门') || !this.canUsePrivate(loginEpoch)) return;
    if (this.data.pendingId || this.data.confirming) return;
    const deviceId = lock && lock.id === lock.deviceId ? lock.deviceId : '';
    const authorizedLock = resolveAuthorizedLock(this.data.locks, deviceId);
    if (!authorizedLock) { wx.showToast({ title: '无权限', icon: 'none' }); return; }
    const lockSnapshot = JSON.stringify([authorizedLock.id, authorizedLock.deviceId, authorizedLock.houseId,
      authorizedLock.type, authorizedLock.name, authorizedLock.platform]);
    const currentLock = () => resolveAuthorizedLock(this.data.locks, deviceId) === authorizedLock
      && JSON.stringify([authorizedLock.id, authorizedLock.deviceId, authorizedLock.houseId,
        authorizedLock.type, authorizedLock.name, authorizedLock.platform]) === lockSnapshot;
    if (api.isDemo()) {
      wx.showModal({ title: '当前为设计演示', content: '演示门锁不会发出开门指令。连接云环境并完成住户授权后，才能操作真实设备。', showCancel: false });
      return;
    }
    this.setData({ confirming: true });
    const version = this._viewVersion || 0;
    let confirmationUsed = false;
    const displayNames = buildAccessCards({ locks: this.data.locks, residences: this.data.residences,
      ownHouseIds: this.data.ownHouseIds, defaultGate: this.data.defaultGate })
      .filter(row => row.canOpen && row.deviceId === deviceId).map(row => row.name);
    const doorName = displayNames.length === 1 ? displayNames[0] : '门锁';
    wx.showModal({
      title: '确认开门',
      content: `确认打开“${doorName}”吗？请确认门前情况。`,
      confirmText: '确认开门',
      confirmColor: '#ff2148',
      success: async result => {
        if (confirmationUsed) return;
        confirmationUsed = true;
        if (version !== (this._viewVersion || 0) || this._destroyed) return;
        if (!result.confirm) { this.setData({ confirming: false }); return; }
        if (!await this.requirePrivate('开门') || !this.canUsePrivate(loginEpoch)) return;
        if (version !== (this._viewVersion || 0) || this._destroyed) return;
        if (this.data.pendingId) { this.setData({ confirming: false }); return; }
        if (!currentLock()) {
          this.setData({ confirming: false });
          wx.showToast({ title: '门锁信息已变化，请重新选择', icon: 'none' }); return;
        }
        this.setData({ confirming: false, pendingId: deviceId });
        try {
          let response = await api.unlockDevice(authorizedLock);
          if (version !== (this._viewVersion || 0) || this._destroyed) return;
          if (!await this.requirePrivate('查看开门结果') || !this.canUsePrivate(loginEpoch)) return;
          if (version !== (this._viewVersion || 0) || this._destroyed) return;
          if (authorizedLock.platform === 'hikvision' && response && response.data && response.data.commandId) {
            response = await this.followDoorCommand(response, { version, loginEpoch, currentLock });
            if (!response || version !== (this._viewVersion || 0) || this._destroyed || !this.canUsePrivate(loginEpoch)) return;
          }
          const message = response && (typeof response.msg === 'string' && response.msg.trim() ? response.msg
            : typeof response.message === 'string' && response.message.trim() ? response.message : '');
          const state = response && response.data && response.data.status;
          const accepted = state === 'COMMAND_ACCEPTED';
          const unresolved = response && response.observationTimedOut || state === 'UNKNOWN_NO_RETRY';
          const rejected = ['DEVICE_REJECTED','REPLAY_REJECTED','INVALID_COMMAND','INVALIDATED','EXPIRED'].includes(state);
          wx.showModal({ title: unresolved ? '结果未确认' : accepted ? '指令已接受' : rejected ? '开门未完成' : '开门请求已提交',
            content: message || (unresolved ? '结果暂未确认，请勿重复操作。' : accepted ? '设备已接受开门指令，请现场确认门锁响应。'
              : rejected ? '本次请求未完成，请联系物业；如门锁已有响应，请勿重复操作。' : '请确认门锁实际响应。'), showCancel: false });
          await this.load();
        } catch (err) {
          if (version === (this._viewVersion || 0) && !this._destroyed && this.canUsePrivate(loginEpoch)) {
            const reason = err && typeof err.message === 'string' && err.message.trim() ? err.message.trim().slice(0, 120) : '';
            wx.showModal({ title: '开门未完成', content: reason ? `原因：${reason}\n如门锁已有响应，请勿重复操作。`
              : '暂时无法完成开门，请稍后重试或联系物业；如门锁已有响应，请勿重复操作。', showCancel: false });
          }
        } finally {
          if (version === (this._viewVersion || 0) && !this._destroyed) this.setData({ pendingId: '' });
        }
      },
      fail: () => {
        if (confirmationUsed) return;
        confirmationUsed = true;
        if (version === (this._viewVersion || 0) && !this._destroyed) this.setData({ confirming: false });
      },
    });
  },
  async openFamily() {
    if (!await this.requirePrivate('查看家庭成员') || !this.canUsePrivate()) return;
    if (this.data.familyLoading) return;
    const version = this._viewVersion || 0;
    this.setData({ familyOpen: true, familyLoading: true, familyError: '' });
    const tab = this.getTabBar && this.getTabBar();
    if (tab) tab.setData({ modalOpen: true });
    try {
      const family = await api.listFamily();
      if (version !== (this._viewVersion || 0) || this._destroyed) return;
      if (!await this.requirePrivate('查看家庭成员') || !this.canUsePrivate()) return;
      if (version !== (this._viewVersion || 0) || this._destroyed) return;
      this.setData({ family: family || [] });
    } catch (err) {
      if (version === (this._viewVersion || 0) && !this._destroyed) this.setData({ family: [], familyError: '家庭成员暂时无法加载，请稍后重试或联系物业。' });
    } finally {
      if (version === (this._viewVersion || 0) && !this._destroyed) this.setData({ familyLoading: false });
    }
  },
  closeFamily() {
    this.setData({ familyOpen: false });
    const tab = this.getTabBar && this.getTabBar();
    if (tab) tab.setData({ modalOpen: false });
  },
  onHide() { this._viewVersion = (this._viewVersion || 0) + 1; this.cancelDoorCommandWatch(); this.closeFamily(); },
  onUnload() { this._destroyed = true; this._viewVersion = (this._viewVersion || 0) + 1; this.cancelDoorCommandWatch(); },
  stopBubble() {},
  async addFamily() {
    const loginEpoch = typeof api.getLoginEpoch === 'function' ? api.getLoginEpoch() : null;
    if (!await this.requirePrivate('添加家庭成员') || !this.canUsePrivate()) return;
    if (!this.canUsePrivate(loginEpoch) || this._destroyed) return;
    this.closeFamily();
    wx.navigateTo({ url: '/pages/family/index' });
  },
});
