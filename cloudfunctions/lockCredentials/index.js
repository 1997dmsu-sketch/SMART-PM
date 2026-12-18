'use strict';
const { createLockCredentialService, parseInput } = require('./lib/service');
const { createCloudStore } = require('./lib/store');
const { createTTLockAdapter } = require('./lib/providers');

const SAFE_CODES = new Set(['INVALID_INPUT', 'INVALID_PIN', 'IDENTITY_REQUIRED', 'IDENTITY_UNVERIFIED',
  'CLOCK_UNAVAILABLE', 'IDENTIFIER_UNAVAILABLE', 'PASSWORD_EXECUTION_DISABLED', 'PASSWORD_CONFIGURATION_INVALID',
  'UNIT_LOCK_REQUIRED', 'PROVIDER_CONFIGURATION_REQUIRED', 'DEVICE_BINDING_CHANGED', 'PASSWORD_CONFIGURATION_CHANGED',
  'ACCESS_EXPIRED', 'REQUEST_ID_CONFLICT', 'COMMAND_STATE_INVALID', 'PASSWORD_OPERATION_UNRESOLVED', 'PASSWORD_RATE_LIMIT', 'RATE_STATE_INVALID',
  'IDENTIFIER_COLLISION', 'CREDENTIAL_REVISION_CONFLICT', 'COMMAND_NOT_FOUND', 'CREDENTIAL_LIST_LIMIT',
  'DEVICE_NOT_UNIQUE', 'SECRET_STORAGE_UNAVAILABLE', 'ACCESS_UNAVAILABLE', 'ACCESS_DENIED', 'ACCESS_CHANGED',
  'DEVICE_BINDING_INVALID', 'ACCESS_STATE_INVALID', 'LEASE_REQUIRED', 'ADMIN_REQUIRED',
  'CLEANUP_GENERATION_MISMATCH', 'CLEANUP_SOURCE_REQUIRED']);
function code(error) { return error && SAFE_CODES.has(error.code) ? error.code : 'LOCK_CREDENTIAL_SERVICE_UNAVAILABLE'; }
function localKey(env) {
  const value = env.LOCK_CREDENTIALS_AEAD_KEY_BASE64;
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value)) throw Object.assign(new Error('SECRET_STORAGE_UNAVAILABLE'), { code: 'SECRET_STORAGE_UNAVAILABLE' });
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32 || key.toString('base64') !== value) throw Object.assign(new Error('SECRET_STORAGE_UNAVAILABLE'), { code: 'SECRET_STORAGE_UNAVAILABLE' });
  return key;
}
function runtimeProviders(env, fetchImpl) {
  // 自助改密写入只接受显式「第二账号 · keyboardPwd 写」凭据命名空间，与只读
  // listTtlockLocks 使用的 sys_config `ttlock_secondary_*` 完全隔离：配置了只读
  // 账号绝不等于可写。绝不回落通用/第一账号（TTLOCK_CLIENT_ID / TTLOCK_ACCESS_TOKEN）。
  // 在未确证第二账号 keyboardPwd 写能力并显式配置前，生产改密保持不可用
  // （gate() 报 PROVIDER_CONFIGURATION_REQUIRED），不影响只读与撤权代码路径。
  if (typeof fetchImpl !== 'function' || !env.TTLOCK_SECONDARY_KEYBOARDPWD_CLIENT_ID || !env.TTLOCK_SECONDARY_KEYBOARDPWD_ACCESS_TOKEN) return {};
  return { ttlock: createTTLockAdapter({
    tokenProvider: async () => ({ clientId: env.TTLOCK_SECONDARY_KEYBOARDPWD_CLIENT_ID, accessToken: env.TTLOCK_SECONDARY_KEYBOARDPWD_ACCESS_TOKEN }),
    transport: async request => {
      const response = await fetchImpl(request.url, { method: request.method, headers: request.headers,
        body: request.body, signal: AbortSignal.timeout(5000), redirect: 'error' });
      // Do not return/log vendor bodies or secret request arguments to clients.
      return { status: response.status, body: await response.json() };
    },
  }) };
}
function createMain({ cloud, store, key, providers, authorizeAccess, now, randomId, env, fetchImpl } = {}) {
  let sdk = cloud, service;
  return async (event = {}) => {
    try {
      parseInput(event);
      if (!sdk) { sdk = require('wx-server-sdk'); sdk.init({ env: sdk.DYNAMIC_CURRENT_ENV }); }
      const context = typeof sdk.getWXContext === 'function' ? sdk.getWXContext() : null;
      if (!service) {
        const environment = env || process.env;
        service = createLockCredentialService({ store: store || createCloudStore(sdk.database()),
          key: key || (() => localKey(environment)),
          providers: providers || runtimeProviders(environment, fetchImpl || globalThis.fetch),
          authorizeAccess, now, randomId });
      }
      return { code: 0, data: await service.handle(event, context), msg: '' };
    } catch (error) { const value = code(error); return { code: value, data: null, msg: value }; }
  };
}
exports.createMain = createMain;
exports.main = createMain();
