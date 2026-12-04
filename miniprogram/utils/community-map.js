const community = require('../config/community');

function showAddress(api) {
  api.showModal({
    title: '暂时无法打开地图',
    content: `${community.address}\n地图定位为赛美科技园，A栋入口请现场确认。可复制地址到地图搜索。`,
    confirmText: '复制地址',
    cancelText: '关闭',
    success(result) {
      if (result.confirm) api.setClipboardData({ data: community.address });
    },
  });
}

function openCommunityMap(api = wx) {
  if (typeof api.openLocation !== 'function') {
    showAddress(api);
    return;
  }
  try {
    api.openLocation({
      latitude: community.latitude,
      longitude: community.longitude,
      scale: 18,
      name: community.mapName,
      address: community.mapAddress,
      fail() { showAddress(api); },
    });
  } catch (_) {
    showAddress(api);
  }
}

module.exports = { community, openCommunityMap };
