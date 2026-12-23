const api = require('../../services/api');
const { getNavigationLayout } = require('../../utils/layout');
const { requireLogin, canActNow } = require('../../utils/require-login');

const safeId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const changeErrors = {
  PASSWORD_RATE_LIMIT: '修改次数已达上限，请稍后再试。',
  LEASE_REQUIRED: '租约不在有效期内，请联系物业。',
  ACCESS_DENIED: '没有该房门的有效授权，请联系物业。',
  CREDENTIAL_REVISION_CONFLICT: '密码记录已变化，请重新读取后再试。',
  PROVIDER_CONFIGURATION_REQUIRED: '房门改密服务尚未配置，请联系物业。'
};
const messages = {
  COMMAND_ACCEPTED: '设备接口已确认本次请求，实际密码效果待现场核实。',
  DEVICE_REJECTED: '设备拒绝本次请求，请联系物业核查。',
  UNKNOWN_NO_RETRY: '结果未确认，不能重新提交；请联系物业核查。',
  PREPARED: '请求已受理，请查询状态，不要重复提交。',
  EXECUTING: '请求正在处理，请查询状态，不要重复提交。',
  INVALIDATED: '资格或绑定已变化，本次请求停止。',
  EXPIRED: '本次请求已过期，未确认密码已生效。'
};

Page({
  data: { statusBarHeight: 20, navHeight: 44, navSideWidth: 104, deviceName: '房门开锁密码',
    featureUnavailable: false, loading: false, busy: false, enabled: false, pin: '', credentials: [], selectedIndex: -1,
    error: '', notice: '', commandId: '', unresolved: false },
  onLoad(options) {
    this.setData(getNavigationLayout());
    this._version = 1; this._hidden = false; this._deviceId = '';
    if (this.blockUnavailable()) return;
    const value = options && options.id;
    try { this._deviceId = decodeURIComponent(value || ''); } catch (_) {}
    if (!safeId(this._deviceId)) { this.setData({ error: '请选择服务端已授权的房门' }); return; }
    return this.load();
  },
  onResize() { this.setData(getNavigationLayout()); },
  onShow() { if (this._hidden) { this._hidden = false; return this.load(); } },
  onHide() { this._hidden = true; this._version += 1; this.setData({ pin: '', credentials: [], selectedIndex: -1,
    commandId: '', notice: '', unresolved: false, enabled: false, busy: false, loading: false }); },
  onUnload() { this._hidden = true; this._version += 1; this.setData({ pin: '' }); },
  back() { wx.navigateBack({ delta: 1 }); },
  current(stamp) { return !this._hidden && stamp.version === this._version && canActNow(api, stamp.epoch); },
  async session(action) {
    if (this.blockUnavailable()) return null;
    const stamp = { version: this._version, epoch: api.getLoginEpoch() };
    if (!await requireLogin(api, action) || !this.current(stamp)) return null;
    return stamp;
  },
  blockUnavailable() {
    if (typeof api.lockCredentialEnabled !== 'function' || api.lockCredentialEnabled()) return false;
    this.setData({ featureUnavailable: true, loading: false, busy: false, enabled: false, pin: '', credentials: [], selectedIndex: -1, commandId: '', error: '', notice: '' });
    return true;
  },
  async load() {
    if (this.blockUnavailable()) return;
    if (this.data.loading || !safeId(this._deviceId)) return;
    const stamp = await this.session('管理房门开锁密码');
    if (!stamp) { this.setData({ pin: '', credentials: [], enabled: false }); return; }
    this.setData({ loading: true, error: '', pin: '', enabled: false });
    try {
      const overview = await api.getAccessOverview();
      if (!this.current(stamp)) return;
      const rows = (overview.locks || []).filter(row => row && row.deviceId === this._deviceId && row.id === this._deviceId);
      const lock = rows.length === 1 && rows[0];
      if (!lock || lock.platform !== 'ttlock' || lock.type !== 'unit' || !lock.houseId || lock.houseId === 'public' || lock.canManagePassword !== true) throw new Error('当前房门没有可用的通通锁密码管理资格，请联系物业');
      const credentials = (await api.listLockCredentials(this._deviceId)).filter(row => row.status === 'ACTIVE');
      if (!this.current(stamp)) return;
      this.setData({ credentials, deviceName: lock.name || '我的房门', enabled: credentials.length > 0 && api.lockCredentialEnabled(),
        selectedIndex: credentials.length === 1 ? 0 : -1,
        error: credentials.length ? '' : '当前租约下暂无本人可修改的房门密码，请联系物业核对。' });
    } catch (error) {
      if (this.current(stamp)) this.setData({ credentials: [], enabled: false, error: changeErrors[error.code] || error.message || '密码管理暂不可用' });
    } finally { if (this.current(stamp)) this.setData({ loading: false }); }
  },
  onPin(event) { this.setData({ pin: typeof event.detail.value === 'string' ? event.detail.value : '' }); },
  selectCredential(event) {
    const index = Number(event.detail.value);
    this.setData({ selectedIndex: Number.isSafeInteger(index) && index >= 0 && index < this.data.credentials.length ? index : -1, pin: '' });
  },
  async submit() {
    if (this.data.busy || this.data.unresolved) return;
    const stamp = await this.session('管理房门开锁密码');
    if (!stamp) { this.setData({ pin: '', credentials: [], enabled: false }); return; }
    if (this.data.busy || this.data.unresolved) return;
    if (!this.data.enabled || !api.residentAccessEnabled()) { this.setData({ pin: '', error: '设备操作暂未开放，请联系物业' }); return; }
    const row = this.data.credentials[this.data.selectedIndex];
    let secret = this.data.pin;
    let attempted = false;
    this.setData({ pin: '', error: '', busy: true });
    try {
      if (!/^\d{6,10}$/.test(secret)) throw new Error('请输入6–10位数字门锁密码，具体能力以门锁为准');
      if (!row || !safeId(row.credentialId) || row.status !== 'ACTIVE') throw new Error('请先选择本人有效的密码记录');
      const confirmed = await new Promise(resolve => {
        let done = false;
        const finish = answer => { if (!done) { done = true; resolve(answer); } };
        wx.showModal({ title: '确认房门密码操作', content: '确认修改「' + this.data.deviceName + '」的开锁密码？有效期不超过租期，账号密码不变。',
          success: answer => finish(answer.confirm === true), fail: () => finish(false) });
      });
      if (!confirmed || !this.current(stamp)) return;
      const payload = { action: 'change', credentialId: row.credentialId, revision: row.revision, pin: secret, deviceId: this._deviceId,
        requestId: `pin_${Date.now().toString(36)}_${Math.random().toString(36).slice(2,14)}` };
      let result;
      try { attempted = true; result = await api.changeLockCredential(payload); }
      finally { payload.pin = ''; secret = ''; }
      if (!this.current(stamp)) return;
      const unresolved = result.persistenceVerified === false || ['UNKNOWN_NO_RETRY','PREPARED','EXECUTING'].includes(result.status);
      this.setData({ commandId: result.commandId, unresolved, notice: result.persistenceVerified === false
        ? '设备调用后记录未完整保存，请联系物业核查；勿重复提交。' : messages[result.status] || '结果待核，不会自动重发。' });
      if (!unresolved) await this.load();
    } catch (error) {
      if (this.current(stamp)) {
        const known = Object.hasOwn(changeErrors, error.code) && changeErrors[error.code];
        this.setData({ error: known || (attempted ? '结果未确认，请联系物业核查，勿重复提交。' : error.message),
          unresolved: attempted && !known, enabled: attempted ? false : this.data.enabled });
      }
    } finally { secret = ''; if (this.current(stamp)) this.setData({ pin: '', busy: false }); }
  },
  async refreshCommand() {
    if (!this.data.commandId || this.data.busy) return;
    const stamp = await this.session('查询门锁密码请求');
    if (!stamp) return;
    this.setData({ busy: true });
    try {
      const result = await api.getLockCredentialStatus(this.data.commandId);
      if (!this.current(stamp)) return;
      const unresolved = result.persistenceVerified === false || ['UNKNOWN_NO_RETRY','PREPARED','EXECUTING'].includes(result.status);
      this.setData({ unresolved, notice: result.persistenceVerified === false
        ? '设备调用后记录未完整保存，请联系物业核查；勿重复提交。' : messages[result.status] || '结果待核，不会自动重发。', error: '' });
      if (!unresolved) await this.load();
    } catch (_) { if (this.current(stamp)) this.setData({ notice: '状态暂未确认，请联系物业；不会重发密码操作。' }); }
    finally { if (this.current(stamp)) this.setData({ busy: false, pin: '' }); }
  }
});
