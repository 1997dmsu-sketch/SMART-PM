'use strict';
const { types } = require('node:util');
const ID = /^[A-Za-z0-9_-]{1,128}$/;
function fail(code) { throw Object.assign(new Error(code), { code }); }
function identifier(value) { return typeof value === 'string' && ID.test(value); }
function closedInput(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)) fail('INVALID_INPUT');
  const output = {};
  for (const key of Reflect.ownKeys(value)) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !d.enumerable || !Object.hasOwn(d, 'value')) fail('INVALID_INPUT');
    if (key === 'tcbContext' || key === 'userInfo') continue; // platform metadata, never identity authority
    if (!fields.includes(key)) fail('INVALID_INPUT');
    output[key] = d.value;
  }
  return output;
}
function identity(context) {
  if (!context || typeof context !== 'object' || types.isProxy(context)) fail('WX_IDENTITY_REQUIRED');
  const openid = Object.getOwnPropertyDescriptor(context, 'OPENID');
  const appid = Object.getOwnPropertyDescriptor(context, 'APPID');
  if (!openid || !appid || !Object.hasOwn(openid, 'value') || !Object.hasOwn(appid, 'value')
    || !identifier(openid.value) || !identifier(appid.value)) fail('WX_IDENTITY_REQUIRED');
  return { openid: openid.value, appId: appid.value };
}
function enabledUser(user, who) {
  return Boolean(user && identifier(user._id) && user._openid === who.openid && user.wechatAppId === who.appId
    && user.disabled !== true && user.enabled !== false);
}
async function uniqueUser(store, who) {
  const rows = await store.find('users', { _openid: who.openid }, 2);
  if (rows.length !== 1 || !enabledUser(rows[0], who)) fail('IDENTITY_UNVERIFIED');
  return rows[0];
}
async function currentUser(tx, observed, who, admin = false) {
  const user = await tx.get('users', observed._id);
  if (!enabledUser(user, who) || (admin && user.role !== 'admin')) fail('PERMISSION_DENIED');
  return user;
}
function safeCode(error) {
  const known = new Set(['INVALID_INPUT','WX_IDENTITY_REQUIRED','IDENTITY_UNVERIFIED','PERMISSION_DENIED',
    'ACCESS_DENIED','ACCESS_CHANGED','ACCESS_STATE_INVALID','ACCESS_UNAVAILABLE','DEVICE_BINDING_INVALID','LEASE_REQUIRED',
    'EXECUTION_DISABLED','CONFIGURATION_INVALID','DEVICE_NOT_UNIQUE','PROVIDER_NOT_CONFIGURED','CREDENTIALS_UNAVAILABLE',
    'DEVICE_COMMAND_UNRESOLVED','REQUEST_ID_CONFLICT','COMMAND_STATE_INVALID','COMMAND_EXPIRED','COMMAND_NOT_FOUND',
    'PLATFORM_RESULT_UNKNOWN','DEVICE_REJECTED','DEVICE_LIST_LIMIT']);
  return error && known.has(error.code) ? error.code : 'ACCESS_SERVICE_UNAVAILABLE';
}
module.exports = { fail, identifier, closedInput, identity, enabledUser, uniqueUser, currentUser, safeCode };
