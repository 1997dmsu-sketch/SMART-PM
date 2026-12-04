const api = require('../../services/api');
const { hasLogin, requireLogin, canActNow } = require('../../utils/require-login');
const { getNavigationLayout } = require('../../utils/layout');
const { community, openCommunityMap } = require('../../utils/community-map');
const FOLLOW_KEY = 'smart-pm-followed-posts';
function imageOf(item) {
  return item.cover || item.image || item.coverImage || (item.images && item.images[0]) || '';
}
Page({
  data: {
    statusBarHeight: 20, navHeight: 44, navSideWidth: 104, contentColumns: 2,
    activeTab: 'discover', searching: false, keyword: '',
    loading: true, error: '', columns: [[], []], isDemo: false, empty: false,
    community: community.name,
  },
  onLoad() {
    this._unloaded = false;
    this.setData({ ...getNavigationLayout(), isDemo: api.isDemo() });
    this.loadContent();
  },
  onUnload() {
    this._unloaded = true;
    this._contentRevision = (this._contentRevision || 0) + 1;
    this._filterRevision = (this._filterRevision || 0) + 1;
  },
  onShow() {
    this.setData(getNavigationLayout());
    if (this.getTabBar && this.getTabBar()) this.getTabBar().setData({ selected: 'home' });
    if (this.posts) return this.applyFilter();
  },
  onResize() {
    this.setData(getNavigationLayout());
    if (this.posts) return this.applyFilter();
  },
  onPullDownRefresh() {
    const request = this.loadContent();
    const revision = this._contentRevision;
    return request.finally(() => {
      if (!this._unloaded && revision === this._contentRevision) wx.stopPullDownRefresh();
    });
  },
  async loadContent() {
    if (this._unloaded) return;
    const revision = this._contentRevision = (this._contentRevision || 0) + 1;
    // A new request also supersedes filtering that is still awaiting login state.
    this._filterRevision = (this._filterRevision || 0) + 1;
    const isCurrent = () => !this._unloaded && revision === this._contentRevision;
    this.setData({ loading: true, error: '' });
    try {
      const result = await api.listContent('share');
      if (!isCurrent()) return;
      const list = Array.isArray(result) ? result : (result.data || []);
      this.posts = list.map((item, index) => ({
        id: String(item._id || item.id || `post-${index}`),
        title: item.title || item.name || '社区生活分享',
        cover: imageOf(item),
        author: typeof item.author === 'string' ? item.author : ((item.author && item.author.name) || '社区小管家'),
        avatar: item.avatar || (item.author && item.author.avatar) || '/assets/home-avatar.png',
        likes: Number(item.likes || item.likeCount || 0),
        tags: Array.isArray(item.tags) ? item.tags.slice(0, 3) : [],
        description: item.description || item.content || item.summary || '',
        imageHeight: index % 4 === 1 ? 478 : 398,
        houseId: item.houseId || '',
        vrUrl: typeof item.vrUrl === 'string' && /^https:\/\//.test(item.vrUrl) ? item.vrUrl : '',
      }));
      await this.applyFilter();
    } catch (err) {
      if (!isCurrent()) return;
      this.setData({ error: err.message || '内容加载失败，请稍后重试', columns: [[], []], empty: false });
    } finally { if (isCurrent()) this.setData({ loading: false }); }
  },
  async applyFilter() {
    if (this._unloaded) return;
    const revision = this._filterRevision = (this._filterRevision || 0) + 1;
    const authenticated = (await hasLogin(api)) && canActNow(api);
    if (this._unloaded || revision !== this._filterRevision) return;
    // Public browsing stays open without a modal; signed-out visitors do not
    // read or display the previous user's personalized follow cache.
    const followed = authenticated ? (wx.getStorageSync(FOLLOW_KEY) || []) : [];
    const keyword = this.data.keyword.trim().toLowerCase();
    const posts = (this.posts || []).map(item => ({ ...item, followed: followed.includes(item.id), displayLikes: item.likes + (followed.includes(item.id) ? 1 : 0) }))
      .filter(item => this.data.activeTab !== 'follow' || item.followed)
      .filter(item => !keyword || `${item.title} ${item.author} ${item.tags.join(' ')}`.toLowerCase().includes(keyword));
    const count = this.data.contentColumns || 2;
    this.setData({ columns: Array.from({ length: count }, (_, column) => posts.filter((_, i) => i % count === column)), empty: !posts.length });
  },
  async switchTab(event) {
    const tab = event.currentTarget.dataset.tab;
    if (tab === 'follow' && (!(await requireLogin(api, '查看关注内容')) || !canActNow(api))) return;
    this.setData({ activeTab: tab });
    return this.applyFilter();
  },
  toggleSearch() { this.setData({ searching: !this.data.searching }); if (!this.data.searching) { this.setData({ keyword: '' }); return this.applyFilter(); } },
  onSearch(event) { this.setData({ keyword: event.detail.value }); return this.applyFilter(); },
  async toggleFollow(event) {
    if (!(await requireLogin(api, '关注内容')) || !canActNow(api)) return;
    const id = event.currentTarget.dataset.id;
    const followed = wx.getStorageSync(FOLLOW_KEY) || [];
    wx.setStorageSync(FOLLOW_KEY, followed.includes(id) ? followed.filter(item => item !== id) : [...followed, id]);
    return this.applyFilter();
  },
  openPost(event) {
    const post = (this.posts || []).find(item => item.id === event.currentTarget.dataset.id);
    if (!post) return;
    if (post.houseId) { wx.navigateTo({ url: `/pages/rental/index?id=${encodeURIComponent(post.houseId)}` }); return; }
    this.setData({ selectedPost: post });
  },
  openVR() {
    const post = this.data.selectedPost;
    if (post && post.vrUrl) wx.navigateTo({url:`/pages/vr/index?id=${encodeURIComponent(post.id)}`});
  },
  closePost() { this.setData({ selectedPost: null }); },
  stopTap() {},
  previewPostImage() {
    const post = this.data.selectedPost;
    if (post && post.cover) wx.previewImage({ current: post.cover, urls: [post.cover] });
  },
  showCommunity() { openCommunityMap(wx); },
});
