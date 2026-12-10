'use strict';
// Provider transport is lazy and injectable. No request occurs at module load.
const { fail } = require('./identity');
function confirmed(response) { return response && response.ok === true && Number.isInteger(response.status) && response.status >= 200 && response.status < 300; }
function secret(value) { return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value); }
function createProvider({ store, fetch, now = Date.now } = {}) {
  async function transport(url, options) {
    const send = fetch || require('node-fetch');
    const response = await send(url, { ...options, timeout: 10000, redirect: 'error' });
    if (!confirmed(response)) fail('PLATFORM_RESULT_UNKNOWN');
    return response.json();
  }
  async function config(keys) {
    const value = {};
    for (const key of keys) {
      const rows = await store.find('sys_config', { key }, 2);
      if (rows.length !== 1 || !secret(rows[0].value)) fail('CREDENTIALS_UNAVAILABLE');
      value[key] = rows[0].value;
    }
    return value;
  }
  function form(body) { return { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() }; }
  async function prepare(device) {
    if (device.platform === 'ttlock') {
      if (!Number.isSafeInteger(device.lockId) || device.lockId <= 0) fail('DEVICE_BINDING_INVALID');
      const cfg = await config(['ttlock_client_id','ttlock_client_secret','ttlock_username','ttlock_password_md5']);
      let token;
      try { token = await transport('https://cnapi.ttlock.com/oauth2/token', form({ clientId: cfg.ttlock_client_id,
        clientSecret: cfg.ttlock_client_secret, username: cfg.ttlock_username, password: cfg.ttlock_password_md5 })); }
      catch { fail('CREDENTIALS_UNAVAILABLE'); }
      if (!token || !secret(token.access_token)) fail('CREDENTIALS_UNAVAILABLE');
      return { async execute(beforeSend) {
        await beforeSend();
        let result;
        try { result = await transport('https://api.sciener.com/v3/lock/unlock', form({ clientId: cfg.ttlock_client_id,
          accessToken: token.access_token, lockId: String(device.lockId), date: String(now()) })); }
        catch { return { outcome: 'UNKNOWN_NO_RETRY' }; }
        if (!result || !Number.isInteger(result.errcode)) return { outcome: 'UNKNOWN_NO_RETRY' };
        return { outcome: result.errcode === 0 ? 'COMMAND_ACCEPTED' : 'DEVICE_REJECTED' };
      } };
    }
    fail('PROVIDER_NOT_CONFIGURED');
  }
  return { prepare };
}
module.exports = { createProvider };
