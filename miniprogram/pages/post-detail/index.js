const api = require('../../services/api');
const { toCommunityPost } = require('../../utils/community-post');

Page({
  data: { post: null, loading: true, error: '' },

  onLoad(options) {
    this.postId = typeof options?.id === 'string' ? options.id : '';
    try { this.decodedId = decodeURIComponent(this.postId); }
    catch (_) { this.decodedId = this.postId; }
    this.channel = this.getOpenerEventChannel?.();
    this.receivePost = post => {
      if (!this.matchesPost(post)) return;
      this.setData({ post, loading: false, error: '' });
    };
    this.channel?.on('post', this.receivePost);
  },

  onReady() {
    if (!this.data.post) return this.loadPost();
  },

  onUnload() {
    this.disposed = true;
    this.channel?.off('post', this.receivePost);
  },

  matchesPost(post) {
    return Boolean(!this.disposed && this.postId && post && !post.houseId
      && (post.id === this.postId || post.id === this.decodedId));
  },

  async loadPost() {
    if (this.disposed || this.data.post) return;
    if (!this.postId) {
      this.setData({ loading: false, error: '暂无这篇文章' });
      return;
    }
    this.setData({ loading: true, error: '' });
    try {
      const result = await api.listContent('share');
      if (this.disposed || this.data.post) return;
      const list = Array.isArray(result) ? result : (result.data || []);
      const post = list.map(toCommunityPost).find(item => this.matchesPost(item));
      this.setData(post
        ? { post, loading: false }
        : { loading: false, error: '暂无这篇文章' });
    } catch (_) {
      if (!this.disposed && !this.data.post) this.setData({ loading: false, error: '文章加载失败，请稍后重试' });
    }
  },

  previewCover() {
    const cover = this.data.post?.cover;
    if (cover) wx.previewImage({ current: cover, urls: [cover] });
  },

  openVR() {
    const post = this.data.post;
    if (post?.vrUrl) wx.navigateTo({ url: `/pages/vr/index?id=${encodeURIComponent(post.id)}` });
  },
});
