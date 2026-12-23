'use strict';
const { createHash, timingSafeEqual } = require('node:crypto');
const { types } = require('node:util');
const { createLockCredentialService, parseInput } = require('./lib/service');
const { createCloudStore } = require('./lib/store');
const { createTTLockAdapter } = require('./lib/providers');
const { secondarySession } = require('./lib/ttlock-session');
const MAINTENANCE_ACTION = 'consumeCleanupOutbox';
const MAINTENANCE_FIELDS = ['action', 'token', 'limit', 'outboxId'];
const TIMER_ENVELOPE_FIELDS = ['Type', 'TriggerName', 'Time', 'Message', 'TriggerTime', 'TriggerType'];
const USER_CONTEXT_FIELDS = ['OPENID', 'UNIONID', 'USERINFO', 'USER_INFO', 'userInfo'];
const OTHER_SOURCE_FIELDS = ['TriggerSource', 'TriggerType', 'source', 'Source'];

const SAFE_CODES = new Set(['INVALID_INPUT', 'INVALID_PIN', 'IDENTITY_REQUIRED', 'IDENTITY_UNVERIFIED',
  'CLOCK_UNAVAILABLE', 'IDENTIFIER_UNAVAILABLE', 'PASSWORD_EXECUTION_DISABLED', 'PASSWORD_CONFIGURATION_INVALID',
  'UNIT_LOCK_REQUIRED', 'PROVIDER_CONFIGURATION_REQUIRED', 'DEVICE_BINDING_CHANGED', 'PASSWORD_CONFIGURATION_CHANGED',
  'ACCESS_EXPIRED', 'REQUEST_ID_CONFLICT', 'COMMAND_STATE_INVALID', 'PASSWORD_OPERATION_UNRESOLVED',
  'PASSWORD_RATE_LIMIT', 'RATE_STATE_INVALID',
  'IDENTIFIER_COLLISION', 'CREDENTIAL_REVISION_CONFLICT', 'COMMAND_NOT_FOUND', 'CREDENTIAL_LIST_LIMIT',
  'DEVICE_NOT_UNIQUE', 'SECRET_STORAGE_UNAVAILABLE', 'ACCESS_UNAVAILABLE', 'ACCESS_DENIED', 'ACCESS_CHANGED',
  'DEVICE_BINDING_INVALID', 'ACCESS_STATE_INVALID', 'LEASE_REQUIRED', 'ADMIN_REQUIRED',
  'CLEANUP_GENERATION_MISMATCH', 'CLEANUP_SOURCE_REQUIRED',
  'PASSWORD_GENERATION_DISABLED', 'PASSWORD_CLEANUP_NOT_READY', 'PASSWORD_ALREADY_ACTIVE',
  'PASSWORD_OPERATION_NOT_ALLOWED', 'MAINTENANCE_UNAUTHORIZED']);
function code(error) { return error && SAFE_CODES.has(error.code) ? error.code : 'LOCK_CREDENTIAL_SERVICE_UNAVAILABLE'; }
function fail(errorCode) { throw Object.assign(new Error(errorCode), { code: errorCode }); }
function safeId(value) { return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value); }
function ownValue(value, key) {
  try {
    if (!value || typeof value !== 'object') return null;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : null;
  } catch { return null; }
}
function maintenanceAction(event) {
  try {
    if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
    return ownValue(event, 'action') === MAINTENANCE_ACTION || ownValue(event, 'Type') === 'Timer';
  } catch { return false; }
}
function parseMaintenance(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event) || types.isProxy(event)) fail('INVALID_INPUT');
  const result = Object.create(null);
  for (const key of Reflect.ownKeys(event)) {
    const descriptor = Object.getOwnPropertyDescriptor(event, key);
    if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) fail('INVALID_INPUT');
    if (['tcbContext', 'userInfo'].includes(key)) continue;
    result[key] = descriptor.value;
  }
  const timer = ownValue(event, 'Type') === 'Timer';
  if (Object.hasOwn(result, 'action') && result.action !== MAINTENANCE_ACTION) fail('INVALID_INPUT');
  if (!timer && result.action !== MAINTENANCE_ACTION) fail('INVALID_INPUT');
  if (Object.keys(result).some(key => !MAINTENANCE_FIELDS.includes(key) && !TIMER_ENVELOPE_FIELDS.includes(key))) fail('INVALID_INPUT');
  if (Object.hasOwn(result, 'token') && (typeof result.token !== 'string' || result.token.length > 512)) fail('INVALID_INPUT');
  if (Object.hasOwn(result, 'limit') && (!Number.isSafeInteger(result.limit) || result.limit < 1 || result.limit > 50)) fail('INVALID_INPUT');
  if (Object.hasOwn(result, 'outboxId') && !safeId(result.outboxId)) fail('INVALID_INPUT');
  return result;
}
function substantive(value) { return value !== null && value !== undefined && value !== ''; }
function hasUserIdentity(context) {
  if (!context || typeof context !== 'object') return false;
  return USER_CONTEXT_FIELDS.some(key => substantive(ownValue(context, key)));
}
function hasOtherSourceClaim(context) {
  if (!context || typeof context !== 'object') return false;
  return OTHER_SOURCE_FIELDS.some(key => substantive(ownValue(context, key)));
}
function platformTimerContext(context) {
  if (!context || typeof context !== 'object' || types.isProxy(context)) return false;
  // WeChat CloudBase reports the scheduler only as this exact SOURCE in the
  // trusted sdk.getWXContext() result. No alias, case folding or mixed chain.
  return ownValue(context, 'SOURCE') === 'wx_trigger' && !hasOtherSourceClaim(context);
}
function timerFieldsPresent(input) {
  return TIMER_ENVELOPE_FIELDS.some(key => Object.hasOwn(input, key));
}
function maintenanceFieldsPresent(input) {
  return MAINTENANCE_FIELDS.some(key => Object.hasOwn(input, key));
}
// A trusted source is still not enough without the real Timer envelope
// produced by the platform. The event payload can never authorize itself.
function standardTimerEvent(input) {
  const triggerName = ownValue(input, 'TriggerName'), time = ownValue(input, 'Time');
  return ownValue(input, 'Type') === 'Timer'
    && typeof triggerName === 'string' && triggerName.length > 0
    && typeof time === 'string' && time.length > 0
    && typeof ownValue(input, 'Message') === 'string';
}
// Two credential shapes are deliberately disjoint:
//   * the platform Timer envelope (no maintenance action/token/limit/outboxId),
//     accepted only with SOURCE==='wx_trigger' and the deployment opt-in;
//   * an explicit maintenance action (no Timer fields at all), accepted only
//     from a service context with no user identity and no source claim. An
//     empty source is the independent server call shape; any non-empty or
//     mixed source cannot borrow the server token route.
// A user OPENID/UNIONID or other user identity is never a service identity.
function maintenanceTrusted(environment, input, context) {
  if (hasUserIdentity(context)) return false;
  const timer = timerFieldsPresent(input);
  const maintenance = maintenanceFieldsPresent(input);
  if (timer && maintenance) return false;
  if (timer) {
    return environment && environment.LOCK_CREDENTIALS_OUTBOX_TRIGGER_ALLOW_TIMER === 'true'
      && standardTimerEvent(input) && platformTimerContext(context);
  }
  if (!maintenance || ownValue(input, 'action') !== MAINTENANCE_ACTION) return false;
  if (substantive(ownValue(context, 'SOURCE')) || hasOtherSourceClaim(context)) return false;
  const expected = environment && environment.LOCK_CREDENTIALS_OUTBOX_TRIGGER_TOKEN;
  if (typeof expected !== 'string' || expected.length < 24) return false;
  if (typeof input.token !== 'string' || input.token.length < 1) return false;
  return timingSafeEqual(createHash('sha256').update(expected).digest(), createHash('sha256').update(input.token).digest());
}
function localKey(env) {
  const value = env.LOCK_CREDENTIALS_AEAD_KEY_BASE64;
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value)) throw Object.assign(new Error('SECRET_STORAGE_UNAVAILABLE'), { code: 'SECRET_STORAGE_UNAVAILABLE' });
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32 || key.toString('base64') !== value) throw Object.assign(new Error('SECRET_STORAGE_UNAVAILABLE'), { code: 'SECRET_STORAGE_UNAVAILABLE' });
  return key;
}
async function secondaryConfigReady(store) {
  const fields = ['client_id', 'client_secret', 'username', 'password_md5'];
  try {
    const checks = await Promise.all(fields.map(async field => {
      const key = 'ttlock_secondary_' + field;
      const rows = await store.find('sys_config', { key }, 2);
      return Array.isArray(rows) && rows.length === 1 && rows[0].key === key
        && typeof rows[0].value === 'string' && rows[0].value.length > 0
        && rows[0].value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(rows[0].value);
    }));
    return checks.every(Boolean);
  } catch { return false; }
}
function runtimeProviders(store, fetchImpl, now) {
  if (typeof fetchImpl !== 'function') return {};
  return { ttlock: createTTLockAdapter({
    now,
    tokenProvider: lockId => secondarySession(store, fetchImpl, lockId),
    readiness: () => secondaryConfigReady(store),
    transport: async request => {
      const response = await fetchImpl(request.url, { method: request.method, headers: request.headers,
        body: request.body, signal: AbortSignal.timeout(5000), redirect: 'error' });
      // Do not return/log vendor bodies or secret request arguments to clients.
      return { status: response.status, body: await response.json() };
    },
  }) };
}
function createMain({ cloud, store, key, providers, authorizeAccess, now, randomId, randomPin, env, fetchImpl } = {}) {
  let sdk = cloud, service;
  function makeService(environment) {
    const currentStore = store || createCloudStore(sdk.database());
    return createLockCredentialService({ store: currentStore,
      key: key || (() => localKey(environment)),
      providers: providers || runtimeProviders(currentStore, fetchImpl || globalThis.fetch, now),
      authorizeAccess, now, randomId, randomPin });
  }
  return async (event = {}) => {
    try {
      const maintenance = maintenanceAction(event);
      if (!maintenance) parseInput(event);
      if (!sdk) { sdk = require('wx-server-sdk'); sdk.init({ env: sdk.DYNAMIC_CURRENT_ENV }); }
      const context = typeof sdk.getWXContext === 'function' ? sdk.getWXContext() : null;
      const environment = env || process.env;
      if (maintenance) {
        const input = parseMaintenance(event);
        if (!maintenanceTrusted(environment, input, context)) fail('MAINTENANCE_UNAUTHORIZED');
        if (!service) service = makeService(environment);
        return { code: 0, data: await service.consumeCleanupOutbox({
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          ...(input.outboxId === undefined ? {} : { outboxId: input.outboxId }),
        }), msg: '' };
      }
      if (!service) service = makeService(environment);
      return { code: 0, data: await service.handle(event, context), msg: '' };
    } catch (error) { const value = code(error); return { code: value, data: null, msg: value }; }
  };
}
exports.createMain = createMain;
exports.main = createMain();
