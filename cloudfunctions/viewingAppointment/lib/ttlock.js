'use strict';
// TTLock Open API adapter for temporary viewing passwords.
// Credentials are read from the existing sys_config records at runtime; they are
// never returned, logged, or written to the appointment/audit documents.
const AUTH_URL = 'https://cnapi.ttlock.com';
const API_URL = 'https://api.sciener.com';
const TOKEN_TTL_MS = 2 * 60 * 60 * 1000;
function fail(code) { throw Object.assign(new Error(code), { code }); }
function configured(cfg) {
  return Boolean(cfg && cfg.ttlock_client_id && cfg.ttlock_client_secret
    && cfg.ttlock_username && cfg.ttlock_password_md5);
}
async function loadConfig(store) {
  const rows = await store.find('sys_config', {}, 200);
  const cfg = {};
  for (const row of rows) if (row && typeof row.key === 'string') cfg[row.key] = row.value;
  return cfg;
}
async function saveToken(store, accessToken) {
  const value = JSON.stringify({ access_token: accessToken, expireTime: Date.now() + TOKEN_TTL_MS });
  const rows = await store.find('sys_config', { key: 'ttlock_token' }, 2);
  if (rows.length === 1 && rows[0]._id) await store.put('sys_config', rows[0]._id, { ...rows[0], key: 'ttlock_token', value });
  else await store.put('sys_config', 'ttlock_token', { key: 'ttlock_token', value, description: 'TTLock API access_token 缓存（自动维护）' });
}
async function getAccessToken(store, fetchImpl) {
  const cfg = await loadConfig(store);
  if (!configured(cfg)) fail('TTLOCK_NOT_CONFIGURED');
  if (cfg.ttlock_token) {
    try {
      const cached = JSON.parse(cfg.ttlock_token);
      if (cached && cached.access_token && Number.isFinite(cached.expireTime) && cached.expireTime > Date.now()) {
        return { token: cached.access_token, cfg };
      }
    } catch (_) { /* 缓存损坏则重新获取 */ }
  }
  const body = new URLSearchParams({ clientId: cfg.ttlock_client_id, clientSecret: cfg.ttlock_client_secret,
    username: cfg.ttlock_username, password: cfg.ttlock_password_md5 });
  const res = await fetchImpl(`${AUTH_URL}/oauth2/token`, { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  const data = await res.json().catch(() => null);
  if (!data || !data.access_token) fail('TTLOCK_AUTH_FAILED');
  await saveToken(store, data.access_token);
  return { token: data.access_token, cfg };
}
async function addPin({ store, fetchImpl, lockId, validFrom, validTo }) {
  if (!Number.isSafeInteger(lockId) || lockId < 1) fail('DEVICE_LOCK_REQUIRED');
  if (!Number.isSafeInteger(validFrom) || !Number.isSafeInteger(validTo) || validFrom >= validTo) fail('INVALID_WINDOW');
  const { token, cfg } = await getAccessToken(store, fetchImpl);
  // keyboardPwd/get is the gateway-free path: TTLock generates an offline
  // passcode that the lock validates itself. keyboardPwdType=3 is a period
  // password (2 would be permanent). The API's time granularity is one hour.
  const body = new URLSearchParams({ clientId: cfg.ttlock_client_id, accessToken: token, lockId: String(lockId),
    keyboardPwdType: '3', startDate: String(validFrom), endDate: String(validTo), date: String(Date.now()) });
  const res = await fetchImpl(`${API_URL}/v3/keyboardPwd/get`, { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  const data = await res.json().catch(() => null);
  if (!res || res.status < 200 || res.status >= 300 || !data) return { outcome: 'UNKNOWN_NO_RETRY' };
  // keyboardPwd/get omits errcode on success (unlike keyboardPwd/add).
  if (data.errcode !== undefined && data.errcode !== null && Number(data.errcode) !== 0) {
    return { outcome: 'DEVICE_REJECTED', errcode: data.errcode, errmsg: data.errmsg };
  }
  if (!data.keyboardPwdId || typeof data.keyboardPwd !== 'string' || !/^\d{4,10}$/.test(data.keyboardPwd)) {
    return { outcome: 'UNKNOWN_NO_RETRY' };
  }
  return { outcome: 'ACCEPTED', keyboardPwdId: String(data.keyboardPwdId), keyboardPwd: data.keyboardPwd };
}
async function deletePin({ store, fetchImpl, lockId, keyboardPwdId }) {
  if (!Number.isSafeInteger(lockId) || lockId < 1 || keyboardPwdId === undefined || keyboardPwdId === null) fail('CREDENTIAL_STATE_INVALID');
  const { token, cfg } = await getAccessToken(store, fetchImpl);
  const body = new URLSearchParams({ clientId: cfg.ttlock_client_id, accessToken: token, lockId: String(lockId),
    keyboardPwdId: String(keyboardPwdId), deleteType: '2', date: String(Date.now()) });
  const res = await fetchImpl(`${API_URL}/v3/keyboardPwd/delete`, { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  const data = await res.json().catch(() => null);
  if (!res || res.status < 200 || res.status >= 300 || !data) return { outcome: 'UNKNOWN_NO_RETRY' };
  if (data.errcode !== 0) return { outcome: 'DEVICE_REJECTED', errcode: data.errcode };
  return { outcome: 'ACCEPTED' };
}
module.exports = { addPin, deletePin, loadConfig, getAccessToken };
