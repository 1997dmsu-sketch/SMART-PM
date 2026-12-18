const api = require('../../services/api');
const { requireLogin, canActNow } = require('../../utils/require-login');
const { getNavigationLayout } = require('../../utils/layout');
const { community, openCommunityMap } = require('../../utils/community-map');
const SERVICES = [
  ['house','在线看房','house'], ['mall','智联商城','mall'], ['clean','家政保洁','clean'],
  ['neighbor','邻里互助','neighbor'], ['parcel','快递代收','parcel'], ['repair','便民维修','repair'], ['community','社区圈子','community'],
].map(([id,label,icon]) => ({ id, label, icon: `/assets/home-service-${icon}.png`, unavailable: !['house', 'community'].includes(id) }));
const PRICE_OPTIONS = [
  { label:'不限', value:'all' }, { label:'1500元以下', value:'low', priceMax:1500 },
  { label:'1500—3000元', value:'middle', priceMin:1500, priceMax:3000 },
  { label:'3000—5000元', value:'high', priceMin:3000, priceMax:5000 }, { label:'5000元以上', value:'premium', priceMin:5000 },
];
Page({
  data: {
    statusBarHeight:20, navHeight:44, navSideWidth:104, contentColumns:2,
    community:community.name, services:SERVICES, activeService:'house',
    searching:false, keyword:'', loading:true, error:'', columns:[[],[]], empty:false,
    isDemo:false, isTestPreset:false, total:0, page:1, hasMore:false, loadingMore:false, loadMoreError:false, filterOpen:false, filterKind:'all', filters:{ community:'', price:'all', roomType:'', rentType:'all' },
    draft:{ community:'',price:'all',roomType:'',rentType:'all' },
    areas:['不限'], prices:PRICE_OPTIONS,
    rooms:[{ label:'不限',value:'' },{ label:'1室',value:'1' },{ label:'2室',value:'2' },{ label:'3室',value:'3' },{ label:'4室',value:'4' }],
    rents:[{ label:'不限',value:'all' },{ label:'整租',value:'whole' },{ label:'合租',value:'shared' }],
    labels:{ area:'区域',price:'租金',room:'户型' },
  },
  onLoad() {
    this.setData({ ...getNavigationLayout(),isDemo:api.isDemo() });
    this.loadHouses();
  },
  onShow() {
    this.setData(getNavigationLayout());
    if (this.houses) this.applySearch();
    if (this.getTabBar && this.getTabBar()) this.getTabBar().setData({ selected:'life' });
  },
  onResize() {
    this.setData(getNavigationLayout());
    if (this.houses) this.applySearch();
  },
  onPullDownRefresh() { this.loadHouses().finally(() => wx.stopPullDownRefresh()); },
  buildQuery(page) {
    const filter = this.data.filters;
    const price = PRICE_OPTIONS.find(item => item.value === filter.price) || PRICE_OPTIONS[0];
    const query = { page, pageSize: 100 };
    if (filter.community) query.community = filter.community;
    if (filter.roomType) query.roomType = filter.roomType;
    if (filter.rentType !== 'all') query.rentType = filter.rentType;
    if (price.priceMin !== undefined) query.priceMin = price.priceMin;
    if (price.priceMax !== undefined) query.priceMax = price.priceMax;
    return query;
  },
  mapHouses(list) {
    return (Array.isArray(list) ? list : []).map((item, index) => ({
      id:String(item._id || item.id || `house-${index}`), houseId:item.houseId || item.id || item._id || '',
      title:item.title || item.name || '社区房源',
      cover:item.cover || item.image || item.coverImage || (item.images && item.images[0]) || '',
      area:item.isTestPreset === true ? item.area : (item.area || item.buildingArea || ''),
      areaText:item.isTestPreset === true && item.area === null ? '待配置' : ((item.area || item.buildingArea) ? `${item.area || item.buildingArea}㎡` : ''),
      rooms:item.isTestPreset === true ? item.layoutName : (item.rooms || item.layout || ''),
      orientation:item.orientation || item.direction || '', rentType:item.rentType || '',
      price:item.isTestPreset === true ? item.price : (item.price === undefined || item.price === null ? '面议' : item.price),
      priceText:item.isTestPreset === true && item.price === null ? '待配置' : (item.price === undefined || item.price === null ? '面议' : String(item.price)),
      hasPrice:item.price !== null && item.price !== undefined && item.price !== '' && Number.isFinite(Number(item.price)),
      isTestPreset:item.isTestPreset === true, canBook:item.isTestPreset !== true && item.canBook !== false,
      address:item.address || '', community:item.community || '',
      tags:Array.isArray(item.tags) ? item.tags.slice(0,3) : [], imageHeight:index%4===1?478:398,
    }));
  },
  async loadHouses() {
    const requestId = (this.requestId || 0) + 1;
    this.requestId = requestId;
    this.setData({ loading:true,error:'',page:1,hasMore:false,loadingMore:false });
    const query = this.buildQuery(1);
    try {
      let result = await api.listHouses(query);
      // Only the explicit, labelled local preset gets the larger local page.
      // Keep the existing live-cloud page size and its failure behaviour.
      const initialRows = Array.isArray(result) ? result : (result.houses || []);
      if ((result.isTestPreset === true || initialRows.some(item => item.isTestPreset === true)) && result.total > initialRows.length) {
        result = await api.listHouses({ ...query, pageSize:500 });
      }
      if (requestId !== this.requestId) return;
      const list = Array.isArray(result) ? result : (result.houses || []);
      this.houses = this.mapHouses(list);
      const total = result.total || list.length;
      const areas = [...new Set([...this.data.areas,...this.houses.map(item=>item.community).filter(Boolean)])];
      const isTestPreset = result.isTestPreset === true || list.some(item => item.isTestPreset === true);
      // 分页与计数：hasMore 依据服务端 total 与已加载条数比较，保证后页可达。
      this.setData({ total,areas,isTestPreset,community:community.name,page:1,hasMore:total > this.houses.length });
      this.applySearch();
    } catch(err) {
      if (requestId === this.requestId) {
        this.houses = [];
        this.setData({ error:err.message || '房源加载失败，请稍后重试',columns:[[],[]],empty:false,total:0,isTestPreset:false,community:community.name,hasMore:false });
      }
    } finally { if (requestId === this.requestId) this.setData({ loading:false }); }
  },
  async loadMore() {
    if (this.data.loading || this.data.loadingMore || !this.data.hasMore) return;
    const requestId = this.requestId;
    this.setData({ loadingMore:true, loadMoreError:false });
    const nextPage = (this.data.page || 1) + 1;
    try {
      const result = await api.listHouses(this.buildQuery(nextPage));
      // 旧回调保护：切筛选/重载会使 requestId 前进，过期分页结果直接丢弃。
      if (requestId !== this.requestId) return;
      const list = Array.isArray(result) ? result : (result.houses || []);
      const rows = this.mapHouses(list);
      // 去重：先页内去重，再与已加载合并，杜绝重复页/页内重复造成重复卡片。
      const seen = new Set((this.houses || []).map(item => item.id));
      const fresh = [];
      for (const item of rows) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        fresh.push(item);
      }
      this.houses = (this.houses || []).concat(fresh);
      const total = result.total || this.data.total;
      // 终止：无新增（空页或整页重复）即停止，避免 total 不降导致无限加载。
      const hasMore = fresh.length > 0 && total > this.houses.length;
      this.setData({ page:nextPage, total, hasMore });
      this.applySearch();
    } catch (err) {
      // 加载更多失败不得清空已加载列表；仅标记可重试，保留现有列表。
      if (requestId === this.requestId) this.setData({ loadMoreError:true });
    } finally {
      if (requestId === this.requestId) this.setData({ loadingMore:false });
    }
  },
  onReachBottom() { this.loadMore(); },
  applySearch() {
    const keyword = this.data.keyword.trim().toLowerCase();
    const houses = (this.houses || []).filter(item => !keyword || `${item.title} ${item.address} ${item.community}`.toLowerCase().includes(keyword));
    const count = this.data.contentColumns || 2;
    this.setData({ columns:Array.from({ length:count },(_,column)=>houses.filter((_,i)=>i%count===column)),empty:!houses.length });
  },
  toggleSearch() { this.setData({ searching:!this.data.searching }); if (!this.data.searching) { this.setData({ keyword:'' });this.applySearch(); } },
  onSearch(event) { this.setData({ keyword:event.detail.value }); this.applySearch(); },
  async chooseService(event) {
    const service=SERVICES.find(item=>item.id===event.currentTarget.dataset.id);
    if (!service || service.id==='house') return;
    if (service.id==='community') { wx.switchTab({ url:'/pages/home/index' }); return; }
    wx.showModal({ title:service.label,content:'未开发',showCancel:false,confirmColor:'#ff2450' });
  },
  openFilter(event) { this.setData({ filterOpen:true,filterKind:event.currentTarget.dataset.kind || 'all',draft:{ ...this.data.filters } }); },
  closeFilter() { this.setData({ filterOpen:false }); },
  stopTap() {},
  chooseOption(event) {
    const { key,value }=event.currentTarget.dataset;
    this.setData({ [`draft.${key}`]:value === '不限' ? '' : value });
  },
  resetFilter() { this.setData({ draft:{ community:'',price:'all',roomType:'',rentType:'all' } }); },
  applyFilter() {
    const filter={ ...this.data.draft };
    const price=PRICE_OPTIONS.find(item=>item.value===filter.price) || PRICE_OPTIONS[0];
    this.setData({ filters:filter,filterOpen:false,labels:{ area:filter.community || '区域',price:filter.price==='all'?'租金':price.label,room:filter.roomType?`${filter.roomType}室`:'户型' } });
    this.loadHouses();
  },
  clearFilter() {
    this.setData({ filters:{ community:'',price:'all',roomType:'',rentType:'all' },keyword:'',labels:{ area:'区域',price:'租金',room:'户型' } });
    this.loadHouses();
  },
  openHouse(event) { wx.navigateTo({ url:`/pages/rental/index?id=${encodeURIComponent(event.currentTarget.dataset.id)}` }); },
  async bookHouse(event) {
    if (!(await requireLogin(api, '预约看房')) || !canActNow(api)) return;
    const house = (this.houses || []).find(item => item.id === event.currentTarget.dataset.id);
    const houseId = event.currentTarget.dataset.houseId || (house && house.houseId);
    if (!houseId) return;
    const title = house ? house.title : '预约看房';
    wx.navigateTo({ url:`/pages/appointment/index?houseId=${encodeURIComponent(houseId)}&title=${encodeURIComponent(title)}` });
  },
  showCommunity() { openCommunityMap(wx); },
});
