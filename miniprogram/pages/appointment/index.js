const api = require('../../services/api');
const { requireLogin, hasLogin, canActNow } = require('../../utils/require-login');
const { getNavigationLayout } = require('../../utils/layout');

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
const STATUS_TEXT = { BOOKED: '已预约', CANCELLED: '已取消', EXPIRED: '已过期', COMPLETED: '已完成' };
const PIN_TEXT = { ISSUED: '已生成', FAILED: '生成失败', REVOKED: '已撤销', REVOKE_PENDING: '撤销待确认', NONE: '无' };
const ERROR_TEXT = {
  SLOT_FULL: '该时段已约满，请选择其他时段',
  SLOT_UNAVAILABLE: '该时段已不可预约，请刷新后重新选择',
  SLOT_ENDED: '该时段已结束，请刷新后重新选择',
  SLOT_NOT_FOUND: '该时段已失效，请刷新后重新选择',
  ALREADY_BOOKED: '您已有进行中的看房预约，请在“我的预约”中查看或取消',
  PHONE_REQUIRED: '请先绑定手机号后再预约',
  AUTH_REQUIRED: '请先登录后再操作',
  WX_IDENTITY_REQUIRED: '请先登录后再操作',
  USER_IDENTITY_INVALID: '登录状态已失效，请重新登录',
  PERMISSION_DENIED: '当前账号无法执行此操作',
  INVALID_INPUT: '时段信息无效，请刷新后重新选择',
};
const BEIJING_OFFSET = 8 * 60 * 60 * 1000;
function pad(value) { return String(value).padStart(2, '0'); }
function beijingDate(ms) { return new Date(ms + BEIJING_OFFSET); }
function dayKey(ms) { const d = beijingDate(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; }
function dayLabel(ms) { const d = beijingDate(ms); return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日 周${WEEK[d.getUTCDay()]}`; }
function timeLabel(ms) { const d = beijingDate(ms); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; }
function rangeText(startAt, endAt) { return `${dayLabel(startAt)} ${timeLabel(startAt)}–${timeLabel(endAt)}`; }
function errorText(error, fallback) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  return (code && ERROR_TEXT[code]) || fallback;
}
function validSlot(slot) {
  return Boolean(slot) && typeof slot === 'object'
    && typeof slot.slotId === 'string' && slot.slotId.length > 0
    && typeof slot.roomId === 'string' && typeof slot.houseId === 'string'
    && Number.isSafeInteger(slot.startAt) && slot.startAt > 0
    && Number.isSafeInteger(slot.endAt) && slot.endAt > slot.startAt
    && Number.isSafeInteger(slot.capacity) && slot.capacity >= 0
    && Number.isSafeInteger(slot.booked) && slot.booked >= 0
    && Number.isSafeInteger(slot.remaining) && slot.remaining >= 0;
}
function groupSlots(slots, now) {
  const groups = [];
  const index = new Map();
  for (const slot of slots) {
    if (!(slot.endAt > now)) continue;
    const key = dayKey(slot.startAt);
    if (!index.has(key)) { index.set(key, { key, label: dayLabel(slot.startAt), slots: [] }); groups.push(index.get(key)); }
    const full = !(slot.remaining > 0);
    const inProgress = slot.startAt <= now && now < slot.endAt;
    index.get(key).slots.push({ ...slot, full, inProgress,
      selectable: !full && slot.endAt > now,
      statusText: full ? '已约满' : (inProgress ? '当前时段' : '可预约'),
      timeText: `${timeLabel(slot.startAt)}–${timeLabel(slot.endAt)}` });
  }
  return groups;
}

Page({
  data: {
    statusBarHeight: 20, navHeight: 44, navSideWidth: 104, houseId: '', title: '预约看房',
    loading: true, loaded: false, loadError: '', error: '', notice: '', groups: [], booking: false,
    appointment: null, pin: '', pinVisible: false, pinValidText: '', pinStatusText: '',
    myAppointments: [],
  },
  onLoad(options = {}) {
    options = options || {};
    let title = '预约看房';
    if (typeof options.title === 'string' && options.title) {
      try { title = decodeURIComponent(options.title); } catch (_) {}
    }
    this.houseId = options.houseId || '';
    this._firstShow = true;
    this.setData({ houseId: this.houseId,
      title,
      ...getNavigationLayout() });
    return this.load();
  },
  onResize() { this.setData(getNavigationLayout()); },
  onShow() {
    if (this._firstShow) { this._firstShow = false; return; }
    return this.load();
  },
  async load() {
    const seq = this._loadSeq = (this._loadSeq || 0) + 1;
    this.setData({ loading: true, loaded: false, loadError: '', error: '', groups: [] });
    try {
      const data = await api.listViewingSlots(this.houseId);
      const slots = data && Array.isArray(data.slots) ? data.slots : null;
      if (!slots || !slots.every(validSlot)) throw new Error('INVALID_VIEWING_SLOTS');
      if (seq !== this._loadSeq) return;
      this.setData({ groups: groupSlots(slots, Date.now()), loading: false, loaded: true });
    } catch (_) {
      if (seq !== this._loadSeq) return;
      this.setData({ groups: [], loading: false, loaded: false,
        loadError: '时段加载失败，请检查网络后重试' });
    }
    if (seq !== this._loadSeq) return;
    await this.loadMy();
  },
  async loadMy() {
    const seq = this._mySeq = (this._mySeq || 0) + 1;
    if (!(await hasLogin(api)) || seq !== this._mySeq) return;
    try {
      const data = await api.myViewingAppointments();
      if (seq !== this._mySeq) return;
      const myAppointments = (data.appointments || []).map(item => ({ ...item,
        rangeText: rangeText(item.startAt, item.endAt),
        statusText: STATUS_TEXT[item.status] || item.status,
        pinStatusText: PIN_TEXT[item.pin && item.pin.status] || '无' }));
      this.setData({ myAppointments });
    } catch (_) { /* 未登录或暂不可用时保持空列表 */ }
  },
  retry() { return this.load(); },
  refresh() { return this.load(); },
  selectableSlot(slotId) {
    for (const group of this.data.groups || []) {
      for (const slot of group.slots || []) {
        if (slot.slotId === slotId) {
          return slot.selectable === true && slot.remaining > 0 && slot.endAt > Date.now();
        }
      }
    }
    return false;
  },
  async book(event) {
    const slotId = event && event.currentTarget && event.currentTarget.dataset
      ? event.currentTarget.dataset.id : '';
    if (this.data.booking || this._bookingInFlight) return;
    if (this.data.loading || !this.data.loaded || !slotId) return;
    if (!this.selectableSlot(slotId)) return;
    this._bookingInFlight = true;
    try {
      if (!(await requireLogin(api, '预约看房')) || !canActNow(api)) return;
      if (this.data.loading || !this.data.loaded || !this.selectableSlot(slotId)) return;
      this.setData({ booking: true, error: '', notice: '', pin: '', pinVisible: false });
      try {
        const data = await api.bookViewing(slotId);
        const pin = data && typeof data.pin === 'string' ? data.pin : '';
        this.setData({ appointment: data.appointment, pin, pinVisible: Boolean(pin),
          pinValidText: data.appointment && data.appointment.pin ? rangeText(data.appointment.pin.validFrom, data.appointment.pin.validTo) : '',
          pinStatusText: PIN_TEXT[data.pinStatus] || data.pinStatus || '',
          notice: pin ? '预约成功。临时密码只显示这一次，请立即记录。'
            : (data.pinStatus === 'FAILED' ? '预约已创建，但临时密码生成失败；可稍后重新获取或联系物业。' : '预约已创建。') });
        await this.load();
      } catch (error) {
        this.setData({ error: errorText(error, '预约失败，请稍后重试') });
      } finally { this.setData({ booking: false }); }
    } finally { this._bookingInFlight = false; }
  },
  async reissue(event) {
    const appointmentId = event.currentTarget.dataset.id;
    if (!(await requireLogin(api, '重新生成密码')) || !canActNow(api)) return;
    try {
      const data = await api.reissueViewingPin(appointmentId);
      this.setData({ pin: data.pin, pinVisible: true, appointment: data.appointment,
        pinValidText: data.appointment && data.appointment.pin ? rangeText(data.appointment.pin.validFrom, data.appointment.pin.validTo) : '',
        pinStatusText: '已生成', notice: '已重新获取临时密码，仅显示这一次。' });
    } catch (error) { this.setData({ error: errorText(error, '重新生成失败，请稍后重试') }); }
  },
  async cancel(event) {
    const appointmentId = event.currentTarget.dataset.id;
    if (!(await requireLogin(api, '取消预约')) || !canActNow(api)) return;
    wx.showModal({ title: '取消预约', content: '取消后临时密码将失效，确定取消？', confirmColor: '#ff2148',
      success: async result => {
        if (!result.confirm) return;
        try {
          const data = await api.cancelViewing(appointmentId);
          this.setData({ notice: data && data.pinRevoked ? '预约已取消，临时密码已撤销。'
            : '预约已取消；临时密码会在预约时段结束后自动失效。',
          error: '', appointment: null, pin: '', pinVisible: false, pinValidText: '', pinStatusText: '' });
          await this.load();
        } catch (error) { this.setData({ error: errorText(error, '取消失败，请稍后重试') }); }
      } });
  },
  hidePin() { this.setData({ pinVisible: false, pin: '' }); },
  back() {
    if (getCurrentPages().length > 1) wx.navigateBack();
    else wx.switchTab({ url: '/pages/life/index' });
  },
});
