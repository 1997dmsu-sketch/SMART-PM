'use strict';
// Each CloudBase function ships independently. Keep copies identical, checked by tests.
function invalid() {
  throw Object.assign(new Error('CREDENTIALS_UNAVAILABLE'), { code: 'CREDENTIALS_UNAVAILABLE' });
}
function text(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 4096 && !/[\x00-\x1f\x7f]/.test(v);
}
async function secondarySession(store, send, lockId) {
  if (!Number.isSafeInteger(lockId) || lockId <= 0 || typeof send !== 'function') invalid();
  const fields = ['client_id','client_secret','username','password_md5'];
  const [clientId,clientSecret,username,password] = await Promise.all(fields.map(async field => {
    const key = 'ttlock_secondary_' + field;
    const rows = await store.find('sys_config', { key }, 2);
    if (!Array.isArray(rows) || rows.length !== 1 || rows[0].key !== key || !text(rows[0].value)) invalid();
    return rows[0].value;
  }));
  async function post(path, fields) {
    try {
      const response = await send('https://cnapi.ttlock.com'+path, {
        method:'POST', headers:{'Content-Type':'application/x-www-form-urlencoded'},
        body:new URLSearchParams(fields).toString(), signal:AbortSignal.timeout(5000), redirect:'error',
      });
      if (!response || !response.ok || !Number.isInteger(response.status) || response.status < 200 || response.status > 299) invalid();
      const value = await response.json();
      if (!value || typeof value !== 'object' || Array.isArray(value)
        || (value.errcode !== undefined && value.errcode !== 0)) invalid();
      return value;
    } catch { invalid(); }
  }
  const {access_token:accessToken} = await post('/oauth2/token', {clientId, clientSecret, username, password});
  if (!text(accessToken)) invalid();
  // Membership is checked using the very same account and token as the operation.
  // Reject any partial result or duplicate target. Never resolve by alias, room or list position.
  const count = 1000;
  const ids = new Set();
  let total;
  for (let pageNo = 1; pageNo <= 20; pageNo++) {
    const page = await post('/v3/lock/list', { clientId, accessToken, pageNo, pageSize:count, date:Date.now() });
    if (!Array.isArray(page.list) || !Number.isSafeInteger(page.total) || page.total < 1 ||
      (total !== undefined && total !== page.total) || page.list.length === 0 ||
      (page.pageNo !== undefined && page.pageNo !== pageNo)) invalid();
    total = page.total;
    for (const row of page.list) {
      const id = row && row.lockId;
      if (!['number','string'].includes(typeof id) || !/^[1-9]\d*$/.test(String(id))
        || !Number.isSafeInteger(Number(id)) || ids.has(String(id))) invalid();
      ids.add(String(id));
    }
    if (ids.size === total && ids.has(String(lockId))) return {clientId, accessToken};
    if (ids.size >= total || (page.pages !== undefined && pageNo >= page.pages)) invalid();
  }
  invalid();
}
module.exports = { secondarySession };
