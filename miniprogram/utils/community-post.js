function toCommunityPost(item, index) {
  const likes = Number(item.likes || item.likeCount || 0);
  return {
    id: String(item._id || item.id || `post-${index}`),
    title: item.title || item.name || '社区生活分享',
    cover: item.cover || item.image || item.coverImage || (item.images && item.images[0]) || '',
    author: typeof item.author === 'string' ? item.author : ((item.author && item.author.name) || '社区小管家'),
    avatar: item.avatar || (item.author && item.author.avatar) || '/assets/home-avatar.png',
    likes: Number.isFinite(likes) && likes >= 0 ? likes : 0,
    tags: Array.isArray(item.tags) ? item.tags.slice(0, 3) : [],
    description: [item.content, item.description, item.summary].find(text => typeof text === 'string' && text.trim()) || '',
    houseId: item.houseId || '',
    vrUrl: typeof item.vrUrl === 'string' && /^https:\/\//.test(item.vrUrl) ? item.vrUrl : '',
  };
}

module.exports = { toCommunityPost };
