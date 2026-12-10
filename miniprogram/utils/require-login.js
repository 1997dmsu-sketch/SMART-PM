// UI login gate only. Server-side WeChat identity / house permissions remain
// authoritative; a modal or demo profile never grants cloud/device access.
let activePrompt = null;
let loginReturn = null;
let returnGeneration = 0;
const RETURN_TTL = 5 * 60 * 1000;
const RETURN_TABS = ['pages/home/index', 'pages/life/index', 'pages/unlock/index', 'pages/messages/index'];
const RETURN_PAGES = ['pages/rental/index', 'pages/property/index', 'pages/chat/index', 'pages/vr/index',
  'pages/checkin/index', 'pages/face-enroll/index', 'pages/family/index'];

function clearLoginReturn() {
  loginReturn = null;
  returnGeneration += 1;
}

function currentPage() {
  try {
    const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
    return Array.isArray(pages) && pages.length ? pages[pages.length - 1] : null;
  } catch (_) { return null; }
}

function isLoginSurface() {
  const page = currentPage();
  return Boolean(page && (page.route === 'pages/profile/index' || page.route === 'pages/account-login/index'));
}

function returnTarget(expectedPage) {
  const page = currentPage();
  if (!page || page !== expectedPage || typeof page.route !== 'string') return null;
  const tab = RETURN_TABS.indexOf(page.route) !== -1;
  if (!tab && RETURN_PAGES.indexOf(page.route) === -1) return null;
  const query = [];
  const options = page.options;
  if (options && typeof options === 'object' && !Array.isArray(options)) {
    const id = Object.getOwnPropertyDescriptor(options, 'id');
    if (id) {
      if (!Object.prototype.hasOwnProperty.call(id, 'value') || typeof id.value !== 'string'
        || !/^[A-Za-z0-9_-]{1,128}$/.test(id.value)) return null;
      if (!tab) query.push(`id=${encodeURIComponent(id.value)}`);
    }
    const family = Object.getOwnPropertyDescriptor(options, 'family');
    if (!tab && family && Object.prototype.hasOwnProperty.call(family, 'value') && family.value === '1') query.push('family=1');
  }
  return { tab, url: `/${page.route}${query.length ? '?' + query.join('&') : ''}` };
}

function validReturn(api) {
  const ticket = loginReturn;
  if (!ticket || ticket.api !== api) return null;
  const now = Date.now();
  if (!Number.isFinite(now) || now < ticket.createdAt || now >= ticket.expiresAt) {
    clearLoginReturn(); return null;
  }
  return ticket;
}

function beginLoginReturn(api) {
  const ticket = validReturn(api);
  if (!ticket) return null;
  if (!isLoginSurface() || canActNow(api)) { clearLoginReturn(); return null; }
  const capability = Object.freeze({});
  ticket.capability = capability;
  return capability;
}

function finishLoginReturn(api, capability) {
  const ticket = validReturn(api);
  if (!ticket || !capability || ticket.capability !== capability) return false;
  // Consume before navigation. It is a destination, never an operation callback.
  clearLoginReturn();
  if (!canActNow(api) || !isLoginSurface()) return false;
  const epoch = typeof api.getLoginEpoch === 'function' ? api.getLoginEpoch() : null;
  if (!canActNow(api, epoch)) return false;
  try {
    if (ticket.target.tab) wx.switchTab({ url: ticket.target.url });
    else wx.navigateTo({ url: ticket.target.url });
    return true;
  } catch (_) { return false; }
}

function canActNow(api, expectedEpoch) {
  try {
    if (!api || typeof api.isAuthenticated !== 'function' || api.isAuthenticated() !== true) return false;
    if (arguments.length > 1) return Number.isSafeInteger(expectedEpoch)
      && typeof api.getLoginEpoch === 'function' && api.getLoginEpoch() === expectedEpoch;
    return true;
  }
  catch (_) { return false; }
}

async function hasLogin(api) {
  if (!api || typeof api.getProfile !== 'function') return false;
  try {
    const profile = await api.getProfile();
    if (!profile || profile.authenticated !== true) return false;
    if (typeof api.isAuthenticated === 'function' && api.isAuthenticated() !== true) return false;
    if (typeof api.isDemo === 'function' && api.isDemo() === true) return true;
    return typeof profile._id === 'string' && profile._id.length > 0
      && profile._id.length <= 256 && !/[\x00-\x20\x7f/\\]/.test(profile._id);
  } catch (_) { return false; }
}

async function requireLogin(api, action = '继续操作') {
  if (await hasLogin(api)) return true;
  if (activePrompt) { await activePrompt; return false; }
  let finish;
  const prompt = new Promise(resolve => { finish = resolve; });
  activePrompt = prompt;
  clearLoginReturn();
  const generation = returnGeneration;
  const originPage = currentPage();
  let settled = false;
  const done = () => {
    if (settled) return;
    settled = true;
    if (activePrompt === prompt) activePrompt = null;
    finish();
  };
  try {
    wx.showModal({
      title: '请先登录', content: `登录后才能${action}。`,
      confirmText: '去登录', cancelText: '暂不登录', confirmColor: '#ff2450',
      success(answer) {
        if (settled) return;
        try {
          if (generation !== returnGeneration) return;
          if (answer && answer.confirm) {
            const target = returnTarget(originPage);
            const createdAt = Date.now();
            const ticket = target && Number.isFinite(createdAt)
              ? { api, target, createdAt, expiresAt: createdAt + RETURN_TTL, capability: null } : null;
            loginReturn = ticket;
            try {
              wx.switchTab({ url: '/pages/profile/index', fail: () => {
                if (loginReturn === ticket) clearLoginReturn();
              } });
            } catch (_) { if (loginReturn === ticket) clearLoginReturn(); }
          } else clearLoginReturn();
        } finally { done(); }
      },
      fail: done,
      complete: done,
    });
  } catch (_) { done(); }
  await prompt;
  // Never resume a phone call, submission or upload after login navigation.
  // The user explicitly retries the original operation once logged in.
  return false;
}

module.exports = { hasLogin, requireLogin, canActNow, beginLoginReturn, finishLoginReturn, clearLoginReturn };
