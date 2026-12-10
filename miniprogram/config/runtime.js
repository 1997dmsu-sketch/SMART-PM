// Confirmed existing WeChat environment for backend integration.
// Real device commands remain disabled until authorization/hardware validation.
// 门锁联调可临时覆盖本配置：见 miniprogram/config/runtime.local.js（git-ignored，不提交）。
const base = {
  mode: 'live',
  cloudEnv: 'cloud1-d6gs08jbb8aa7a138',
  allowDeviceOperations: false,
  // Formal-review candidate: hide the experience-only check-in / face entry.
  // This remains a UI flag and never grants or revokes server-side access.
  checkinFaceTestEntry: false,
  // Read live property data; the bundled test fixture is disabled.
  testPropertyPreset: false,
  // Shared presentation preference for existing and future accounts.
  // Leave deviceId empty until a real cloud device record is independently mapped.
  // This preference never grants access or adds an entry to the authorized list.
  defaultGate: { name: '栖山苑大门', deviceId: '' }
};

// 本地联调覆盖：不存在时忽略。仅用于门锁联调临时开启，不提交、不进仓库。
let local = {};
try { local = require('./runtime.local.js') || {}; } catch (_) {}

module.exports = Object.assign({}, base, local);
