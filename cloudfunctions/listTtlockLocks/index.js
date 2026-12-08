'use strict';
/**
 * listTtlockLocks — 拉取 TTLock 账号下的真实门锁列表（长期功能）。
 * - 安全：小程序内调用要求可信管理员身份（role=admin）；CLI/控制台直调按操作者信任。
 * - 脱敏：只返回 lockId/lockName/lockMac/电量/网关/分组，绝不返回 lockData/_raw/凭据。
 * - token：过期自动刷新并回写 sys_config.ttlock_token，不落明文密码。
 */
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const TTLOCK_AUTH_URL = 'https://cnapi.ttlock.com';
const TTLOCK_API_URL = 'https://api.sciener.com';
const TOKEN_TTL_MS = 2 * 60 * 60 * 1000; // TTLock access_token 默认 2 小时

function id(value) { return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value); }

async function getConfig() {
  const res = await db.collection('sys_config').where({ key: _.in([
    'ttlock_client_id', 'ttlock_client_secret', 'ttlock_username', 'ttlock_password_md5', 'ttlock_token',
  ])}).get();
  const cfg = {};
  for (const item of res.data) cfg[item.key] = item.value;
  return cfg;
}

async function cacheToken(accessToken) {
  const value = JSON.stringify({ access_token: accessToken, expireTime: Date.now() + TOKEN_TTL_MS });
  const rec = await db.collection('sys_config').where({ key: 'ttlock_token' }).get();
  if (rec.data.length) await db.collection('sys_config').doc(rec.data[0]._id).update({ data: { value } });
  else await db.collection('sys_config').add({ data: { key: 'ttlock_token', value, description: 'TTLock API access_token 缓存（自动维护）' } });
}

async function getAccessToken(cfg) {
  if (cfg.ttlock_token) {
    try {
      const cached = JSON.parse(cfg.ttlock_token);
      if (cached && cached.access_token && Number.isFinite(cached.expireTime) && cached.expireTime > Date.now()) {
        return cached.access_token;
      }
    } catch (_) { /* 缓存损坏则重新获取 */ }
  }
  const body = new URLSearchParams({ clientId: cfg.ttlock_client_id, clientSecret: cfg.ttlock_client_secret, username: cfg.ttlock_username, password: cfg.ttlock_password_md5 });
  const res = await fetch(`${TTLOCK_AUTH_URL}/oauth2/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  const data = await res.json();
  if (!data.access_token) throw Object.assign(new Error('AUTH_FAILED'), { expose: false });
  await cacheToken(data.access_token);
  return data.access_token;
}

async function requireAdmin() {
  // 仅当调用来自小程序（有可信 OPENID/APPID）时校验管理员；CLI/控制台直调无 WX 身份，视为受信操作者。
  let ctx = {};
  try { ctx = cloud.getWXContext(); } catch (_) { return; }
  if (!id(ctx.OPENID) || !id(ctx.APPID)) return;
  const res = await db.collection('users').where({ _openid: ctx.OPENID }).limit(1).get();
  const user = res.data[0];
  if (!user || user.role !== 'admin' || user.disabled === true || user.enabled === false) {
    throw Object.assign(new Error('PERMISSION_DENIED'), { code: 403, expose: true });
  }
}

exports.main = async () => {
  try {
    await requireAdmin();
    const cfg = await getConfig();
    if (!cfg.ttlock_client_id || !cfg.ttlock_client_secret || !cfg.ttlock_username || !cfg.ttlock_password_md5) {
      return { code: 500, msg: 'TTLOCK_NOT_CONFIGURED' };
    }
    const accessToken = await getAccessToken(cfg);
    const body = new URLSearchParams({ clientId: cfg.ttlock_client_id, accessToken, date: String(Date.now()), pageNo: '1', pageSize: '100' });
    const listRes = await fetch(`${TTLOCK_API_URL}/v3/lock/list`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
    const listData = await listRes.json();
    if (listData.errcode) return { code: 500, msg: 'TTLOCK_LIST_FAILED', errcode: listData.errcode, errmsg: listData.errmsg };
    const locks = (listData.list || []).map(lock => ({
      lockId: lock.lockId,
      lockName: lock.lockName || lock.lockAlias || '未命名',
      lockMac: lock.lockMac,
      electricQuantity: lock.electricQuantity,
      hasGateway: lock.hasGateway === true,
      groupId: lock.groupId,
    }));
    return { code: 0, msg: 'ok', total: listData.total || locks.length, locks };
  } catch (err) {
    if (err && err.expose === true) return { code: err.code || 403, msg: err.message };
    return { code: 500, msg: 'TTLOCK_FETCH_ERROR' }; // 不泄漏内部错误/凭据
  }
};
