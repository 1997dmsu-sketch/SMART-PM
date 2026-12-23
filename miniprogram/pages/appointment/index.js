const api = require('../../services/api');
const { requireLogin, hasLogin, canActNow } = require('../../utils/require-login');
const { getNavigationLayout } = require('../../utils/layout');

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
const STATUS_TEXT = { BOOKED: '已预约', CANCELLED: '已取消', EXPIRED: '已过期', COMPLETED: '已完成' };
const PIN_TEXT = { ISSUED: '已生成', FAILED: '生成失败', REVOKED: '已撤销', REVOKE_PENDING: '撤销待确认', NONE: '无' };
function pad(value) { return String(value).padStart(2, '0'); }
function dayKey(ms) { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function dayLabel(ms) { const d = new Date(ms); return `${d.getMonth() + 1}月${d.getDate()}日 周${WEEK[d.getDay()]}`; }
function timeLabel(ms) { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; }
function rangeText(startAt, endAt) { return `${dayLabel(startAt)} ${timeLabel(startAt)}–${timeLabel(endAt)}`; }

Page({
  data: {
    statusBarHeight: 20, navHeight: 44, navSideWidth: 104, houseId: '', title: '预约看房',
    loading: true, error: '', notice: '', groups: [], booking: false,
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
    this.setData({ houseId: this.houseId,
      title,
      ...getNavigationLayout() });
    this.load();
  },
  onResize() { this.setData(getNavigationLayout()); },
  async load() {
    this.setData({ loading: true, error: '' });
    try {
      const data = await api.listViewingSlots(this.houseId);
      const groups = [];
      const index = new Map();
      const now = Date.now();
      for (const slot of data.slots || []) {
        const key = dayKey(slot.startAt);
        if (!index.has(key)) { index.set(key, { key, label: dayLabel(slot.startAt), slots: [] }); groups.push(index.get(key)); }
        index.get(key).slots.push({ ...slot, inProgress: slot.startAt <= now && now < slot.endAt,
          timeText: `${timeLabel(slot.startAt)}–${timeLabel(slot.endAt)}` });
      }
      this.setData({ groups, loading: false });
    } catch (error) {
      this.setData({ error: error.message || '时段加载失败，请稍后重试', loading: false });
    }
    await this.loadMy();
  },
  async loadMy() {
    if (!(await hasLogin(api))) return;
    try {
      const data = await api.myViewingAppointments();
      const myAppointments = (data.appointments || []).map(item => ({ ...item,
        rangeText: rangeText(item.startAt, item.endAt),
        statusText: STATUS_TEXT[item.status] || item.status,
        pinStatusText: PIN_TEXT[item.pin && item.pin.status] || '无' }));
      this.setData({ myAppointments });
    } catch (_) { /* 未登录或暂不可用时保持空列表 */ }
  },
  async book(event) {
    const slotId = event.currentTarget.dataset.id;
    if (this.data.booking) return;
    if (!(await requireLogin(api, '预约看房')) || !canActNow(api)) return;
    this.setData({ booking: true, error: '', notice: '', pin: '', pinVisible: false });
    try {
      const data = await api.bookViewing(slotId);
      const pin = data.pin || '';
      this.setData({ appointment: data.appointment, pin, pinVisible: Boolean(pin),
        pinValidText: data.appointment && data.appointment.pin ? rangeText(data.appointment.pin.validFrom, data.appointment.pin.validTo) : '',
        pinStatusText: PIN_TEXT[data.pinStatus] || data.pinStatus || '',
        notice: pin ? '预约成功。临时密码只显示这一次，请立即记录。'
          : (data.pinStatus === 'FAILED' ? '预约已创建，但临时密码生成失败；可稍后重新获取或联系物业。' : '预约已创建。') });
      await this.load();
    } catch (error) {
      this.setData({ error: error.message || '预约失败，请稍后重试' });
    } finally { this.setData({ booking: false }); }
  },
  async reissue(event) {
    const appointmentId = event.currentTarget.dataset.id;
    if (!(await requireLogin(api, '重新生成密码')) || !canActNow(api)) return;
    try {
      const data = await api.reissueViewingPin(appointmentId);
      this.setData({ pin: data.pin, pinVisible: true, appointment: data.appointment,
        pinValidText: data.appointment && data.appointment.pin ? rangeText(data.appointment.pin.validFrom, data.appointment.pin.validTo) : '',
        pinStatusText: '已生成', notice: '已重新获取临时密码，仅显示这一次。' });
    } catch (error) { this.setData({ error: error.message || '重新生成失败' }); }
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
            : '预约已取消；临时密码会在预约时段结束后自动失效。' });
          await this.loadMy();
        } catch (error) { this.setData({ error: error.message || '取消失败' }); }
      } });
  },
  hidePin() { this.setData({ pinVisible: false, pin: '' }); },
  back() {
    if (getCurrentPages().length > 1) wx.navigateBack();
    else wx.switchTab({ url: '/pages/life/index' });
  },
});
