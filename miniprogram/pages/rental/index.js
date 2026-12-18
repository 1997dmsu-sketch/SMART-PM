const api = require('../../services/api');
const { requireLogin, hasLogin, canActNow } = require('../../utils/require-login');
const { getNavigationLayout } = require('../../utils/layout');
const FACILITIES = [
  { name: '冰箱', key: 'fridge', icon: '/assets/rental-fridge.png' },
  { name: '洗衣机', key: 'washer', icon: '/assets/rental-washer.png' },
  { name: '热水器', key: 'heater', icon: '/assets/rental-heater.png' },
  { name: '空调', key: 'aircon', icon: '/assets/rental-aircon.png' },
  { name: '阳台', key: 'balcony', icon: '/assets/rental-balcony.png' }
];
const validImage = value => typeof value === 'string' && /^(\/|https:\/\/|cloud:\/\/)/.test(value);
const formatPrice = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) ? String(Number(value)) : '待咨询';

function normalizeHouse(raw) {
  const house = Object.assign({}, raw);
  house.id = String(house.id || house._id || '');
  house.title = house.title || house.name || '房源详情';
  house.isTestPreset = house.isTestPreset === true;
  house.canBook = !house.isTestPreset && house.canBook !== false;
  house.hasPrice = house.price !== null && house.price !== undefined && house.price !== '' && Number.isFinite(Number(house.price));
  house.priceText = house.isTestPreset && !house.hasPrice ? '待配置' : formatPrice(house.price);
  house.payment = house.payment || (house.isTestPreset ? '待配置' : '待咨询');
  house.rooms = (house.isTestPreset && house.layoutName) || house.rooms || house.roomType || '待补充';
  house.areaText = house.area ? `${house.area}㎡` : (house.isTestPreset ? '待配置' : '待补充');
  house.orientation = house.orientation || '待补充';
  house.floorText = house.floor ? `${house.floor}${String(house.floor).includes('层') ? '' : '层'}` : '待补充';
  house.tags = Array.isArray(house.tags) ? house.tags : [];
  house.images = (Array.isArray(house.images) ? house.images : [house.cover || house.image]).filter(validImage);
  house.communityImages = (Array.isArray(house.communityImages) ? house.communityImages : []).filter(validImage);
  house.community = house.community || '小区信息待补充';
  house.nearby = house.nearby || house.address || '位置信息待补充';
  house.availableFrom = house.availableFrom || '入住时间待咨询';
  house.leaseTerm = house.leaseTerm || '租期与看房安排请咨询';
  house.agencyFee = house.agencyFee === undefined || house.agencyFee === null ? (house.isTestPreset ? '待配置' : '需咨询') : String(house.agencyFee);
  house.depositText = house.isTestPreset && (house.deposit === undefined || house.deposit === null) ? '待配置' : formatPrice(house.deposit);
  const facilities = Array.isArray(house.facilities) ? house.facilities : [];
  house.facilityItems = FACILITIES.map(item => Object.assign({}, item, { available: facilities.includes(item.name) || facilities.includes(item.key) }));
  return house;
}

Page({
  data: {
    loading: true, error: '', house: null, recommendations: [], demo: false,
    statusBarHeight: 20, navRowHeight: 44, navHeight: 64, navSideWidth: 104,
    scrolled: false, galleryMode: 'room', galleryImages: [], imageIndex: 0,
    favorite: false, activeSection: 'overview', appointmentOpen: false,
    appointmentDate: '', appointmentTime: '', minimumDate: '', formError: '',
    tabs: [{ id: 'overview', label: '租房简介' }, { id: 'lease', label: '租住详情' }, { id: 'facilities', label: '房屋简介' }, { id: 'community', label: '小区详情' }],
    questions: ['什么时候可以看房？', '价格还能再优惠一下吗？', '房子靠近商场吗？', '房源的采光怎么样？']
  },
  onLoad(options) {
    this.houseId = options.id || '';
    const today = new Date();
    const minimumDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    this.updateNavigationLayout();
    this.setData({ demo: api.isDemo(), minimumDate });
    this.load();
  },
  onHide() {
    this._needsRefresh = true;
    this._loadVersion = (this._loadVersion || 0) + 1;
    this.setData({ house: null, galleryImages: [], recommendations: [], appointmentOpen: false, loading: true });
  },
  onUnload() { this._loadVersion = (this._loadVersion || 0) + 1; },
  async onShow() {
    this.updateNavigationLayout();
    if (this._needsRefresh) {
      this._needsRefresh = false;
      return this.load();
    }
    const version = this._loadVersion;
    const loggedIn = await hasLogin(api);
    if (version !== this._loadVersion) return;
    if (!loggedIn) this.setData({ favorite: false, appointmentOpen: false });
    if (this.data.house) return this.loadFavorite();
  },
  onResize() { this.updateNavigationLayout(); },
  updateNavigationLayout() {
    const { statusBarHeight, navHeight: navRowHeight, navSideWidth } = getNavigationLayout();
    this.setData({ statusBarHeight, navRowHeight, navHeight: statusBarHeight + navRowHeight,
      navSideWidth: Math.max(navSideWidth, 104) });
  },
  async loadFavorite(version = this._loadVersion) {
    let favorites = [];
    if (await hasLogin(api) && canActNow(api)) {
      try { favorites = wx.getStorageSync('favorites') || []; } catch (_) {}
    }
    if (version !== this._loadVersion) return;
    this.setData({ favorite: Array.isArray(favorites) && favorites.some(item => item && item.id === this.houseId) });
  },
  onPullDownRefresh() { this.load().finally(() => wx.stopPullDownRefresh()); },
  onPageScroll(event) {
    const scrolled = event.scrollTop > 220;
    if (scrolled !== this.data.scrolled) this.setData({ scrolled });
  },
  async load() {
    const version = this._loadVersion = (this._loadVersion || 0) + 1;
    const current = () => version === this._loadVersion;
    const clear = { house: null, recommendations: [], galleryImages: [], favorite: false, appointmentOpen: false };
    this.setData({ ...clear, loading: true, error: '' });
    try {
      const raw = await api.getHouse(this.houseId);
      if (!current()) return;
      if (!raw) {
        this.setData({ loading: false });
        return;
      }
      const house = normalizeHouse(raw);
      house.hasPanorama = false;
      if (!this.data.demo && raw.community === '栖山苑' && raw.availableForRent === true) {
        const panorama = require('../../utils/qsy-panorama');
        house.hasPanorama = Boolean(panorama.source && panorama.canShow(raw, this.houseId));
      }
      this.houseId = house.id || this.houseId;
      const community = this.data.galleryMode === 'community' && house.communityImages.length > 0;
      const galleryImages = community ? house.communityImages : house.images;
      const imageIndex = Math.min(this.data.imageIndex || 0, Math.max(0, galleryImages.length - 1));
      this.setData({ house, galleryMode: community ? 'community' : 'room', galleryImages, imageIndex, loading: false });
      await this.loadFavorite(version);
      if (!current()) return;
      try {
        const result = await api.listHouses({ pageSize: 6 });
        if (!current()) return;
        const recommendations = (result.houses || []).filter(item => String(item.id || item._id) !== this.houseId);
        this.setData({ recommendations: recommendations.slice(0, 5).map(normalizeHouse) });
      } catch (_) {
        if (current()) this.setData({ recommendations: [] });
      }
    } catch (error) {
      if (current()) this.setData({ ...clear, loading: false, error: error.message || '房源加载失败，请稍后重试' });
    }
  },
  openPanorama() {
    const house = this.data.house;
    if (!house || !house.hasPanorama || house.id !== this.houseId) return;
    wx.navigateTo({ url: '/pages/panorama/index?id=' + encodeURIComponent(house.id) });
  },
  goBack() {
    if (getCurrentPages().length > 1) wx.navigateBack();
    else wx.switchTab({ url: '/pages/life/index' });
  },
  changeGallery(event) {
    const mode = event.currentTarget.dataset.mode;
    this.setData({ galleryMode: mode, galleryImages: mode === 'community' ? this.data.house.communityImages : this.data.house.images, imageIndex: 0 });
  },
  imageChanged(event) { this.setData({ imageIndex: event.detail.current }); },
  previewCommunity(event) {
    const urls = this.data.house.communityImages;
    if (urls.length) wx.previewImage({ current: event.currentTarget.dataset.src || urls[0], urls });
  },
  previewImage() {
    if (!this.data.galleryImages.length) return;
    wx.previewImage({ current: this.data.galleryImages[this.data.imageIndex], urls: this.data.galleryImages });
  },
  jumpTo(event) {
    const section = event.currentTarget.dataset.section;
    this.setData({ activeSection: section });
    wx.createSelectorQuery().select(`#section-${section}`).boundingClientRect().selectViewport().scrollOffset().exec(result => {
      if (result[0] && result[1]) wx.pageScrollTo({ scrollTop: Math.max(0, result[0].top + result[1].scrollTop - this.data.navHeight - 52), duration: 250 });
    });
  },
  async toggleFavorite() {
    if (!(await requireLogin(api, '收藏房源')) || !canActNow(api)) return;
    if (!this.data.house) return;
    try {
      let favorites = wx.getStorageSync('favorites') || [];
      if (!Array.isArray(favorites)) favorites = [];
      const next = !this.data.favorite;
      favorites = favorites.filter(item => item && item.id !== this.houseId);
      if (next) favorites.push({ id: this.houseId, title: this.data.house.title, cover: this.data.house.images[0] || '' });
      wx.setStorageSync('favorites', favorites);
      this.setData({ favorite: next });
      wx.showToast({ title: next ? '已关注此房源' : '已取消关注', icon: 'none' });
    } catch (_) { wx.showToast({ title: '保存失败，请重试', icon: 'none' }); }
  },
  bookingUnavailable() {
    if (this.data.house && this.data.house.canBook) return false;
    wx.showToast({ title:this.data.house && this.data.house.isTestPreset ? '测试房源仅供浏览，暂不可预约' : '此房源暂不可预约',icon:'none' });
    return true;
  },
  async openAppointment() {
    if (!(await requireLogin(api, '预约看房')) || !canActNow(api)) return;
    if (this.bookingUnavailable()) return;
    const title = this.data.house ? this.data.house.title : '预约看房';
    // viewing_slots are keyed by the house business id (`house.houseId`), not the
    // houses document `_id`; keep the document id as a fallback for legacy rows.
    const houseId = (this.data.house && this.data.house.houseId) || this.houseId;
    wx.navigateTo({ url: `/pages/appointment/index?houseId=${encodeURIComponent(houseId)}&title=${encodeURIComponent(title)}` });
  },
  closeAppointment() { this.setData({ appointmentOpen: false }); },
  stopPropagation() {},
  changeDate(event) { this.setData({ appointmentDate: event.detail.value }); },
  changeTime(event) { this.setData({ appointmentTime: event.detail.value }); },
  async saveAppointment(event) {
    if (!(await requireLogin(api, '保存预约')) || !canActNow(api)) return;
    if (this.bookingUnavailable()) return;
    const { name, phone, note } = event.detail.value;
    if (!String(name || '').trim()) { this.setData({ formError: '请填写联系人' }); return; }
    if (!/^1\d{10}$/.test(String(phone || '').trim())) { this.setData({ formError: '请填写有效的 11 位手机号' }); return; }
    if (!this.data.appointmentDate || !this.data.appointmentTime) { this.setData({ formError: '请选择看房日期和时间' }); return; }
    const scheduled = new Date(`${this.data.appointmentDate.replace(/-/g, '/')} ${this.data.appointmentTime}`);
    if (!Number.isFinite(scheduled.getTime()) || scheduled.getTime() <= Date.now()) { this.setData({ formError: '请选择未来的看房时间' }); return; }
    try {
      wx.setStorageSync(`smart-pm-appointment-${this.houseId}`, { houseId: this.houseId, name: name.trim(), phone: phone.trim(), date: this.data.appointmentDate, time: this.data.appointmentTime, note: note || '', status: 'local-draft', savedAt: Date.now() });
      this.setData({ appointmentOpen: false });
      wx.showModal({ title: '预约草稿已保存在本机', content: '尚未发送给物业。请通过电话联系或在线咨询，与工作人员确认看房安排。', showCancel: false });
    } catch (_) { this.setData({ formError: '草稿保存失败，请重试' }); }
  },
  async contactPhone() {
    if (!(await requireLogin(api, '电话咨询')) || !canActNow(api)) return;
    if (!this.data.house) return;
    if (this.data.house && this.data.house.isTestPreset) { wx.showToast({ title:'测试房源暂未配置联系电话',icon:'none' }); return; }
    if (this.data.demo) { wx.showModal({ title: '设计演示', content: '当前为演示房源，不会拨打电话。接入真实房源后可联系工作人员。', showCancel: false }); return; }
    const phone = String(this.data.house.phone || '').replace(/[\s-]/g, '');
    if (!/^(\+?86)?1\d{10}$|^0\d{9,11}$/.test(phone)) { wx.showToast({ title: '此房源暂未提供联系电话', icon: 'none' }); return; }
    wx.makePhoneCall({ phoneNumber: phone, fail: () => {} });
  },
  async consult() { if (!(await requireLogin(api, '在线咨询')) || !canActNow(api)) return; if (this.data.house && this.data.house.isTestPreset) { wx.showToast({ title:'测试房源仅供浏览，暂未开放咨询',icon:'none' }); return; } wx.switchTab({ url:'/pages/messages/index' }); },
  seeMore() { wx.switchTab({ url: '/pages/life/index' }); },
  openRecommendation(event) { wx.navigateTo({ url: `/pages/rental/index?id=${encodeURIComponent(event.currentTarget.dataset.id)}` }); },
  onShareAppMessage() {
    const house = this.data.house;
    return { title: house ? house.title : '宇宙物业智联 · 房源', path: `/pages/rental/index?id=${encodeURIComponent(this.houseId || '')}` };
  }
});
