'use strict';

// 807 租期密码受信撤销：仅受信服务器使用的单次维护调用端。
//
// 这个文件不注册 HTTP 入口、小程序入口、定时器或事件监听器。它只做一次：
//   显式开关 + 服务端注入 token
//   -> 延迟加载受信云 SDK，服务端调用固定云函数 lockCredentials
//   -> action=consumeCleanupOutbox, limit=1（固定最小批次）
//   -> 严格校验 createMain 返回，输出脱敏计数与状态。
//
// 调用链（offline 测试用注入的 invoke 合成传输替代云 SDK I/O）：
//   runOnce -> invoke(payload) -> createMain -> maintenanceTrusted(token)
//   -> service.consumeCleanupOutbox -> prepareCleanup/cleanupTarget -> provider delete
//
// 默认禁用；不循环、不自动重试、不读命令行密钥，也不相信 Timer 事件自证。

const TARGET_FUNCTION = 'lockCredentials';
const TARGET_ACTION = 'consumeCleanupOutbox';
const BATCH_LIMIT = 1; // fixed minimum batch for runOnce, the adapter and the CLI
const ENABLE_ENV = 'LOCK_CREDENTIALS_OUTBOX_MAINTENANCE_ENABLED';
const TOKEN_ENV = 'LOCK_CREDENTIALS_OUTBOX_TRIGGER_TOKEN';
const CLOUD_ENV_ENV = 'LOCK_CREDENTIALS_OUTBOX_MAINTENANCE_CLOUD_ENV';
const DEFAULT_TIMEOUT_MS = 60000;
const MAX_TIMEOUT_MS = 600000;
const MIN_TOKEN_LENGTH = 24;
const MAX_TOKEN_LENGTH = 512;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const RESULT_FIELDS = Object.freeze(['outboxId', 'credentialId', 'commandId', 'state', 'errorCode',
  'physicalStateVerified']);
const DATA_FIELDS = Object.freeze(['scanned', 'attempted', 'results', 'physicalStateVerified']);
// The only observations consumeCleanupOutbox() can return for one target. Any
// other value is a contract violation, not an outcome we interpret.
const CLEANUP_STATES = Object.freeze(['COMMAND_ACCEPTED', 'DEVICE_REJECTED', 'UNKNOWN_NO_RETRY',
  'INVALIDATED', 'EXPIRED', 'DEFERRED', 'EXECUTING']);
const STATE_SET = new Set(CLEANUP_STATES);
const RESULT_FIELD_SET = new Set(RESULT_FIELDS);
// Our own adapter may fail before any cloud-function call. Those are known
// execution errors (no dispatch). Everything else after an invoke attempt is
// UNKNOWN because the service may already have acted.
const PRE_DISPATCH_CODES = new Set(['MAINTENANCE_CLOUD_ENV_INVALID', 'MAINTENANCE_SDK_UNAVAILABLE',
  'MAINTENANCE_SDK_INIT_FAILED', 'MAINTENANCE_PAYLOAD_INVALID']);
// Mirror the safe response codes of integration/lockCredentials/index.js. Any
// other non-zero code is collapsed to a fixed status instead of being echoed.
const SAFE_RESPONSE_CODES = new Set(['INVALID_INPUT', 'INVALID_PIN', 'IDENTITY_REQUIRED',
  'IDENTITY_UNVERIFIED', 'CLOCK_UNAVAILABLE', 'IDENTIFIER_UNAVAILABLE', 'PASSWORD_EXECUTION_DISABLED',
  'PASSWORD_CONFIGURATION_INVALID', 'UNIT_LOCK_REQUIRED', 'PROVIDER_CONFIGURATION_REQUIRED',
  'DEVICE_BINDING_CHANGED', 'PASSWORD_CONFIGURATION_CHANGED', 'ACCESS_EXPIRED', 'REQUEST_ID_CONFLICT',
  'COMMAND_STATE_INVALID', 'PASSWORD_OPERATION_UNRESOLVED', 'PASSWORD_RATE_LIMIT', 'RATE_STATE_INVALID',
  'IDENTIFIER_COLLISION', 'CREDENTIAL_REVISION_CONFLICT', 'COMMAND_NOT_FOUND', 'CREDENTIAL_LIST_LIMIT',
  'DEVICE_NOT_UNIQUE', 'SECRET_STORAGE_UNAVAILABLE', 'ACCESS_UNAVAILABLE', 'ACCESS_DENIED',
  'ACCESS_CHANGED', 'DEVICE_BINDING_INVALID', 'ACCESS_STATE_INVALID', 'LEASE_REQUIRED',
  'ADMIN_REQUIRED', 'CLEANUP_GENERATION_MISMATCH', 'CLEANUP_SOURCE_REQUIRED',
  'PASSWORD_GENERATION_DISABLED', 'PASSWORD_CLEANUP_NOT_READY', 'PASSWORD_ALREADY_ACTIVE',
  'PASSWORD_OPERATION_NOT_ALLOWED', 'MAINTENANCE_UNAUTHORIZED', 'LOCK_CREDENTIAL_SERVICE_UNAVAILABLE']);
// result.errorCode must come from a closed, known-safe set. Anything else is
// replaced in the report/log; never echo an unvalidated upstream string.
const REDACTED_RESULT_ERROR_CODE = 'CLEANUP_FAILED';
const KNOWN_RESULT_ERROR_CODES = new Set([...SAFE_RESPONSE_CODES, ...CLEANUP_STATES,
  'CLEANUP_FAILED', 'DUPLICATE_PROVIDER_SEND', 'CREDENTIAL_STATE_INVALID']);
const EXIT_CODES = Object.freeze({ DISABLED: 0, NO_WORK: 0, ACCEPTED: 0,
  PARTIAL_FAILURE: 1, FAILED: 1, ERROR: 1, UNKNOWN: 3 });

function owns(value, key) { return Object.prototype.hasOwnProperty.call(value, key); }
function isRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function isId(value) { return typeof value === 'string' && ID_PATTERN.test(value); }
function isServerToken(value) {
  return typeof value === 'string' && value.length >= MIN_TOKEN_LENGTH && value.length <= MAX_TOKEN_LENGTH
    && !/[\x00-\x1f\x7f]/.test(value);
}
function failure(code) { return Object.assign(new Error(code), { code }); }

function zeroCounts() {
  return { scanned: 0, attempted: 0, notAttempted: 0, accepted: 0, failed: 0, unknown: 0, deferred: 0 };
}
function makeReport(status, { errorCode = null, counts = null, states = null } = {}) {
  return {
    status,
    errorCode,
    counts: { ...zeroCounts(), ...(counts || {}) },
    states: { ...(states || {}) },
    // A provider receipt is never proof of the physical lock state. Even
    // ACCEPTED / NO_WORK leave operator verification pending.
    physicalStateVerified: false,
    verificationRequired: true,
    retryAllowed: false,
  };
}
function finish(report, logger) {
  try { if (typeof logger === 'function') logger(report); } catch { /* logging must not change outcome */ }
  return report;
}

function validResult(value) {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== RESULT_FIELDS.length || !keys.every(key => RESULT_FIELD_SET.has(key))) return false;
  if (!RESULT_FIELDS.every(key => owns(value, key))) return false;
  if (!isId(value.outboxId) || !isId(value.credentialId)) return false;
  if (typeof value.state !== 'string' || !STATE_SET.has(value.state)) return false;
  if (value.commandId !== null && !isId(value.commandId)) return false;
  // Only a deferred result may omit commandId: prepare failed before a command
  // existed. Accepted/terminal/executing receipts without the command
  // identifier are incomplete and must never be reported as success.
  if (value.state === 'DEFERRED') {
    if (value.commandId !== null && !isId(value.commandId)) return false;
  } else if (!isId(value.commandId)) return false;
  if (value.errorCode !== null && typeof value.errorCode !== 'string') return false;
  if (value.state === 'COMMAND_ACCEPTED') {
    if (value.errorCode !== null) return false;
  } else if (typeof value.errorCode !== 'string' || value.errorCode.length === 0) return false;
  if (value.physicalStateVerified !== false) return false;
  return true;
}

function validData(value) {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== DATA_FIELDS.length || !keys.every(key => DATA_FIELDS.includes(key))) return false;
  if (!DATA_FIELDS.every(key => owns(value, key))) return false;
  if (!Number.isSafeInteger(value.scanned) || value.scanned < 0) return false;
  // The request is always fixed limit=1 through every entry point. A response
  // confirming two or more items (all ACCEPTED or mixed) is out of bounds and
  // must be rejected, never promoted to success.
  if (!Number.isSafeInteger(value.attempted) || value.attempted < 0 || value.attempted > BATCH_LIMIT) return false;
  if (value.physicalStateVerified !== false) return false;
  if (!Array.isArray(value.results) || value.results.length !== value.attempted) return false;
  if (value.attempted > value.scanned) return false;
  return value.results.every(validResult);
}

// Pure classification helper, kept separate from the fixed-limit request
// validation so the PARTIAL_FAILURE semantics can be unit-tested with a
// synthetic mixed result set. runOnce/classifyResponse never pass more than
// one result through it because validData rejects attempted > 1 first.
function classifyCleanupResults(results) {
  if (!Array.isArray(results) || !results.every(validResult)) return null;
  const counts = { accepted: 0, failed: 0, unknown: 0, deferred: 0 };
  const states = {};
  let firstErrorCode = null;
  for (const result of results) {
    states[result.state] = (states[result.state] || 0) + 1;
    if (result.errorCode !== null) {
      const known = KNOWN_RESULT_ERROR_CODES.has(result.errorCode);
      if (firstErrorCode === null) firstErrorCode = known ? result.errorCode : REDACTED_RESULT_ERROR_CODE;
    }
    if (result.state === 'COMMAND_ACCEPTED') counts.accepted += 1;
    else if (result.state === 'UNKNOWN_NO_RETRY' || result.state === 'EXECUTING') counts.unknown += 1;
    else if (result.state === 'DEFERRED') counts.deferred += 1;
    else counts.failed += 1;
  }
  let status;
  if (results.length === 0) status = 'NO_WORK';
  else if (counts.unknown > 0) status = 'UNKNOWN';
  else if (counts.accepted === results.length) status = 'ACCEPTED';
  else if (counts.accepted > 0) status = 'PARTIAL_FAILURE';
  else status = 'FAILED';
  const errorCode = status === 'ACCEPTED' || status === 'NO_WORK' ? null : firstErrorCode;
  return { status, errorCode, counts, states };
}

function classifyResponse(response) {
  if (!isRecord(response) || !owns(response, 'code')) {
    return makeReport('ERROR', { errorCode: 'MAINTENANCE_RESULT_INVALID' });
  }
  if (response.code !== 0) {
    // createMain returns a fixed safe-code set. Never echo msg or an arbitrary
    // value: an unrecognised code is collapsed to a fixed safe status.
    return makeReport('ERROR', { errorCode: SAFE_RESPONSE_CODES.has(response.code)
      ? response.code : 'MAINTENANCE_REJECTED' });
  }
  if (!validData(response.data)) return makeReport('ERROR', { errorCode: 'MAINTENANCE_RESULT_INVALID' });
  const data = response.data;
  const summary = classifyCleanupResults(data.results);
  if (!summary) return makeReport('ERROR', { errorCode: 'MAINTENANCE_RESULT_INVALID' });
  const counts = { ...zeroCounts(), scanned: data.scanned, attempted: data.attempted,
    notAttempted: data.scanned - data.attempted, ...summary.counts };
  return makeReport(summary.status, { errorCode: summary.errorCode, counts, states: summary.states });
}

async function invokeWithTimeout(invoke, payload, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(() => invoke(payload)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(failure('MAINTENANCE_CALL_TIMEOUT')), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function invokeFailure(error) {
  const code = error && typeof error.code === 'string' ? error.code : null;
  if (code === 'MAINTENANCE_CALL_TIMEOUT') return makeReport('UNKNOWN', { errorCode: 'MAINTENANCE_CALL_TIMEOUT' });
  if (code !== null && PRE_DISPATCH_CODES.has(code)) return makeReport('ERROR', { errorCode: code });
  // Any other exception may have happened after dispatch. Do not expose the
  // message, arguments, token or vendor body, and never retry automatically.
  return makeReport('UNKNOWN', { errorCode: 'MAINTENANCE_CALL_UNKNOWN' });
}

function validPayload(payload) {
  if (!isRecord(payload)) return false;
  const keys = Object.keys(payload);
  return keys.length === 3 && owns(payload, 'action') && owns(payload, 'token') && owns(payload, 'limit')
    && payload.action === TARGET_ACTION && isServerToken(payload.token)
    && payload.limit === BATCH_LIMIT;
}

// Production transport: lazy-load the trusted server SDK only inside invoke(),
// after runOnce's disabled/config checks. No URL, function name, action, limit
// or secret is taken from an event or command-line argument.
function createCloudInvoker({ env = process.env, sdkLoader } = {}) {
  if (sdkLoader !== undefined && typeof sdkLoader !== 'function') throw failure('MAINTENANCE_SDK_UNAVAILABLE');
  return async function invoke(payload) {
    if (!validPayload(payload)) throw failure('MAINTENANCE_PAYLOAD_INVALID');
    const cloudEnv = env && typeof env === 'object' ? env[CLOUD_ENV_ENV] : null;
    if (typeof cloudEnv !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(cloudEnv)) {
      throw failure('MAINTENANCE_CLOUD_ENV_INVALID');
    }
    let loaded;
    try {
      loaded = typeof sdkLoader === 'function' ? await sdkLoader() : require('@cloudbase/node-sdk');
    } catch { throw failure('MAINTENANCE_SDK_UNAVAILABLE'); }
    const sdk = loaded && (loaded.default || loaded);
    if (!sdk || typeof sdk.init !== 'function') throw failure('MAINTENANCE_SDK_UNAVAILABLE');
    let app;
    // The SDK must not retry a maintenance mutation. 3.18.7 honours retries: 0.
    try { app = await sdk.init({ env: cloudEnv, retries: 0 }); } catch { throw failure('MAINTENANCE_SDK_INIT_FAILED'); }
    if (!app || typeof app.callFunction !== 'function') throw failure('MAINTENANCE_SDK_INIT_FAILED');
    let response;
    try {
      response = await app.callFunction({ name: TARGET_FUNCTION, data: payload });
    } catch { throw failure('MAINTENANCE_CLOUD_CALL_FAILED'); }
    if (!response || typeof response !== 'object' || Array.isArray(response)) {
      throw failure('MAINTENANCE_TRANSPORT_INVALID');
    }
    // @cloudbase/node-sdk resolves { result, requestId }. Accept a bare result
    // object too (same unwrap rule as other server workers in this repository);
    // runOnce validates the resulting shape itself.
    const result = owns(response, 'result') ? response.result : response;
    if (!isRecord(result)) throw failure('MAINTENANCE_TRANSPORT_INVALID');
    return result;
  };
}

async function runOnce(options = {}) {
  let logger = null;
  try {
    if (!isRecord(options)) return makeReport('ERROR', { errorCode: 'MAINTENANCE_OPTIONS_INVALID' });
    logger = typeof options.logger === 'function' ? options.logger : null;
    const env = options.env === undefined ? process.env : options.env;
    if (!env || typeof env !== 'object') {
      return finish(makeReport('ERROR', { errorCode: 'MAINTENANCE_ENV_INVALID' }), logger);
    }
    // Default disabled: only the exact deployment opt-in enables a call.
    if (env[ENABLE_ENV] !== 'true') return finish(makeReport('DISABLED'), logger);
    if (typeof options.invoke !== 'function') {
      return finish(makeReport('ERROR', { errorCode: 'MAINTENANCE_TRANSPORT_UNAVAILABLE' }), logger);
    }
    const token = env[TOKEN_ENV];
    if (!isServerToken(token)) {
      return finish(makeReport('ERROR', { errorCode: 'MAINTENANCE_TOKEN_UNAVAILABLE' }), logger);
    }
    const timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
      return finish(makeReport('ERROR', { errorCode: 'MAINTENANCE_TIMEOUT_INVALID' }), logger);
    }
    // Every entry point is fixed to the smallest batch, limit=1. Reject any
    // other explicit value (including 2, 0 and 51) before invoke/SDK loading.
    if (options.limit !== undefined && options.limit !== BATCH_LIMIT) {
      return finish(makeReport('ERROR', { errorCode: 'MAINTENANCE_LIMIT_INVALID' }), logger);
    }
    const payload = Object.freeze({ action: TARGET_ACTION, token, limit: BATCH_LIMIT });
    let response;
    try { response = await invokeWithTimeout(options.invoke, payload, timeoutMs); }
    catch (error) { return finish(invokeFailure(error), logger); }
    return finish(classifyResponse(response), logger);
  } catch {
    return finish(makeReport('ERROR', { errorCode: 'MAINTENANCE_INTERNAL_ERROR' }), logger);
  }
}

async function runCli({ argv = process.argv, env = process.env, invoke, sdkLoader, timeoutMs,
  limit, write } = {}) {
  const output = typeof write === 'function' ? write : (text => process.stdout.write(text));
  const emit = report => {
    try { output(JSON.stringify(report) + '\n'); } catch { /* output failure cannot recover an outcome */ }
  };
  // Secrets are server-side env injection only. Refuse any argument so a token
  // can never be exposed through process argv, shell history or an error echo.
  if (!Array.isArray(argv) || argv.length > 2) {
    const report = makeReport('ERROR', { errorCode: 'MAINTENANCE_CLI_ARGUMENTS_NOT_ALLOWED' });
    emit(report);
    return { report, exitCode: EXIT_CODES[report.status] };
  }
  // The CLI entry is fixed to limit=1 too; reject a programmatic override
  // before creating/loading the SDK transport.
  if (limit !== undefined && limit !== BATCH_LIMIT) {
    const report = makeReport('ERROR', { errorCode: 'MAINTENANCE_LIMIT_INVALID' });
    emit(report);
    return { report, exitCode: EXIT_CODES[report.status] };
  }
  const transport = typeof invoke === 'function' ? invoke : createCloudInvoker({ env, sdkLoader });
  const report = await runOnce({ env, invoke: transport, timeoutMs, logger: emit });
  return { report, exitCode: Object.hasOwn(EXIT_CODES, report.status) ? EXIT_CODES[report.status] : 1 };
}

if (require.main === module) {
  runCli().then(({ exitCode }) => { process.exitCode = exitCode; }, () => {
    try {
      process.stdout.write(JSON.stringify(makeReport('ERROR', { errorCode: 'MAINTENANCE_INTERNAL_ERROR' })) + '\n');
    } catch { /* nothing else is safe to do */ }
    process.exitCode = 1;
  });
}

module.exports = {
  runOnce, runCli, createCloudInvoker, classifyCleanupResults,
  TARGET_FUNCTION, TARGET_ACTION, BATCH_LIMIT, CLEANUP_STATES, EXIT_CODES,
  ENV: Object.freeze({ ENABLE: ENABLE_ENV, TOKEN: TOKEN_ENV, CLOUD_ENV: CLOUD_ENV_ENV }),
  DEFAULT_TIMEOUT_MS,
};
