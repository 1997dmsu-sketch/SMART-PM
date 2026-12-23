'use strict';
// 807 lease-password trusted revocation · offline maintenance-caller tests.
//
// All accounts, tokens, database rows and provider transports below are
// synthetic. The real integrated createMain token entry and an in-memory store
// plus a simulated TTLock adapter are exercised through the maintenance
// caller's injected transport. No network, package install, cloud SDK,
// scheduled task, real secret, real password or real device is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createMemoryStore } = require('../lockCredentials/lib/store');
const { createTTLockAdapter } = require('../lockCredentials/lib/providers');
const { createMain } = require('../lockCredentials');
const { authorizeAccess, deviceTarget } = require('../lockCredentials/lib/access-policy');
const { runOnce, runCli, createCloudInvoker, classifyCleanupResults, ENV, TARGET_FUNCTION,
  TARGET_ACTION, BATCH_LIMIT } = require('../maintenance/cleanup-outbox-once.cjs');

const TENANT = { APPID: 'wxapp', OPENID: 'tenant' };
const KEY = Buffer.alloc(32, 7); // synthetic test-only key, not deployment config
const CONTRACT = 'ttlock-keyboardpwd-v3-gateway-v1';
const TIMED_CONTRACT = 'ttlock-keyboardpwd-add-timed-v3';
const MAINTENANCE_TOKEN = 'synthetic-maintenance-token-not-a-real-secret';
const VALID_FROM = 1600000000000;
const VALID_TO = 1600003600000;
const NOW = 1600000060000;
const TIMER_EVENT = { Type: 'Timer', TriggerName: 'synthetic-wx-cleanup',
  Time: '2026-01-02T03:04:05Z', Message: '' };
const COLLECTIONS = ['users', 'devices', 'tenant_auth_identities', 'rooms', 'resident_leases',
  'resident_access_heads', 'resident_device_bindings', 'tenancy_contracts',
  'resident_access_config', 'lock_credential_commands', 'lock_credentials', 'lock_credential_audit',
  'resident_access_outbox', 'lock_credential_generation_slots', 'lock_credential_cleanup_jobs',
  'lock_credential_cleanup_receipts', 'sys_config'];
const ZERO_COUNTS = { scanned: 0, attempted: 0, notAttempted: 0, accepted: 0, failed: 0, unknown: 0,
  deferred: 0 };

function workerEnv(overrides = {}) {
  return { [ENV.ENABLE]: 'true', [ENV.TOKEN]: MAINTENANCE_TOKEN, ...overrides };
}
function ok(result) {
  assert.equal(result.code, 0, JSON.stringify(result));
  return result.data;
}
function assertReportShape(report) {
  assert.deepEqual(Object.keys(report).sort(), ['counts', 'errorCode', 'physicalStateVerified',
    'retryAllowed', 'states', 'status', 'verificationRequired']);
  assert.equal(report.physicalStateVerified, false);
  assert.equal(report.verificationRequired, true);
  assert.equal(report.retryAllowed, false);
  assert.deepEqual(Object.keys(report.counts), Object.keys(ZERO_COUNTS));
}
function assertRedacted(value, secrets) {
  const text = JSON.stringify(value);
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) assert.equal(text.includes(secret), false);
  }
}

function fixture(options = {}) {
  const clock = { value: options.now ?? NOW };
  const validFrom = options.validFrom ?? VALID_FROM;
  const validTo = options.validTo ?? VALID_TO;
  const user = { _id: 'u1', _openid: 'tenant', wechatAppId: 'wxapp', role: 'user',
    phone: '13800000000', phoneBoundAt: validFrom, houses: ['h1'] };
  const device = { _id: 'd1', deviceId: 'door1', platform: 'ttlock', type: 'unit', houseId: 'h1',
    lockId: 123, gatewayId: 'gateway1', ttlockAccount: 'secondary' };
  const identityId = `wx_${createHash('sha256').update('wxapp\0tenant').digest('hex')}`;
  const lease = { _id: 'lease1', userId: 'u1', roomId: 'r1', houseId: 'h1', communityId: 'c1',
    contractId: 'contract1', contractRevision: 1, qualification: 'signed', status: 'active',
    validFrom, validTo, revision: 1 };
  const config = { _id: 'main', enabled: true, passwordDispatchEnabled: true,
    passwordCleanupDispatchEnabled: true, passwordGenerateDispatchEnabled: true,
    passwordGenerateDeviceIds: ['door1'], passwordCleanupDeviceIds: ['door1'], revision: 1,
    passwordContracts: { ttlock: CONTRACT, ttlockTimed: TIMED_CONTRACT } };
  if (options.config) Object.assign(config, options.config);
  options.mutateConfig?.(config);
  const seed = {
    users: [user], devices: [device],
    tenant_auth_identities: [{ _id: identityId, appId: 'wxapp', openid: 'tenant', userId: 'u1' }],
    rooms: [{ _id: 'r1', houseId: 'h1', communityId: 'c1' }],
    resident_leases: [lease],
    resident_access_heads: [{ _id: 'u1', userId: 'u1', revision: 1, leaseIds: ['lease1'] }],
    resident_device_bindings: [{ _id: 'd1', schemaVersion: 1, enabled: true, revision: 1,
      deviceDocId: 'd1', deviceId: 'door1', scope: 'unit', roomId: 'r1', houseId: 'h1',
      communityId: 'c1', target: deviceTarget(device) }],
    tenancy_contracts: [{ _id: 'contract1', leaseId: 'lease1', userId: 'u1', roomId: 'r1',
      houseId: 'h1', communityId: 'c1', revision: 1, status: 'confirmed', qualification: 'signed',
      signedAt: validFrom, evidenceRef: 'synthetic-confirmation', validFrom, validTo }],
    resident_access_config: [config],
  };
  options.mutateSeed?.(seed);
  const store = createMemoryStore(seed);
  const sends = [];
  let sequence = 0, pinSequence = 0;
  const adapter = createTTLockAdapter({ now: () => clock.value,
    tokenProvider: options.tokenProvider ? async () => options.tokenProvider({ store, clock, sends })
      : async () => ({ clientId: 'synthetic-client', accessToken: 'synthetic-token' }),
    transport: async request => {
      sends.push(request);
      if (options.transport) return options.transport({ request, store, clock, sends });
      return { status: 200, body: { errcode: 0, keyboardPwdId: 301 } };
    } });
  const providers = options.providers ?? { ttlock: adapter };
  const targetEnv = options.targetEnv === undefined
    ? { [ENV.TOKEN]: MAINTENANCE_TOKEN } : options.targetEnv;
  function makeMain({ context = () => TENANT, env = targetEnv } = {}) {
    return createMain({ cloud: { getWXContext: context }, store, key: KEY, providers,
      authorizeAccess, now: () => clock.value, randomId: () => `synthetic_${++sequence}`,
      randomPin: options.randomPin || (() => String(24681350 + (++pinSequence))), env });
  }
  const tenantMain = makeMain({ context: () => TENANT });
  const workerMain = makeMain({ context: () => ({}) });
  const invokes = [];
  async function invoke(payload) {
    invokes.push(payload);
    return workerMain(payload);
  }
  async function worker({ env, invoke: injected, timeoutMs, logger } = {}) {
    return runOnce({ env: env === undefined ? workerEnv() : env,
      invoke: injected === undefined ? invoke : injected,
      timeoutMs: timeoutMs === undefined ? 5000 : timeoutMs, logger });
  }
  async function generate(requestId = 'generate1') {
    const created = ok(await tenantMain({ action: 'generate', deviceId: 'door1', requestId }));
    assert.equal(created.status, 'COMMAND_ACCEPTED');
    return created;
  }
  return { store, clock, sends, adapter, providers, config, tenantMain, workerMain, invokes, invoke,
    worker, generate, makeMain, targetEnv };
}

async function snapshotStore(store) {
  const snapshot = {};
  for (const name of COLLECTIONS) snapshot[name] = await store.find(name, {}, 1000);
  return snapshot;
}
async function expectNoWrites(f, work) {
  const beforeStore = await snapshotStore(f.store);
  const beforeSends = f.sends.length;
  const result = await work();
  assert.deepEqual(await snapshotStore(f.store), beforeStore, 'unexpected datastore write');
  assert.equal(f.sends.length, beforeSends, 'unexpected provider mutation');
  return result;
}
async function revokeLeaseAndQueue(f, { outboxId = 'outboxLease1', status = 'revoked',
  reason = 'tenant-early-termination', leaseRevision = 2 } = {}) {
  const lease = await f.store.get('resident_leases', 'lease1');
  await f.store.put('resident_leases', 'lease1', { ...lease, status, revision: leaseRevision,
    endedAt: f.clock.value });
  await f.store.put('resident_access_outbox', outboxId, { schemaVersion: 1,
    kind: 'resident-access-revocation', status: 'PENDING_EXTERNAL', leaseId: 'lease1', userId: 'u1',
    roomId: 'r1', houseId: 'h1', communityId: 'c1', leaseRevision,
    revokedGrantRevision: lease.revision, reason,
    actions: ['face-revoke', 'lock-password-revoke'], createdAt: f.clock.value,
    updatedAt: f.clock.value });
  return outboxId;
}
function bodyOf(request) { return new URLSearchParams(request.body); }

test('default-disabled worker never invokes a transport; enabling still requires the independent server token', async () => {
  let invokes = 0;
  const invoke = async () => { invokes += 1; throw Error('synthetic transport must not run'); };
  const logs = [];
  const disabled = await runOnce({ env: {}, invoke, logger: entry => logs.push(entry) });
  assert.equal(disabled.status, 'DISABLED');
  assert.equal(disabled.errorCode, null);
  assert.deepEqual(disabled.counts, ZERO_COUNTS);
  assert.deepEqual(disabled.states, {});
  assertReportShape(disabled);
  assert.equal(invokes, 0);
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0], disabled);

  for (const env of [{ [ENV.ENABLE]: 'false', [ENV.TOKEN]: MAINTENANCE_TOKEN },
    { [ENV.ENABLE]: 'TRUE', [ENV.TOKEN]: MAINTENANCE_TOKEN },
    { [ENV.ENABLE]: true, [ENV.TOKEN]: MAINTENANCE_TOKEN }]) {
    const result = await runOnce({ env, invoke });
    assert.equal(result.status, 'DISABLED', JSON.stringify(env));
    assert.equal(invokes, 0);
  }
  for (const token of [undefined, '', 'short-token', 'x'.repeat(23), MAINTENANCE_TOKEN + '\n', {}]) {
    const env = { [ENV.ENABLE]: 'true' };
    if (token !== undefined) env[ENV.TOKEN] = token;
    const result = await runOnce({ env, invoke });
    assert.equal(result.status, 'ERROR');
    assert.equal(result.errorCode, 'MAINTENANCE_TOKEN_UNAVAILABLE');
    assert.equal(invokes, 0);
  }
  const missingTransport = await runOnce({ env: workerEnv() });
  assert.equal(missingTransport.status, 'ERROR');
  assert.equal(missingTransport.errorCode, 'MAINTENANCE_TRANSPORT_UNAVAILABLE');
  const badTimeout = await runOnce({ env: workerEnv(), invoke, timeoutMs: 0 });
  assert.equal(badTimeout.status, 'ERROR');
  assert.equal(badTimeout.errorCode, 'MAINTENANCE_TIMEOUT_INVALID');
  const badEnv = await runOnce({ env: null, invoke });
  assert.equal(badEnv.status, 'ERROR');
  assert.equal(badEnv.errorCode, 'MAINTENANCE_ENV_INVALID');
  assert.equal(invokes, 0);
});

test('production adapter is lazy, fixes lockCredentials/consumeCleanupOutbox and default limit 1, and the CLI refuses argv secrets', async () => {
  const calls = [];
  let loaderCalls = 0;
  const noWorkResult = { code: 0, data: { scanned: 0, attempted: 0, results: [],
    physicalStateVerified: false } };
  const sdk = { init: async initArgs => {
    calls.push(['init', initArgs]);
    return { callFunction: async arg => { calls.push(['call', arg]); return { result: noWorkResult }; } };
  } };
  const sdkLoader = async () => { loaderCalls += 1; return { default: sdk }; };
  const env = { [ENV.ENABLE]: 'true', [ENV.TOKEN]: MAINTENANCE_TOKEN,
    [ENV.CLOUD_ENV]: 'synthetic-cloud-env' };
  const invoke = createCloudInvoker({ env, sdkLoader });
  assert.equal(loaderCalls, 0, 'required SDK must not load at module/factory time');

  const logs = [];
  const disabled = await runOnce({ env: {}, invoke, logger: entry => logs.push(entry) });
  assert.equal(disabled.status, 'DISABLED');
  assert.equal(loaderCalls, 0);

  const report = await runOnce({ env, invoke, timeoutMs: 1000, logger: entry => logs.push(entry) });
  assert.equal(report.status, 'NO_WORK');
  assertReportShape(report);
  assert.equal(loaderCalls, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], 'init');
  assert.deepEqual(calls[0][1], { env: 'synthetic-cloud-env', retries: 0 });
  assert.equal(calls[0][1].retries, 0, 'SDK init must explicitly disable retries');
  assert.equal(calls[1][0], 'call');
  assert.equal(calls[1][1].name, TARGET_FUNCTION);
  assert.equal(calls[1][1].name, 'lockCredentials');
  assert.deepEqual(Object.keys(calls[1][1]).sort(), ['data', 'name']);
  assert.deepEqual(Object.keys(calls[1][1].data).sort(), ['action', 'limit', 'token']);
  assert.equal(calls[1][1].data.action, TARGET_ACTION);
  assert.equal(calls[1][1].data.action, 'consumeCleanupOutbox');
  assert.equal(calls[1][1].data.limit, BATCH_LIMIT);
  assert.equal(calls[1][1].data.limit, 1);
  assert.equal(calls[1][1].data.token, MAINTENANCE_TOKEN);
  assertRedacted([report, logs], [MAINTENANCE_TOKEN, 'synthetic-cloud-env']);

  // A disabled run, an invalid env and a bad payload never reach the SDK.
  const missingCloudEnv = await runOnce({ env: workerEnv(),
    invoke: createCloudInvoker({ env: workerEnv(), sdkLoader }) });
  assert.equal(missingCloudEnv.status, 'ERROR');
  assert.equal(missingCloudEnv.errorCode, 'MAINTENANCE_CLOUD_ENV_INVALID');
  assert.equal(loaderCalls, 1);
  for (const badLimit of [0, 2, 51]) {
    await assert.rejects(() => invoke({ action: TARGET_ACTION, token: MAINTENANCE_TOKEN,
      limit: badLimit }), error => error.code === 'MAINTENANCE_PAYLOAD_INVALID');
  }
  await assert.rejects(() => invoke({ action: TARGET_ACTION, token: MAINTENANCE_TOKEN, limit: 1, extra: 1 }),
    error => error.code === 'MAINTENANCE_PAYLOAD_INVALID');
  assert.equal(loaderCalls, 1);

  const failingLoader = createCloudInvoker({ env, sdkLoader: async () => {
    throw Error('synthetic raw loader error ' + MAINTENANCE_TOKEN);
  } });
  const loaderError = await runOnce({ env, invoke: failingLoader, timeoutMs: 1000 });
  assert.equal(loaderError.status, 'ERROR');
  assert.equal(loaderError.errorCode, 'MAINTENANCE_SDK_UNAVAILABLE');
  assertRedacted(loaderError, [MAINTENANCE_TOKEN, 'synthetic raw loader error']);

  // No CLI argument is accepted, so a secret cannot be supplied via argv or
  // echoed from a bad invocation.
  const outputs = [];
  const argvRun = await runCli({ argv: ['node', 'cleanup-outbox-once.cjs', '--token=' + MAINTENANCE_TOKEN],
    env, invoke: async () => { throw Error('argv run must not invoke'); },
    write: text => outputs.push(text) });
  assert.equal(argvRun.report.status, 'ERROR');
  assert.equal(argvRun.report.errorCode, 'MAINTENANCE_CLI_ARGUMENTS_NOT_ALLOWED');
  assert.equal(argvRun.exitCode, 1);
  assert.equal(outputs.length, 1);
  assertRedacted(outputs, [MAINTENANCE_TOKEN, '--token=']);
  assert.deepEqual(JSON.parse(outputs[0]), argvRun.report);

  const disabledOutput = [];
  let cliInvokes = 0;
  const cliDisabled = await runCli({ argv: ['node', 'cleanup-outbox-once.cjs'], env: {},
    invoke: async () => { cliInvokes += 1; }, write: text => disabledOutput.push(text) });
  assert.equal(cliDisabled.report.status, 'DISABLED');
  assert.equal(cliDisabled.exitCode, 0);
  assert.equal(cliInvokes, 0);
  assert.equal(disabledOutput.length, 1);

  const cliOutput = [];
  const cliOk = await runCli({ argv: ['node', 'cleanup-outbox-once.cjs'], env,
    invoke: async () => noWorkResult, write: text => cliOutput.push(text) });
  assert.equal(cliOk.report.status, 'NO_WORK');
  assert.equal(cliOk.exitCode, 0);
  assert.equal(cliOutput.length, 1);

  // The CLI helper is fixed to 1 as well; a programmatic limit=2 is refused
  // before any invoke or SDK loader can run.
  const cliLimitOutput = [];
  let cliLimitInvokes = 0;
  const cliLimit = await runCli({ argv: ['node', 'cleanup-outbox-once.cjs'], env, limit: 2,
    invoke: async () => { cliLimitInvokes += 1; }, write: text => cliLimitOutput.push(text) });
  assert.equal(cliLimit.report.status, 'ERROR');
  assert.equal(cliLimit.report.errorCode, 'MAINTENANCE_LIMIT_INVALID');
  assert.equal(cliLimit.exitCode, 1);
  assert.equal(cliLimitInvokes, 0);
  assert.equal(cliLimitOutput.length, 1);
  let cliLimitLoaderCalls = 0;
  const cliNoInvoke = await runCli({ argv: ['node', 'cleanup-outbox-once.cjs'], env, limit: 2,
    sdkLoader: async () => { cliLimitLoaderCalls += 1; return sdk; }, write: () => {} });
  assert.equal(cliNoInvoke.report.errorCode, 'MAINTENANCE_LIMIT_INVALID');
  assert.equal(cliLimitLoaderCalls, 0);
});

test('worker success through createMain token entry: accepted receipt, stored-target delete, sanitized report', async () => {
  const f = fixture();
  const created = await f.generate();
  await revokeLeaseAndQueue(f);
  const leaseBefore = await f.store.get('resident_leases', 'lease1');
  const logs = [];
  const report = await f.worker({ logger: entry => logs.push(entry) });
  assert.equal(report.status, 'ACCEPTED');
  assert.equal(report.errorCode, null);
  assert.deepEqual(report.counts, { scanned: 1, attempted: 1, notAttempted: 0, accepted: 1,
    failed: 0, unknown: 0, deferred: 0 });
  assert.deepEqual(report.states, { COMMAND_ACCEPTED: 1 });
  assertReportShape(report);
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0], report);
  assert.equal(f.invokes.length, 1);
  assert.equal(f.sends.length, 2, 'generate add + one cleanup delete only');
  assert.match(f.sends[1].url, /\/v3\/keyboardPwd\/delete$/);
  const deleteBody = bodyOf(f.sends[1]);
  assert.equal(deleteBody.get('keyboardPwdId'), '301');
  assert.equal(deleteBody.get('deleteType'), '2');
  assert.equal(deleteBody.get('lockId'), '123');
  assert.equal(deleteBody.has('keyboardPwd'), false);

  const credential = await f.store.get('lock_credentials', created.credentialId);
  assert.equal(credential.status, 'REVOKED');
  assert.equal(credential.revision, 2);
  assert.equal(credential.userId, 'u1');
  assert.equal(credential.grant.leaseRevision, 1);
  assert.equal(credential.providerCredentialId, '301');
  const outbox = await f.store.get('resident_access_outbox', 'outboxLease1');
  assert.equal(outbox.status, 'PENDING_EXTERNAL');
  assert.ok(outbox.lastLockPasswordReceiptId);
  const receipts = await f.store.find('lock_credential_cleanup_receipts', {}, 20);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].outcome, 'COMMAND_ACCEPTED');
  assert.equal(receipts[0].providerReceiptConfirmed, true);
  assert.equal(receipts[0].physicalStateVerified, false);
  assert.equal(receipts[0].credentialRevision, 1);
  const jobKey = 'outboxLease1\u0000' + created.credentialId + '\u00001';
  const job = await f.store.get('lock_credential_cleanup_jobs',
    'auto_' + createHash('sha256').update(jobKey).digest('hex'));
  assert.equal(job.state, 'COMMAND_ACCEPTED');
  assert.equal(job.errorCode, null);
  assert.equal(job.physicalStateVerified, false);
  assert.deepEqual(await f.store.get('resident_leases', 'lease1'), leaseBefore);
  assert.equal(f.sends.length, 2);

  const serialized = JSON.stringify([report, logs]);
  assertRedacted(serialized, [MAINTENANCE_TOKEN, 'outboxLease1', created.credentialId,
    'synthetic-token', '301', '654321']);
  assert.equal('credentialId' in report, false);
  assert.equal('commandId' in report, false);
  assert.equal('outboxId' in report, false);
});

test('an expired lease revocation is consumed after validTo using only the durable outbox proof', async () => {
  const f = fixture();
  const created = await f.generate();
  f.clock.value = VALID_TO; // expired boundary: no active access, cleanup must still use the proof
  await revokeLeaseAndQueue(f, { status: 'expired', reason: 'lease-expired' });
  const report = await f.worker();
  assert.equal(report.status, 'ACCEPTED');
  assert.equal(report.counts.accepted, 1);
  assert.equal(f.sends.length, 2);
  assert.equal(bodyOf(f.sends[1]).get('keyboardPwdId'), '301');
  assert.equal(bodyOf(f.sends[1]).get('lockId'), '123');
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'REVOKED');
  assert.equal((await f.store.get('resident_leases', 'lease1')).status, 'expired');
  assert.equal((await f.store.get('resident_access_outbox', 'outboxLease1')).status,
    'PENDING_EXTERNAL');
});

test('no upstream revocation signal, wrong action and wrong generation are NO_WORK with zero writes', async () => {
  const f = fixture();
  const created = await f.generate();
  f.clock.value = VALID_TO;
  const lease = await f.store.get('resident_leases', 'lease1');
  await f.store.put('resident_leases', 'lease1', { ...lease, status: 'expired', revision: 2,
    endedAt: f.clock.value });
  const before = await snapshotStore(f.store);

  // Expiry alone is not a cleanup authorization: only an upstream outbox is.
  const noSignal = await f.worker();
  assert.equal(noSignal.status, 'NO_WORK');
  assert.equal(noSignal.counts.scanned, 0);
  assert.equal(noSignal.counts.attempted, 0);
  assert.equal(noSignal.verificationRequired, true);
  assert.equal(noSignal.physicalStateVerified, false);
  assert.deepEqual(await snapshotStore(f.store), before);
  assert.equal(f.sends.length, 1);

  await f.store.put('resident_access_outbox', 'outboxNoAction', { schemaVersion: 1,
    kind: 'resident-access-revocation', status: 'PENDING_EXTERNAL', leaseId: 'lease1', userId: 'u1',
    roomId: 'r1', houseId: 'h1', communityId: 'c1', leaseRevision: 2, revokedGrantRevision: 1,
    reason: 'lease-expired', actions: ['face-revoke'], createdAt: f.clock.value });
  const noAction = await f.worker();
  assert.equal(noAction.status, 'NO_WORK');
  assert.equal(noAction.counts.scanned, 1);
  assert.equal(noAction.counts.attempted, 0);
  assert.equal(noAction.counts.notAttempted, 1);
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'ACTIVE');
  assert.equal(f.sends.length, 1);

  // A stale generation number in the outbox matches no old credential.
  await f.store.put('resident_access_outbox', 'outboxWrongGeneration', { schemaVersion: 1,
    kind: 'resident-access-revocation', status: 'PENDING_EXTERNAL', leaseId: 'lease1', userId: 'u1',
    roomId: 'r1', houseId: 'h1', communityId: 'c1', leaseRevision: 2, revokedGrantRevision: 9,
    reason: 'lease-expired', actions: ['lock-password-revoke'], createdAt: f.clock.value });
  const wrongGeneration = await f.worker();
  assert.equal(wrongGeneration.status, 'NO_WORK');
  assert.equal(wrongGeneration.counts.attempted, 0);
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'ACTIVE');
  assert.equal(f.sends.length, 1);

  // The exact durable signal is required and then works.
  await f.store.put('resident_access_outbox', 'outboxLease1', { schemaVersion: 1,
    kind: 'resident-access-revocation', status: 'PENDING_EXTERNAL', leaseId: 'lease1', userId: 'u1',
    roomId: 'r1', houseId: 'h1', communityId: 'c1', leaseRevision: 2, revokedGrantRevision: 1,
    reason: 'lease-expired', actions: ['face-revoke', 'lock-password-revoke'], createdAt: f.clock.value });
  const exact = await f.worker();
  assert.equal(exact.status, 'ACCEPTED');
  assert.equal(exact.counts.attempted, 1);
  assert.equal(exact.counts.accepted, 1);
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'REVOKED');
  assert.equal(f.sends.length, 2);
});

test('early-termination cleanup only deletes the exact old lease generation; renewed/new-tenant/legacy/account rows survive', async () => {
  const f = fixture();
  const created = await f.generate();
  const source = await f.store.get('lock_credentials', created.credentialId);
  const { generatedBy, ...legacy } = source;
  await f.store.put('lock_credentials', 'legacy_old', { ...legacy, providerCredentialId: '555' });
  await f.store.put('lock_credentials', 'new_generation', { ...source, leaseRevision: 2,
    providerCredentialId: '999', grant: { ...source.grant, leaseRevision: 2 } });
  await f.store.put('lock_credentials', 'new_tenant', { ...source, userId: 'u2', leaseId: 'lease2',
    providerCredentialId: '998',
    grant: { ...source.grant, userId: 'u2', leaseId: 'lease2' } });
  await f.store.put('lock_credentials', 'other_account', { ...source, ttlockAccount: 'primary',
    providerCredentialId: '777' });
  await revokeLeaseAndQueue(f);
  const report = await f.worker();
  assert.equal(report.status, 'ACCEPTED');
  assert.equal(report.counts.accepted, 1);
  assert.equal(f.sends.length, 2);
  assert.equal(bodyOf(f.sends[1]).get('keyboardPwdId'), '301');
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'REVOKED');
  for (const id of ['legacy_old', 'new_generation', 'new_tenant', 'other_account']) {
    assert.equal((await f.store.get('lock_credentials', id)).status, 'ACTIVE', id);
  }
  assert.equal((await f.store.get('resident_access_outbox', 'outboxLease1')).status,
    'PENDING_EXTERNAL');
  assert.equal((await f.store.find('lock_credential_cleanup_receipts', {}, 20)).length, 1);
});

test('device rebinding uses the old binding generation and stored old lock target, never a new tenant or another lock', async () => {
  const f = fixture();
  const created = await f.generate();
  const source = await f.store.get('lock_credentials', created.credentialId);
  const device = await f.store.get('devices', 'd1');
  const oldTarget = deviceTarget(device);
  const newDevice = { ...device, lockId: 999 };
  await f.store.put('devices', 'd1', newDevice);
  const binding = await f.store.get('resident_device_bindings', 'd1');
  await f.store.put('resident_device_bindings', 'd1', { ...binding, revision: 2,
    target: deviceTarget(newDevice) });
  await f.store.put('resident_access_outbox', 'outboxDevice1', { schemaVersion: 1,
    kind: 'resident-device-revocation', status: 'PENDING_EXTERNAL', deviceDocId: 'd1',
    deviceId: 'door1', platform: 'ttlock', roomId: 'r1', houseId: 'h1', communityId: 'c1',
    revokedBindingRevision: 1, oldBindingRevision: 1, newBindingRevision: 2,
    reason: 'device-binding-updated', actions: ['face-revoke', 'lock-password-revoke'],
    createdAt: f.clock.value, updatedAt: f.clock.value });
  await f.store.put('lock_credentials', 'new_tenant', { ...source, userId: 'u2', leaseId: 'lease2',
    bindingRevision: 2, providerCredentialId: '999', target: deviceTarget(newDevice),
    grant: { ...source.grant, userId: 'u2', leaseId: 'lease2', bindingRevision: 2 } });
  const otherDevice = { _id: 'd2', deviceId: 'door2', platform: 'ttlock', type: 'unit',
    houseId: 'h1', lockId: 456, gatewayId: 'gateway1', ttlockAccount: 'secondary' };
  await f.store.put('lock_credentials', 'other_device', { ...source, deviceDocId: 'd2',
    deviceId: 'door2', providerCredentialId: '456', target: deviceTarget(otherDevice) });
  const config = await f.store.get('resident_access_config', 'main');
  await f.store.put('resident_access_config', 'main', { ...config,
    passwordCleanupDeviceIds: ['door1', 'door2'], revision: config.revision + 1 });

  const report = await f.worker();
  assert.equal(report.status, 'ACCEPTED');
  assert.equal(f.sends.length, 2);
  const deleteBody = bodyOf(f.sends[1]);
  assert.equal(deleteBody.get('keyboardPwdId'), '301');
  assert.equal(deleteBody.get('lockId'), '123', 'stored old target, not the current lockId 999');
  assert.equal(oldTarget.lockId, 123);
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'REVOKED');
  assert.equal((await f.store.get('lock_credentials', 'new_tenant')).status, 'ACTIVE');
  assert.equal((await f.store.get('lock_credentials', 'other_device')).status, 'ACTIVE');
  assert.equal((await f.store.get('devices', 'd1')).lockId, 999);
  assert.equal((await f.store.get('resident_device_bindings', 'd1')).revision, 2);
  assert.equal((await f.store.get('resident_access_outbox', 'outboxDevice1')).status,
    'PENDING_EXTERNAL');
});

test('cleanup switch off defers without a provider write; the same outbox succeeds only after re-enable', async () => {
  const f = fixture();
  const created = await f.generate();
  await revokeLeaseAndQueue(f);
  const original = await f.store.get('resident_access_config', 'main');
  await f.store.put('resident_access_config', 'main', { ...original,
    passwordCleanupDispatchEnabled: false, revision: original.revision + 1 });
  const deferred = await f.worker();
  assert.equal(deferred.status, 'FAILED');
  assert.equal(deferred.errorCode, 'PASSWORD_EXECUTION_DISABLED');
  assert.deepEqual(deferred.counts, { scanned: 1, attempted: 1, notAttempted: 0, accepted: 0,
    failed: 0, unknown: 0, deferred: 1 });
  assert.deepEqual(deferred.states, { DEFERRED: 1 });
  assert.equal(f.sends.length, 1);
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'ACTIVE');
  const job = await f.store.find('lock_credential_cleanup_jobs', {}, 20);
  assert.equal(job.length, 1);
  assert.equal(job[0].state, 'DEFERRED');
  assert.equal(job[0].errorCode, 'PASSWORD_EXECUTION_DISABLED');
  assert.equal((await f.store.get('resident_access_outbox', 'outboxLease1')).status,
    'PENDING_EXTERNAL');

  await f.store.put('resident_access_config', 'main', { ...original,
    revision: original.revision + 2 });
  const accepted = await f.worker();
  assert.equal(accepted.status, 'ACCEPTED');
  assert.equal(accepted.counts.accepted, 1);
  assert.equal(f.sends.length, 2);
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'REVOKED');
});

test('the cleanup-device shortlist is exact: removing door1 yields NO_WORK without provider writes', async () => {
  const f = fixture();
  const created = await f.generate();
  await revokeLeaseAndQueue(f);
  const original = await f.store.get('resident_access_config', 'main');
  await f.store.put('resident_access_config', 'main', { ...original,
    passwordCleanupDeviceIds: ['another-door'], revision: original.revision + 1 });
  const excluded = await f.worker();
  assert.equal(excluded.status, 'NO_WORK');
  assert.deepEqual(excluded.counts, { scanned: 1, attempted: 0, notAttempted: 1, accepted: 0,
    failed: 0, unknown: 0, deferred: 0 });
  assert.equal(f.sends.length, 1);
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'ACTIVE');
  assert.equal((await f.store.find('lock_credential_cleanup_jobs', {}, 20)).length, 0);

  await f.store.put('resident_access_config', 'main', { ...original,
    revision: original.revision + 2 });
  const accepted = await f.worker();
  assert.equal(accepted.status, 'ACCEPTED');
  assert.equal(f.sends.length, 2);
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'REVOKED');
});

test('repeated cleanup is idempotent and an in-flight concurrent worker reports UNKNOWN without a duplicate send', async () => {
  const f = fixture();
  await f.generate();
  await revokeLeaseAndQueue(f);
  const first = await f.worker();
  const second = await f.worker();
  assert.equal(first.status, 'ACCEPTED');
  assert.equal(second.status, 'NO_WORK');
  assert.equal(second.counts.attempted, 0);
  assert.equal(first.counts.accepted, 1);
  assert.equal(f.sends.length, 2, 'repeat worker run sends no second delete');

  let markEntered, releaseDelete;
  const enteredDelete = new Promise(resolve => { markEntered = resolve; });
  const deleteGate = new Promise(resolve => { releaseDelete = resolve; });
  const g = fixture({ transport: async ({ request }) => {
    if (request.url.endsWith('/delete')) { markEntered(); await deleteGate; }
    return { status: 200, body: { errcode: 0, keyboardPwdId: 301 } };
  } });
  const made = await g.generate();
  await revokeLeaseAndQueue(g);
  const inFlight = g.worker();
  await enteredDelete;
  // The first worker is waiting inside the provider transport. A concurrent
  // worker sees the same EXECUTING command and must not send another delete.
  const concurrent = await g.worker();
  assert.equal(concurrent.status, 'UNKNOWN');
  assert.deepEqual(concurrent.states, { EXECUTING: 1 });
  assert.equal(concurrent.errorCode, 'EXECUTING');
  releaseDelete();
  const finished = await inFlight;
  assert.equal(finished.status, 'ACCEPTED');
  assert.equal(g.sends.length, 2, 'only the in-flight delete reached the provider');
  assert.equal((await g.store.get('lock_credentials', made.credentialId)).status, 'REVOKED');
  assert.equal((await g.store.find('lock_credential_cleanup_receipts', {}, 20)).length, 1);
  const jobs = await g.store.find('lock_credential_cleanup_jobs', {}, 20);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].state, 'COMMAND_ACCEPTED');
  assert.equal((await g.store.get('resident_access_outbox', 'outboxLease1')).status,
    'PENDING_EXTERNAL');
});

test('provider timeout/unknown response is UNKNOWN, never re-sent, and never claims physical revocation', async () => {
  const f = fixture({ transport: async ({ request }) => request.url.endsWith('/delete')
    ? { status: 200, body: { undecodable: true } }
    : { status: 200, body: { errcode: 0, keyboardPwdId: 301 } } });
  const created = await f.generate();
  await revokeLeaseAndQueue(f);
  const first = await f.worker();
  assert.equal(first.status, 'UNKNOWN');
  assert.equal(first.errorCode, 'UNKNOWN_NO_RETRY');
  assert.deepEqual(first.counts, { scanned: 1, attempted: 1, notAttempted: 0, accepted: 0,
    failed: 0, unknown: 1, deferred: 0 });
  assert.deepEqual(first.states, { UNKNOWN_NO_RETRY: 1 });
  assertReportShape(first);
  assert.equal(f.sends.length, 2);
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'ACTIVE');
  assert.equal((await f.store.find('lock_credential_cleanup_receipts', {}, 20)).length, 0);
  const jobs = await f.store.find('lock_credential_cleanup_jobs', {}, 20);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].state, 'UNKNOWN_NO_RETRY');
  assert.equal(jobs[0].physicalStateVerified, false);

  const second = await f.worker();
  assert.equal(second.status, 'UNKNOWN');
  assert.equal(f.sends.length, 2, 'unknown state must never auto-resend');
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'ACTIVE');

  const g = fixture({ transport: async ({ request }) => {
    if (request.url.endsWith('/delete')) throw Error('synthetic vendor timeout secret-should-not-leak');
    return { status: 200, body: { errcode: 0, keyboardPwdId: 301 } };
  } });
  const made = await g.generate();
  await revokeLeaseAndQueue(g);
  const logs = [];
  const threw = await g.worker({ logger: entry => logs.push(entry) });
  assert.equal(threw.status, 'UNKNOWN');
  assert.equal(threw.states.UNKNOWN_NO_RETRY, 1);
  assert.equal(g.sends.length, 2);
  assert.equal((await g.store.get('lock_credentials', made.credentialId)).status, 'ACTIVE');
  assertRedacted([threw, logs], ['synthetic vendor timeout secret-should-not-leak', MAINTENANCE_TOKEN]);
});

test('worker invocation timeout/exception is UNKNOWN with one attempt only and no raw error leak', async () => {
  let timedOutCalls = 0;
  const logs = [];
  const timeoutReport = await runOnce({ env: workerEnv(), timeoutMs: 20,
    invoke: () => { timedOutCalls += 1; return new Promise(() => {}); },
    logger: entry => logs.push(entry) });
  assert.equal(timeoutReport.status, 'UNKNOWN');
  assert.equal(timeoutReport.errorCode, 'MAINTENANCE_CALL_TIMEOUT');
  assert.deepEqual(timeoutReport.counts, ZERO_COUNTS);
  assertReportShape(timeoutReport);
  assert.equal(timedOutCalls, 1);
  assert.equal(logs.length, 1);

  let thrownCalls = 0;
  const thrown = await runOnce({ env: workerEnv(), timeoutMs: 1000,
    invoke: () => { thrownCalls += 1; throw Error('raw transport error ' + MAINTENANCE_TOKEN); } });
  assert.equal(thrown.status, 'UNKNOWN');
  assert.equal(thrown.errorCode, 'MAINTENANCE_CALL_UNKNOWN');
  assert.deepEqual(thrown.counts, ZERO_COUNTS);
  assert.equal(thrownCalls, 1);
  assertRedacted(thrown, [MAINTENANCE_TOKEN, 'raw transport error']);

  // A malformed success envelope is an execution/contract error, not ACCEPTED.
  const malformed = await runOnce({ env: workerEnv(), timeoutMs: 1000,
    invoke: async () => ({ result: { code: 0, data: {} } }) });
  assert.equal(malformed.status, 'ERROR');
  assert.equal(malformed.errorCode, 'MAINTENANCE_RESULT_INVALID');
});

test('strict business-result validation: malformed shapes are ERROR; mixed and failed outcomes stay distinct', async () => {
  const goodRow = { outboxId: 'outbox1', credentialId: 'cred1', commandId: 'cmd1',
    state: 'COMMAND_ACCEPTED', errorCode: null, physicalStateVerified: false };
  const goodData = { scanned: 1, attempted: 1, results: [goodRow], physicalStateVerified: false };
  const good = { code: 0, data: goodData };
  const cases = [
    [null, 'MAINTENANCE_RESULT_INVALID'],
    ['accepted', 'MAINTENANCE_RESULT_INVALID'],
    [[], 'MAINTENANCE_RESULT_INVALID'],
    [{}, 'MAINTENANCE_RESULT_INVALID'],
    [{ code: 0 }, 'MAINTENANCE_RESULT_INVALID'],
    [{ code: 0, data: null }, 'MAINTENANCE_RESULT_INVALID'],
    [{ code: 0, data: { ...goodData, physicalStateVerified: true } }, 'MAINTENANCE_RESULT_INVALID'],
    [{ code: 0, data: { ...goodData, extra: 1 } }, 'MAINTENANCE_RESULT_INVALID'],
    [{ code: 0, data: { ...goodData, results: [] } }, 'MAINTENANCE_RESULT_INVALID'],
    [{ code: 0, data: { ...goodData, scanned: 0 } }, 'MAINTENANCE_RESULT_INVALID'],
    [{ code: 0, data: { ...goodData, results: [{ ...goodRow, commandId: null }] } },
      'MAINTENANCE_RESULT_INVALID'],
    [{ code: 0, data: { ...goodData, results: [{ ...goodRow, state: 'UNKNOWN_NO_RETRY',
      errorCode: 'UNKNOWN_NO_RETRY', commandId: null }] } }, 'MAINTENANCE_RESULT_INVALID'],
    [{ code: 0, data: { scanned: 2, attempted: 2, physicalStateVerified: false,
      results: [goodRow, { ...goodRow, outboxId: 'outbox2', credentialId: 'cred2',
        commandId: 'cmd2' }] } }, 'MAINTENANCE_RESULT_INVALID'],
    [{ code: 0, data: { scanned: 2, attempted: 2, physicalStateVerified: false,
      results: [goodRow, { ...goodRow, outboxId: 'outbox2', credentialId: 'cred2',
        commandId: 'cmd2', state: 'DEVICE_REJECTED', errorCode: 'DEVICE_REJECTED' }] } },
      'MAINTENANCE_RESULT_INVALID'],
    [{ code: 0, data: { ...goodData, results: [{ ...goodRow, state: 'ANYTHING' }] } },
      'MAINTENANCE_RESULT_INVALID'],
    [{ code: 0, data: { ...goodData, results: [{ ...goodRow, extra: 1 }] } },
      'MAINTENANCE_RESULT_INVALID'],
    [{ code: 0, data: { ...goodData, results: [{ ...goodRow, physicalStateVerified: true }] } },
      'MAINTENANCE_RESULT_INVALID'],
    [{ code: 0, data: { ...goodData, results: [{ ...goodRow, errorCode: 'WHATEVER' }] } },
      'MAINTENANCE_RESULT_INVALID'],
    [{ code: 0, data: { ...goodData, results: [{ ...goodRow, errorCode: 'SHOULD_BE_NULL' }] } },
      'MAINTENANCE_RESULT_INVALID'],
    [{ code: 0, data: { ...goodData, results: [{ ...goodRow, state: 'DEVICE_REJECTED',
      errorCode: null }] } }, 'MAINTENANCE_RESULT_INVALID'],
    [{ code: 0, data: { ...goodData, results: [{ ...goodRow, outboxId: 'bad id' }] } },
      'MAINTENANCE_RESULT_INVALID'],
    [{ code: 'MAINTENANCE_UNAUTHORIZED', data: null,
      msg: 'raw message token=' + MAINTENANCE_TOKEN }, 'MAINTENANCE_UNAUTHORIZED'],
    [{ code: 'LOCK_CREDENTIAL_SERVICE_UNAVAILABLE', data: null }, 'LOCK_CREDENTIAL_SERVICE_UNAVAILABLE'],
    [{ code: 'RAW_SECRET_CODE', data: null }, 'MAINTENANCE_REJECTED'],
    [{ code: 'token=' + MAINTENANCE_TOKEN, data: null }, 'MAINTENANCE_REJECTED'],
    [{ code: 7, data: null, msg: 'raw-untrusted' }, 'MAINTENANCE_REJECTED'],
  ];
  for (const [response, expectedCode] of cases) {
    let calls = 0;
    const logs = [];
    const report = await runOnce({ env: workerEnv(), timeoutMs: 1000,
      invoke: async () => { calls += 1; return response; }, logger: entry => logs.push(entry) });
    assert.equal(report.status, 'ERROR', JSON.stringify(response));
    assert.equal(report.errorCode, expectedCode, JSON.stringify(response));
    assert.deepEqual(report.counts, ZERO_COUNTS, JSON.stringify(response));
    assertReportShape(report);
    assert.equal(calls, 1);
    assert.equal(logs.length, 1);
    assertRedacted([report, logs], [MAINTENANCE_TOKEN, 'raw message', 'raw-untrusted']);
  }

  const mixed = { code: 0, data: { scanned: 2, attempted: 2, physicalStateVerified: false,
    results: [goodRow, { outboxId: 'outbox2', credentialId: 'cred2', commandId: 'cmd2',
      state: 'DEVICE_REJECTED', errorCode: 'DEVICE_REJECTED', physicalStateVerified: false }] } };
  // The run entry only accepts the fixed limit=1 response shape: a mixed
  // multi-result response is out of bounds and is not a valid outcome.
  const mixedReport = await runOnce({ env: workerEnv(), timeoutMs: 1000,
    invoke: async () => mixed });
  assert.equal(mixedReport.status, 'ERROR');
  assert.equal(mixedReport.errorCode, 'MAINTENANCE_RESULT_INVALID');
  assert.deepEqual(mixedReport.counts, ZERO_COUNTS);
  // The pure classifier retains the distinguishable PARTIAL_FAILURE concept
  // for synthetic mixed results without turning it into an accepted request path.
  const purePartial = classifyCleanupResults(mixed.data.results);
  assert.equal(purePartial.status, 'PARTIAL_FAILURE');
  assert.equal(purePartial.errorCode, 'DEVICE_REJECTED');
  assert.equal(purePartial.counts.accepted, 1);
  assert.equal(purePartial.counts.failed, 1);
  assert.deepEqual(purePartial.states, { COMMAND_ACCEPTED: 1, DEVICE_REJECTED: 1 });

  const allFailed = await runOnce({ env: workerEnv(), timeoutMs: 1000, invoke: async () =>
    ({ code: 0, data: { scanned: 1, attempted: 1, physicalStateVerified: false,
      results: [{ ...goodRow, state: 'DEVICE_REJECTED', errorCode: 'DEVICE_REJECTED' }] } }) });
  assert.equal(allFailed.status, 'FAILED');
  assert.equal(allFailed.counts.failed, 1);

  const allAccepted = await runOnce({ env: workerEnv(), timeoutMs: 1000, invoke: async () => good });
  assert.equal(allAccepted.status, 'ACCEPTED');
  assert.equal(allAccepted.counts.accepted, 1);
  assert.equal(allAccepted.errorCode, null);

  // result.errorCode is not trusted just because it matches ALL_CAPS. Only
  // the closed set is preserved; any other string is redacted in report/log.
  const redactedMarker = 'SYNTHETIC_ALL_CAPS_SENSITIVE_ERROR_CODE_DO_NOT_ECHO';
  for (const [state, expectedStatus] of [['UNKNOWN_NO_RETRY', 'UNKNOWN'],
    ['DEVICE_REJECTED', 'FAILED'], ['EXECUTING', 'UNKNOWN']]) {
    const logs = [];
    const leaky = await runOnce({ env: workerEnv(), timeoutMs: 1000,
      logger: entry => logs.push(entry), invoke: async () => ({ code: 0, data: { scanned: 1,
        attempted: 1, physicalStateVerified: false,
        results: [{ ...goodRow, state, errorCode: redactedMarker }] } }) });
    assert.equal(leaky.status, expectedStatus);
    assert.equal(leaky.errorCode, 'CLEANUP_FAILED');
    assert.equal(leaky.counts.attempted, 1);
    assertRedacted([leaky, logs], [redactedMarker]);
  }
  const compatibleUnknown = await runOnce({ env: workerEnv(), timeoutMs: 1000,
    invoke: async () => ({ code: 0, data: { scanned: 1, attempted: 1, physicalStateVerified: false,
      results: [{ ...goodRow, state: 'UNKNOWN_NO_RETRY', errorCode: 'UNKNOWN_NO_RETRY' }] } }) });
  assert.equal(compatibleUnknown.status, 'UNKNOWN');
  assert.equal(compatibleUnknown.errorCode, 'UNKNOWN_NO_RETRY');
  const deferred = await runOnce({ env: workerEnv(), timeoutMs: 1000,
    invoke: async () => ({ code: 0, data: { scanned: 1, attempted: 1, physicalStateVerified: false,
      results: [{ ...goodRow, state: 'DEFERRED', errorCode: 'PASSWORD_EXECUTION_DISABLED',
        commandId: null }] } }) });
  assert.equal(deferred.status, 'FAILED');
  assert.equal(deferred.counts.deferred, 1);
  assert.equal(deferred.errorCode, 'PASSWORD_EXECUTION_DISABLED');

  let badLimitCalls = 0;
  for (const badLimitValue of [0, 2, 51]) {
    const badLimit = await runOnce({ env: workerEnv(), timeoutMs: 1000, limit: badLimitValue,
      invoke: async () => { badLimitCalls += 1; } });
    assert.equal(badLimit.status, 'ERROR');
    assert.equal(badLimit.errorCode, 'MAINTENANCE_LIMIT_INVALID');
  }
  assert.equal(badLimitCalls, 0);
  const payloads = [];
  const noWorkData = { code: 0, data: { scanned: 0, attempted: 0, results: [],
    physicalStateVerified: false } };
  const defaultPayload = await runOnce({ env: workerEnv(), timeoutMs: 1000,
    invoke: async payload => { payloads.push(payload); return noWorkData; } });
  assert.equal(defaultPayload.status, 'NO_WORK');
  assert.equal(payloads[0].limit, 1);
  const explicitOnePayload = await runOnce({ env: workerEnv(), timeoutMs: 1000, limit: 1,
    invoke: async payload => { payloads.push(payload); return noWorkData; } });
  assert.equal(explicitOnePayload.status, 'NO_WORK');
  assert.equal(payloads[1].limit, 1);
});

test('provider rejection is a known FAILED result with no receipt and no later resend', async () => {
  const f = fixture({ transport: async ({ request }) => request.url.endsWith('/delete')
    ? { status: 200, body: { errcode: -1 } }
    : { status: 200, body: { errcode: 0, keyboardPwdId: 301 } } });
  const created = await f.generate();
  await revokeLeaseAndQueue(f);
  const first = await f.worker();
  assert.equal(first.status, 'FAILED');
  assert.equal(first.errorCode, 'DEVICE_REJECTED');
  assert.equal(first.counts.failed, 1);
  assert.deepEqual(first.states, { DEVICE_REJECTED: 1 });
  assert.equal(f.sends.length, 2);
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'ACTIVE');
  assert.equal((await f.store.find('lock_credential_cleanup_receipts', {}, 20)).length, 0);
  const jobs = await f.store.find('lock_credential_cleanup_jobs', {}, 20);
  assert.equal(jobs[0].state, 'DEVICE_REJECTED');
  const second = await f.worker();
  assert.equal(second.status, 'FAILED');
  assert.equal(f.sends.length, 2);
});

test('empty SOURCE, mixed/forged identity, wrong/missing token and ordinary clients write nothing', async () => {
  const f = fixture();
  const created = await f.generate();
  await revokeLeaseAndQueue(f);
  const before = await snapshotStore(f.store);
  const baselineSends = f.sends.length;
  const allowTimer = { LOCK_CREDENTIALS_OUTBOX_TRIGGER_ALLOW_TIMER: 'true' };

  const wrongTokenEnv = workerEnv({ [ENV.TOKEN]: 'synthetic-wrong-token-not-a-real-secret-0000' });
  const wrongToken = await f.worker({ env: wrongTokenEnv });
  assert.equal(wrongToken.status, 'ERROR');
  assert.equal(wrongToken.errorCode, 'MAINTENANCE_UNAUTHORIZED');
  assert.deepEqual(await snapshotStore(f.store), before);
  assert.equal(f.sends.length, baselineSends);

  const noTargetToken = f.makeMain({ context: () => ({}), env: {} });
  const missingTargetToken = await runOnce({ env: workerEnv(), timeoutMs: 1000,
    invoke: payload => noTargetToken(payload) });
  assert.equal(missingTargetToken.status, 'ERROR');
  assert.equal(missingTargetToken.errorCode, 'MAINTENANCE_UNAUTHORIZED');
  assert.deepEqual(await snapshotStore(f.store), before);
  assert.equal(f.sends.length, baselineSends);

  const emptySource = f.makeMain({ context: () => ({ SOURCE: '' }), env: allowTimer });
  assert.equal((await emptySource(TIMER_EVENT)).code, 'MAINTENANCE_UNAUTHORIZED');
  const noSource = f.makeMain({ context: () => ({}), env: allowTimer });
  assert.equal((await noSource(TIMER_EVENT)).code, 'MAINTENANCE_UNAUTHORIZED');
  const mixedSource = f.makeMain({ context: () => ({ SOURCE: 'wx_client,wx_trigger' }),
    env: allowTimer });
  assert.equal((await mixedSource(TIMER_EVENT)).code, 'MAINTENANCE_UNAUTHORIZED');
  const mixedIdentity = f.makeMain({ context: () => ({ SOURCE: 'wx_trigger', OPENID: 'tenant' }),
    env: allowTimer });
  assert.equal((await mixedIdentity(TIMER_EVENT)).code, 'MAINTENANCE_UNAUTHORIZED');
  const shiftedSource = f.makeMain({ context: () => ({ SOURCE: 'wx_trigger ' }), env: allowTimer });
  assert.equal((await shiftedSource(TIMER_EVENT)).code, 'MAINTENANCE_UNAUTHORIZED');
  const forgedSourceInEvent = f.makeMain({ context: () => ({}), env: allowTimer });
  assert.equal((await forgedSourceInEvent({ ...TIMER_EVENT, SOURCE: 'wx_trigger' })).code,
    'INVALID_INPUT');
  const eventWithoutSource = f.makeMain({ context: () => ({ SOURCE: 'wx_trigger' }),
    env: { ...allowTimer } });
  assert.equal((await eventWithoutSource({ action: 'consumeCleanupOutbox', limit: 1 })).code,
    'MAINTENANCE_UNAUTHORIZED');
  assert.equal((await eventWithoutSource({ ...TIMER_EVENT, TriggerName: '' })).code,
    'MAINTENANCE_UNAUTHORIZED');
  assert.equal((await eventWithoutSource({ ...TIMER_EVENT, Message: undefined })).code,
    'MAINTENANCE_UNAUTHORIZED');

  // A client carrying a real token/context is still rejected by OPENID.
  assert.equal((await f.tenantMain({ action: 'consumeCleanupOutbox', token: MAINTENANCE_TOKEN,
    limit: 1 })).code, 'MAINTENANCE_UNAUTHORIZED');
  assert.equal((await f.tenantMain(TIMER_EVENT)).code, 'MAINTENANCE_UNAUTHORIZED');
  const withNoToken = f.makeMain({ context: () => ({}) });
  assert.equal((await withNoToken({ action: 'consumeCleanupOutbox', limit: 1 })).code,
    'MAINTENANCE_UNAUTHORIZED');
  assert.equal((await withNoToken({ action: 'consumeCleanupOutbox',
    token: MAINTENANCE_TOKEN + 'x', limit: 1 })).code, 'MAINTENANCE_UNAUTHORIZED');

  assert.deepEqual(await snapshotStore(f.store), before);
  assert.equal(f.sends.length, baselineSends);
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'ACTIVE');
});


test('SDK transport invokes callFunction exactly once and is not retried on failure', async () => {
  let loaderCalls = 0, callFunctionCalls = 0;
  const rawSdkError = 'synthetic sdk transport raw error ' + MAINTENANCE_TOKEN;
  const initArgs = [];
  const sdk = { init: async args => {
    initArgs.push(args);
    return { callFunction: async () => {
      callFunctionCalls += 1;
      throw Error(rawSdkError);
    } };
  } };
  const env = { [ENV.ENABLE]: 'true', [ENV.TOKEN]: MAINTENANCE_TOKEN,
    [ENV.CLOUD_ENV]: 'synthetic-cloud-env' };
  const invoke = createCloudInvoker({ env, sdkLoader: async () => {
    loaderCalls += 1;
    return sdk;
  } });
  const logs = [];
  const report = await runOnce({ env, invoke, timeoutMs: 1000, logger: entry => logs.push(entry) });
  assert.equal(report.status, 'UNKNOWN');
  assert.equal(report.errorCode, 'MAINTENANCE_CALL_UNKNOWN');
  assert.equal(loaderCalls, 1);
  assert.equal(callFunctionCalls, 1, 'SDK callFunction must not be retried automatically');
  assert.deepEqual(initArgs, [{ env: 'synthetic-cloud-env', retries: 0 }]);
  assertRedacted([report, logs], [MAINTENANCE_TOKEN, rawSdkError]);
});

test('Timer envelope and maintenance token shapes are isolated; empty-source server action remains valid', async () => {
  const f = fixture();
  const created = await f.generate();
  await revokeLeaseAndQueue(f);
  const before = await snapshotStore(f.store);
  const baselineSends = f.sends.length;
  const tokenEnv = { [ENV.TOKEN]: MAINTENANCE_TOKEN };
  const allowTimer = { LOCK_CREDENTIALS_OUTBOX_TRIGGER_ALLOW_TIMER: 'true' };
  const timerContext = { SOURCE: 'wx_trigger' };
  const actionEvent = { action: 'consumeCleanupOutbox', token: MAINTENANCE_TOKEN, limit: 1 };
  const negatives = [
    [timerContext, allowTimer, { ...TIMER_EVENT, token: MAINTENANCE_TOKEN }],
    [timerContext, allowTimer, { ...TIMER_EVENT, action: 'consumeCleanupOutbox' }],
    [timerContext, { ...allowTimer, ...tokenEnv }, { ...TIMER_EVENT, ...actionEvent }],
    [{ SOURCE: '' }, { ...allowTimer, ...tokenEnv }, { ...TIMER_EVENT, ...actionEvent }],
    [{ SOURCE: '' }, { ...allowTimer, ...tokenEnv }, TIMER_EVENT],
    [{ SOURCE: 'wx_client' }, tokenEnv, actionEvent],
    [{ SOURCE: 'wx_client,wx_trigger' }, tokenEnv, actionEvent],
    [timerContext, tokenEnv, actionEvent],
    [{ SOURCE: '', TriggerSource: 'wx_trigger' }, tokenEnv, actionEvent],
    [{ SOURCE: '', TriggerType: 'Timer' }, tokenEnv, actionEvent],
    [{ SOURCE: '', UNIONID: 'synthetic-unionid' }, tokenEnv, actionEvent],
    [{ SOURCE: '', OPENID: 'tenant' }, tokenEnv, actionEvent],
    [{ SOURCE: '', userInfo: { nickName: 'synthetic-user' } }, tokenEnv, actionEvent],
    [{ SOURCE: '', USERINFO: { synthetic: true } }, tokenEnv, actionEvent],
  ];
  for (const [context, env, event] of negatives) {
    const result = await f.makeMain({ context: () => context, env })(event);
    assert.equal(result.code, 'MAINTENANCE_UNAUTHORIZED', JSON.stringify([context, event]));
    assert.deepEqual(await snapshotStore(f.store), before);
    assert.equal(f.sends.length, baselineSends);
  }
  // Empty source is still the legitimate independent-server shape when the
  // explicit action + dedicated token are present and no Timer field is mixed.
  const emptySourceMain = f.makeMain({ context: () => ({ SOURCE: '' }), env: tokenEnv });
  const accepted = await emptySourceMain(actionEvent);
  assert.equal(accepted.code, 0, JSON.stringify(accepted));
  assert.equal(accepted.data.results[0].state, 'COMMAND_ACCEPTED');
  assert.equal(f.sends.length, baselineSends + 1);
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'REVOKED');
});
