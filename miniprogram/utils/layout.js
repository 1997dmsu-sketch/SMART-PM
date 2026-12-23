// Native navigation dimensions are pixels, independent of rpx scaling.
function px(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string' && value.trim()) return Number(value);
  return NaN;
}

function readWindowInfo(api) {
  if (!api) return {};
  let info = {};
  if (typeof api.getWindowInfo === 'function') {
    try {
      const value = api.getWindowInfo();
      if (value && typeof value === 'object') info = value;
    } catch (_) {}
  }
  const width = px(info.windowWidth);
  const status = px(info.statusBarHeight);
  const incomplete = !(Number.isFinite(width) && width > 0) || !Number.isFinite(status);
  if (incomplete && typeof api.getSystemInfoSync === 'function') {
    try {
      const fallback = api.getSystemInfoSync();
      if (fallback && typeof fallback === 'object') {
        const merged = { ...fallback };
        if (Number.isFinite(width) && width > 0) merged.windowWidth = info.windowWidth;
        if (Number.isFinite(status)) merged.statusBarHeight = info.statusBarHeight;
        info = merged;
      }
    } catch (_) {}
  }
  return info;
}

function readCapsule(api) {
  if (!api || typeof api.getMenuButtonBoundingClientRect !== 'function') return null;
  try { return api.getMenuButtonBoundingClientRect() || null; } catch (_) { return null; }
}

function getNavigationLayout() {
  let api = null;
  try { api = typeof wx !== 'undefined' ? wx : null; } catch (_) {}
  const info = readWindowInfo(api);
  const measuredWidth = px(info.windowWidth);
  const hasWindowWidth = Number.isFinite(measuredWidth) && measuredWidth > 0;
  const width = hasWindowWidth ? measuredWidth : 375;
  const measuredStatus = px(info.statusBarHeight);
  // A real 0 (for example a full-screen reader layout) stays 0.
  const statusBarHeight = Number.isFinite(measuredStatus) ? Math.max(0, measuredStatus) : 20;
  const capsule = readCapsule(api);
  const capsuleLeft = px(capsule && capsule.left);
  const capsuleRight = px(capsule && capsule.right);
  const capsuleTop = px(capsule && capsule.top);
  const capsuleWidth = px(capsule && capsule.width);
  const capsuleHeight = px(capsule && capsule.height);
  const capsuleGap = capsuleTop - statusBarHeight;
  // Reject missing, partial or implausible rectangles and fall back to a
  // conservative side reserve instead of a percentage that collapses on 320px.
  const validCapsule = hasWindowWidth
    && Number.isFinite(capsuleLeft) && Number.isFinite(capsuleRight)
    && Number.isFinite(capsuleTop) && Number.isFinite(capsuleWidth) && Number.isFinite(capsuleHeight)
    && capsuleWidth > 0 && capsuleWidth <= 200
    && capsuleHeight > 0 && capsuleHeight <= 64
    && capsuleRight > capsuleLeft && capsuleRight - capsuleLeft <= 200
    && capsuleLeft >= 0 && capsuleRight <= width
    && capsuleLeft > width / 2
    && capsuleGap >= 0 && capsuleGap <= 44;
  const navHeight = validCapsule ? Math.max(44, capsuleHeight + 2 * capsuleGap) : 44;
  const fallbackSideWidth = Math.min(104, Math.max(103, width * 0.28), width / 2);
  const navSideWidth = validCapsule ? width - capsuleLeft + 8 : fallbackSideWidth;
  const contentColumns = width >= 1200 ? 4 : width >= 768 ? 3 : 2;
  return { statusBarHeight, navHeight, navSideWidth, windowWidth: width, contentColumns };
}
module.exports = { getNavigationLayout };
