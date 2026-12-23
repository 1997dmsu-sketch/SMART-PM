'use strict';
// 0.2.17 compatibility increment · offline synthetic upgrade tests.
// No SDK/network/real device/account/key is used: every provider and credential
// below is a synthetic in-memory fixture. The actual integrated entry
// (createMain) is exercised throughout.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createMemoryStore } = require('../lockCredentials/lib/store');
const { createTTLockAdapter } = require('../lockCredentials/lib/providers');
const { createMain } = require('../lockCredentials');
const { authorizeAccess, deviceTarget } = require('../lockCredentials/lib/access-policy');

const TENANT = { APPID: 'wxapp', OPENID: 'tenant' };
const OTHER = { APPID: 'wxapp', OPENID: 'other' };
const ADMIN = { APPID: 'wxapp', OPENID: 'operator' };
const KEY = Buffer.alloc(32, 7); // synthetic test-only key, not deployment config
const CONTRACT = 'ttlock-keyboardpwd-v3-gateway-v1';
const TIMED_CONTRACT = 'ttlock-keyboardpwd-add-timed-v3';
const MAINTENANCE_TOKEN = 'synthetic-maintenance-token-not-a-real-secret';
const VALID_FROM = 1600000000000;
const VALID_TO = 1600003600000;
const NOW = 1600000060000;
const COLLECTIONS = ['lock_credential_commands', 'lock_credentials', 'lock_credential_audit',
  'lock_credential_generation_slots', 'lock_credential_cleanup_jobs',
  'lock_credential_cleanup_receipts', 'resident_access_outbox'];

function baseConfig() {
  return { _id: 'main', enabled: true, passwordDispatchEnabled: true,
    passwordCleanupDispatchEnabled: true, passwordGenerateDispatchEnabled: true,
    passwordGenerateDeviceIds: ['door1'], passwordCleanupDeviceIds: ['door1'], revision: 1,
    passwordContracts: { ttlock: CONTRACT, ttlockTimed: TIMED_CONTRACT } };
}

function fixture(options = {}) {
  const clock = { value: options.now ?? NOW };
  const validFrom = options.validFrom ?? VALID_FROM;
  const validTo = options.validTo ?? VALID_TO;
  const user = { _id: 'u1', _openid: 'tenant', wechatAppId: 'wxapp', role: 'user',
    phone: '13800000000', phoneBoundAt: validFrom, houses: ['h1'] };
  const device = { _id: 'd1', deviceId: 'door1', platform: 'ttlock', type: 'unit', houseId: 'h1',
    lockId: 123, gatewayId: 'gateway1', ttlockAccount: 'secondary' };
  if (options.device) Object.assign(device, options.device);
  const identityId = `wx_${createHash('sha256').update('wxapp\0tenant').digest('hex')}`;
  const lease = { _id: 'lease1', userId: 'u1', roomId: 'r1', houseId: 'h1', communityId: 'c1',
    contractId: 'contract1', contractRevision: 1, qualification: 'signed', status: 'active',
    validFrom, validTo, revision: 1 };
  const config = baseConfig();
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
    tokenProvider: options.tokenProvider
      ? async () => options.tokenProvider({ store, clock, sends })
      : async () => ({ clientId: 'synthetic-client', accessToken: 'synthetic-token' }),
    transport: async request => {
      sends.push(request);
      if (options.transport) return options.transport({ request, store, clock, sends });
      return { status: 200, body: { errcode: 0, keyboardPwdId: 301 } };
    } });
  const providers = options.providers ?? { ttlock: adapter };
  options.mutateProviders?.(providers);
  const contextState = { value: TENANT };
  const env = options.env === undefined
    ? { LOCK_CREDENTIALS_OUTBOX_TRIGGER_TOKEN: MAINTENANCE_TOKEN } : options.env;
  function makeMain({ env: envOverride, context } = {}) {
    return createMain({ cloud: { getWXContext: context || (() => contextState.value) }, store,
      key: KEY, providers, authorizeAccess, now: () => clock.value,
      randomId: () => `synthetic_${++sequence}`,
      randomPin: options.randomPin || (() => String(24681350 + (++pinSequence))),
      env: envOverride === undefined ? env : envOverride });
  }
  const main = makeMain();
  async function call(event, caller = TENANT) {
    contextState.value = caller;
    return main(event);
  }
  return { store, clock, sends, adapter, providers, config, user, device, lease,
    contextState, main, makeMain, call, validFrom, validTo };
}

const generate = (requestId = 'generate1') => ({ action: 'generate', deviceId: 'door1', requestId });
function ok(result) {
  assert.equal(result.code, 0, JSON.stringify(result));
  return result.data;
}
async function fail(f, event, caller, code) {
  const result = await f.call(event, caller);
  assert.notEqual(result.code, 0, JSON.stringify(result));
  assert.equal(result.data, null);
  if (code !== undefined) assert.equal(result.code, code);
  return result.code;
}
async function noStoredPin(f, pin) {
  for (const name of COLLECTIONS) {
    const rows = await f.store.find(name, {}, 200);
    assert.equal(JSON.stringify(rows).includes(pin), false, `${name} must not persist the plaintext PIN`);
  }
}
function bodyOf(request) { return new URLSearchParams(request.body); }
function credentialIdOf(result) { return result.credentialId; }

test('unconfigured old service: generation is closed, list is compatible and existing add/change keep working', async () => {
  const f = fixture({ mutateConfig: config => {
    delete config.passwordGenerateDispatchEnabled;
    delete config.passwordGenerateDeviceIds;
    delete config.passwordCleanupDispatchEnabled;
    delete config.passwordCleanupDeviceIds;
    delete config.passwordContracts.ttlockTimed;
  } });
  const list = ok(await f.call({ action: 'list', deviceId: 'door1' }));
  assert.equal(list.residentChangeReady, true);
  assert.equal(list.residentGenerateReady, false);
  assert.equal(typeof list.residentGenerateReady, 'boolean');
  assert.deepEqual(list.credentials, []);
  const denied = await f.call(generate());
  assert.equal(denied.code, 'PASSWORD_GENERATION_DISABLED');
  assert.equal(f.sends.length, 0);
  assert.equal((await f.store.find('lock_credential_commands', {}, 20)).length, 0);

  const added = ok(await f.call({ action: 'add', deviceId: 'door1', requestId: 'legacy-add', pin: '654321' }));
  assert.equal(added.status, 'COMMAND_ACCEPTED');
  assert.equal(f.sends.length, 1);
  assert.equal(bodyOf(f.sends[0]).get('keyboardPwdType'), '2');
  const changed = ok(await f.call({ action: 'change', deviceId: 'door1', credentialId: added.credentialId,
    revision: 1, requestId: 'legacy-change', pin: '765432' }));
  assert.equal(changed.status, 'COMMAND_ACCEPTED');
  assert.equal(changed.revision, 2);
  assert.equal(f.sends.length, 2);
  // Historical add/change stays on the legacy full lease window and is never
  // marked as a feature-generated credential.
  assert.equal(bodyOf(f.sends[1]).get('startDate'), String(VALID_FROM));
  assert.equal(bodyOf(f.sends[1]).get('endDate'), String(VALID_TO - 1));
  assert.equal(Object.hasOwn(await f.store.get('lock_credentials', added.credentialId), 'generatedBy'), false);
});

test('generation requires switch, exact device shortlist, cleanup list, cleanup switch and timed contract', async () => {
  const cases = [
    [c => { c.passwordGenerateDispatchEnabled = false; }, 'PASSWORD_GENERATION_DISABLED'],
    [c => { delete c.passwordGenerateDispatchEnabled; }, 'PASSWORD_GENERATION_DISABLED'],
    [c => { delete c.passwordGenerateDeviceIds; }, 'PASSWORD_GENERATION_DISABLED'],
    [c => { c.passwordGenerateDeviceIds = ['another-door']; }, 'PASSWORD_GENERATION_DISABLED'],
    [c => { c.passwordGenerateDeviceIds = ['door10']; }, 'PASSWORD_GENERATION_DISABLED'],
    [c => { c.passwordCleanupDispatchEnabled = false; }, 'PASSWORD_CLEANUP_NOT_READY'],
    [c => { delete c.passwordCleanupDeviceIds; }, 'PASSWORD_CLEANUP_NOT_READY'],
    [c => { c.passwordCleanupDeviceIds = ['another-door']; }, 'PASSWORD_CLEANUP_NOT_READY'],
    [c => { delete c.passwordContracts.ttlockTimed; }, 'PROVIDER_CONFIGURATION_REQUIRED'],
    [c => { c.passwordContracts.ttlockTimed = 'wrong-contract'; }, 'PROVIDER_CONFIGURATION_REQUIRED'],
    [c => { c.passwordDispatchEnabled = false; }, 'PASSWORD_EXECUTION_DISABLED'],
  ];
  for (const [mutateConfig, expected] of cases) {
    const f = fixture({ mutateConfig });
    await fail(f, generate(), TENANT, expected);
    assert.equal(f.sends.length, 0, expected);
    assert.equal((await f.store.find('lock_credential_commands', {}, 20)).length, 0, expected);
    const list = ok(await f.call({ action: 'list', deviceId: 'door1' }));
    assert.equal(list.residentGenerateReady, false, expected);
  }
  // A missing timed vendor capability closes generation even with all config.
  const noTimed = fixture({ mutateProviders: providers => {
    providers.ttlock = { ...providers.ttlock, timedKeyboardPwd: undefined };
  } });
  await fail(noTimed, generate(), TENANT, 'PROVIDER_CONFIGURATION_REQUIRED');
  assert.equal(noTimed.sends.length, 0);
  assert.equal(ok(await noTimed.call({ action: 'list', deviceId: 'door1' })).residentGenerateReady, false);

  // Non-listed devices keep the previous add path. Listed devices refuse bare
  // add while generation is on, so no permanent PIN can be created there.
  const other = fixture({ mutateConfig: config => {
    config.passwordGenerateDeviceIds = ['another-door'];
    config.passwordCleanupDeviceIds = ['another-door'];
  } });
  const oldAdd = ok(await other.call({ action: 'add', deviceId: 'door1', requestId: 'old-add', pin: '654321' }));
  assert.equal(oldAdd.status, 'COMMAND_ACCEPTED');
  assert.equal(other.sends.length, 1);
  const listed = fixture();
  await fail(listed, { action: 'add', deviceId: 'door1', requestId: 'bare-add', pin: '654321' },
    TENANT, 'PASSWORD_OPERATION_NOT_ALLOWED');
  await fail(listed, { action: 'delete', deviceId: 'door1', credentialId: 'any', revision: 1,
    requestId: 'bare-delete' }, TENANT, 'PASSWORD_OPERATION_NOT_ALLOWED');
  assert.equal(listed.sends.length, 0);
});

test('generate denies missing/other/expired/revoked access and explicit non-secondary / non-unit targets', async () => {
  const missingLease = fixture({ mutateSeed: seed => { seed.resident_access_heads[0].leaseIds = []; } });
  await fail(missingLease, generate(), TENANT, 'LEASE_REQUIRED');
  const revokedLease = fixture({ mutateSeed: seed => { seed.resident_leases[0].status = 'revoked'; } });
  await fail(revokedLease, generate(), TENANT, 'LEASE_REQUIRED');
  const disabledBinding = fixture({ mutateSeed: seed => { seed.resident_device_bindings[0].enabled = false; } });
  await fail(disabledBinding, generate(), TENANT);
  const otherTenant = fixture();
  await fail(otherTenant, generate(), OTHER);
  const expired = fixture({ now: VALID_TO });
  await fail(expired, generate(), TENANT);
  const publicGate = fixture({ mutateSeed: seed => { seed.devices[0].type = 'main'; } });
  await fail(publicGate, generate(), TENANT, 'UNIT_LOCK_REQUIRED');
  const primary = fixture({ device: { ttlockAccount: 'primary' } });
  await fail(primary, generate(), TENANT, 'DEVICE_BINDING_INVALID');
  for (const f of [missingLease, revokedLease, disabledBinding, otherTenant, expired, publicGate, primary]) {
    assert.equal(f.sends.length, 0);
    assert.equal((await f.store.find('lock_credential_commands', {}, 20)).length, 0);
  }
});

test('a pre-existing legacy active credential blocks generate until revoked and is never adopted', async () => {
  const f = fixture({ mutateConfig: config => {
    delete config.passwordGenerateDispatchEnabled;
    delete config.passwordGenerateDeviceIds;
  } });
  const legacy = ok(await f.call({ action: 'add', deviceId: 'door1', requestId: 'legacy',
    pin: '654321' }));
  const current = await f.store.get('resident_access_config', 'main');
  await f.store.put('resident_access_config', 'main', { ...current,
    passwordGenerateDispatchEnabled: true, passwordGenerateDeviceIds: ['door1'],
    passwordCleanupDeviceIds: ['door1'], revision: current.revision + 1 });
  const legacyChanged = ok(await f.call({ action: 'change', deviceId: 'door1',
    credentialId: legacy.credentialId, revision: 1, requestId: 'legacy-change-gen-on', pin: '765432' }));
  assert.equal(legacyChanged.status, 'COMMAND_ACCEPTED');
  assert.equal(bodyOf(f.sends[1]).get('startDate'), String(VALID_FROM));
  assert.equal(bodyOf(f.sends[1]).get('endDate'), String(VALID_TO - 1));
  assert.equal(Object.hasOwn(await f.store.get('lock_credentials', legacy.credentialId), 'generatedBy'), false);
  await fail(f, generate('blocked-by-legacy'), TENANT, 'PASSWORD_ALREADY_ACTIVE');
  assert.equal(f.sends.length, 2);
  const row = await f.store.get('lock_credentials', legacy.credentialId);
  assert.equal(Object.hasOwn(row, 'generatedBy'), false);
  await f.store.put('lock_credentials', legacy.credentialId, { ...row, status: 'REVOKED' });
  const created = ok(await f.call(generate('after-legacy-revoked')));
  assert.notEqual(created.credentialId, legacy.credentialId);
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).generatedBy,
    'resident-generate-v1');
  assert.equal(f.sends.length, 3);
});

test('generate requires an explicit secondary device marker and rechecks it before every send', async () => {
  const missing = fixture({ mutateSeed: seed => { delete seed.devices[0].ttlockAccount; } });
  const list = ok(await missing.call({ action: 'list', deviceId: 'door1' }));
  assert.equal(list.residentGenerateReady, false);
  assert.equal(list.residentChangeReady, true);
  await fail(missing, generate(), TENANT, 'DEVICE_BINDING_INVALID');
  assert.equal(missing.sends.length, 0);
  assert.equal((await missing.store.find('lock_credential_commands', {}, 20)).length, 0);
  // Legacy add/change on a device without the new marker stays available when
  // generation is not enabled for that device.
  const legacy = fixture({ mutateSeed: seed => { delete seed.devices[0].ttlockAccount; },
    mutateConfig: config => {
      delete config.passwordGenerateDispatchEnabled;
      delete config.passwordGenerateDeviceIds;
    } });
  const added = ok(await legacy.call({ action: 'add', deviceId: 'door1',
    requestId: 'legacy-missing-marker-add', pin: '654321' }));
  assert.equal(added.status, 'COMMAND_ACCEPTED');
  const legacyChanged = ok(await legacy.call({ action: 'change', deviceId: 'door1',
    credentialId: added.credentialId, revision: 1, requestId: 'legacy-missing-marker-change', pin: '765432' }));
  assert.equal(legacyChanged.status, 'COMMAND_ACCEPTED');
  assert.equal(legacy.sends.length, 2);

  // The marker is re-read after provider preparation and before the send.
  let tokenCalls = 0;
  const f = fixture({ tokenProvider: async ({ store }) => {
    tokenCalls += 1;
    if (tokenCalls === 1) {
      const device = await store.get('devices', 'd1');
      await store.put('devices', 'd1', { ...device, ttlockAccount: 'primary' });
    }
    return { clientId: 'synthetic-client', accessToken: 'synthetic-token' };
  } });
  const invalidated = ok(await f.call(generate()));
  assert.equal(invalidated.status, 'INVALIDATED');
  assert.equal(f.sends.length, 0);

  // A generated credential's change also rechecks the explicit marker before send.
  let changeTokenCalls = 0, credentialId = null;
  const g = fixture({ tokenProvider: async ({ store }) => {
    changeTokenCalls += 1;
    if (changeTokenCalls === 2) {
      const device = await store.get('devices', 'd1');
      await store.put('devices', 'd1', { ...device, ttlockAccount: 'primary' });
    }
    return { clientId: 'synthetic-client', accessToken: 'synthetic-token' };
  } });
  const made = ok(await g.call(generate()));
  credentialId = made.credentialId;
  const changed = ok(await g.call({ action: 'change', deviceId: 'door1', credentialId,
    revision: 1, requestId: 'change-marker-removed', pin: '765432' }));
  assert.equal(changed.status, 'INVALIDATED');
  assert.equal(g.sends.length, 1);
});

test('changing a generated credential reuses its exact minute-rounded timed window', async () => {
  const f = fixture();
  const created = ok(await f.call(generate()));
  const addBody = bodyOf(f.sends[0]);
  const changed = ok(await f.call({ action: 'change', deviceId: 'door1',
    credentialId: created.credentialId, revision: 1, requestId: 'timed-change', pin: '765432' }));
  assert.equal(changed.status, 'COMMAND_ACCEPTED');
  assert.equal(changed.revision, 2);
  assert.equal(f.sends.length, 2);
  const changeBody = bodyOf(f.sends[1]);
  assert.equal(changeBody.get('newKeyboardPwd'), '765432');
  assert.equal(changeBody.get('changeType'), '2');
  assert.equal(changeBody.get('startDate'), addBody.get('startDate'));
  assert.equal(changeBody.get('endDate'), addBody.get('endDate'));
  assert.equal(changeBody.get('startDate'), String(Math.ceil(VALID_FROM / 60000) * 60000));
  assert.equal(changeBody.get('endDate'), String(Math.floor(VALID_TO / 60000) * 60000 - 1));
  const row = await f.store.get('lock_credentials', created.credentialId);
  assert.equal(row.validFrom, VALID_FROM);
  assert.equal(row.validTo, VALID_TO);
  assert.equal(row.generatedBy, 'resident-generate-v1');
});

test('generate makes a server-random 8-digit type-3 gateway PIN with minute-inward validity and reveals it once', async () => {
  const f = fixture({ randomPin: () => '48261573' });
  for (const forbidden of ['pin', 'userId', 'leaseId', 'validTo', 'lockId']) {
    await fail(f, { ...generate(), [forbidden]: 'forged' }, TENANT, 'INVALID_INPUT');
    assert.equal(f.sends.length, 0);
  }
  const result = ok(await f.call(generate()));
  assert.equal(result.status, 'COMMAND_ACCEPTED');
  assert.equal(result.pin, '48261573');
  assert.equal(result.revision, 1);
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].url, 'https://cnapi.ttlock.com/v3/keyboardPwd/add');
  const body = bodyOf(f.sends[0]);
  assert.equal(body.get('keyboardPwd'), '48261573');
  assert.equal(body.get('keyboardPwdType'), '3');
  assert.equal(body.get('addType'), '2');
  const expectedStart = Math.ceil(f.validFrom / 60000) * 60000;
  const expectedEnd = Math.floor(f.validTo / 60000) * 60000 - 1;
  assert.equal(body.get('startDate'), String(expectedStart));
  assert.equal(body.get('endDate'), String(expectedEnd));
  assert.ok(expectedStart >= f.validFrom);
  assert.ok(expectedEnd < f.validTo);

  const list = ok(await f.call({ action: 'list', deviceId: 'door1' }));
  assert.equal(list.residentGenerateReady, true);
  assert.equal(list.residentChangeReady, true);
  assert.deepEqual(list.credentials, [{ credentialId: result.credentialId, revision: 1,
    status: 'ACTIVE', validFrom: f.validFrom, validTo: f.validTo }]);
  assert.equal(JSON.stringify(list).includes(result.pin), false);

  const replay = ok(await f.call(generate()));
  assert.equal(replay.commandId, result.commandId);
  assert.equal(replay.status, 'COMMAND_ACCEPTED');
  assert.equal(Object.hasOwn(replay, 'pin'), false);
  const status = ok(await f.call({ action: 'getStatus', commandId: result.commandId }));
  assert.equal(Object.hasOwn(status, 'pin'), false);
  assert.equal(f.sends.length, 1);
  const command = await f.store.get('lock_credential_commands', result.commandId);
  assert.equal(Object.hasOwn(command, 'envelope'), false);
  assert.equal(Object.hasOwn(command, 'pin'), false);
  await noStoredPin(f, '48261573');

  const changed = ok(await f.call({ action: 'change', deviceId: 'door1', credentialId: result.credentialId,
    revision: 1, requestId: 'change-1', pin: '765432' }));
  assert.equal(changed.status, 'COMMAND_ACCEPTED');
  assert.equal(changed.revision, 2);
  assert.equal(f.sends.length, 2);
  await fail(f, generate('second'), TENANT, 'PASSWORD_ALREADY_ACTIVE');
  assert.equal(f.sends.length, 2);
});

test('change rechecks the owned active credential and exact grant before send, and cannot extend validity', async () => {
  const f = fixture();
  const created = ok(await f.call(generate()));
  const lease = await f.store.get('resident_leases', 'lease1');
  const contract = await f.store.get('tenancy_contracts', 'contract1');
  const extendedTo = lease.validTo + 3600000;
  await f.store.put('resident_leases', 'lease1', { ...lease, validTo: extendedTo,
    revision: lease.revision + 1, contractRevision: lease.contractRevision + 1 });
  await f.store.put('tenancy_contracts', 'contract1', { ...contract, validTo: extendedTo,
    revision: contract.revision + 1 });
  await fail(f, { action: 'change', deviceId: 'door1', credentialId: created.credentialId,
    revision: created.revision, requestId: 'extend', pin: '765432' }, TENANT, 'CREDENTIAL_REVISION_CONFLICT');
  assert.equal(f.sends.length, 1);
  const row = await f.store.get('lock_credentials', created.credentialId);
  assert.equal(row.validFrom, VALID_FROM);
  assert.equal(row.validTo, VALID_TO);
  assert.equal(row.revision, 1);

  // A same-send-boundary mutation after token preparation must invalidate the
  // pending change before the provider transport is called.
  let credentialId = null, tokenCalls = 0;
  const g = fixture({ tokenProvider: async ({ store }) => {
    tokenCalls += 1;
    if (tokenCalls === 2) {
      const current = await store.get('lock_credentials', credentialId);
      await store.put('lock_credentials', credentialId, { ...current, status: 'REVOKED' });
    }
    return { clientId: 'synthetic-client', accessToken: 'synthetic-token' };
  } });
  const made = ok(await g.call(generate()));
  credentialId = made.credentialId;
  const denied = ok(await g.call({ action: 'change', deviceId: 'door1', credentialId,
    revision: made.revision, requestId: 'changed-after-token', pin: '765432' }));
  assert.equal(denied.status, 'INVALIDATED');
  assert.equal(g.sends.length, 1);
});

test('unknown change is terminal, never replays, and stores no plaintext PIN', async () => {
  let calls = 0;
  const f = fixture({ transport: async () => {
    calls += 1;
    return calls === 1
      ? { status: 200, body: { errcode: 0, keyboardPwdId: 301 } }
      : { status: 200, body: { undecodable: true } };
  } });
  const created = ok(await f.call(generate()));
  const request = { action: 'change', deviceId: 'door1', credentialId: created.credentialId,
    revision: created.revision, requestId: 'unknown-change', pin: '765432' };
  const first = ok(await f.call(request));
  assert.equal(first.status, 'UNKNOWN_NO_RETRY');
  assert.equal(JSON.stringify(first).includes('765432'), false);
  assert.equal(f.sends.length, 2);
  await noStoredPin(f, '765432');
  const replay = ok(await f.call(request));
  assert.equal(replay.status, 'UNKNOWN_NO_RETRY');
  assert.equal(f.sends.length, 2);
  await fail(f, { ...request, requestId: 'unknown-change-retry' }, TENANT, 'PASSWORD_OPERATION_UNRESOLVED');
  assert.equal(f.sends.length, 2);
});

test('concurrent duplicate generate requests send and reveal once; different requests keep one record', async () => {
  const f = fixture();
  const answers = await Promise.all([f.call(generate('same')), f.call(generate('same')), f.call(generate('same'))]);
  for (const answer of answers) assert.equal(answer.code, 0);
  assert.equal(f.sends.length, 1);
  assert.equal(new Set(answers.map(answer => answer.data.commandId)).size, 1);
  assert.equal(answers.filter(answer => typeof answer.data.pin === 'string').length, 1);
  assert.equal(answers.some(answer => answer.data.pin === undefined), true);
  const list = ok(await f.call({ action: 'list', deviceId: 'door1' }));
  assert.equal(list.credentials.length, 1);

  const g = fixture();
  const outcomes = await Promise.allSettled([g.call(generate('one')), g.call(generate('two'))]);
  assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled' && outcome.value.code === 0).length, 1);
  assert.equal(g.sends.length, 1);
  assert.equal(ok(await g.call({ action: 'list', deviceId: 'door1' })).credentials.length, 1);
  await fail(g, generate('three'), TENANT, 'PASSWORD_ALREADY_ACTIVE');
  assert.equal(g.sends.length, 1);
});

test('unknown generate result is non-retry, keeps no plaintext and blocks another password', async () => {
  const f = fixture({ transport: async () => ({ status: 200, body: { undecodable: true } }) });
  const first = ok(await f.call(generate('unknown')));
  assert.equal(first.status, 'UNKNOWN_NO_RETRY');
  assert.equal(Object.hasOwn(first, 'pin'), false);
  const pin = bodyOf(f.sends[0]).get('keyboardPwd');
  assert.match(pin, /^\d{8}$/);
  assert.equal(JSON.stringify(first).includes(pin), false);
  const replay = ok(await f.call(generate('unknown')));
  assert.equal(replay.status, 'UNKNOWN_NO_RETRY');
  assert.equal(Object.hasOwn(replay, 'pin'), false);
  assert.equal(f.sends.length, 1);
  await fail(f, generate('fresh'), TENANT, 'PASSWORD_OPERATION_UNRESOLVED');
  assert.equal(f.sends.length, 1);
  assert.equal((await f.store.find('lock_credentials', {}, 20)).length, 0);
  await noStoredPin(f, pin);
  const outbox = await f.store.find('resident_access_outbox', {}, 20);
  assert.equal(outbox.some(row => row.kind === 'lock-password-reconcile'), true);
});

test('an accepted generate whose eligibility vanished after the send is pending cleanup and never reveals the PIN', async () => {
  const f = fixture({ transport: async ({ store }) => {
    const lease = await store.get('resident_leases', 'lease1');
    await store.put('resident_leases', 'lease1', { ...lease, status: 'revoked', revision: 2 });
    return { status: 200, body: { errcode: 0, keyboardPwdId: 301 } };
  } });
  const result = ok(await f.call(generate()));
  assert.equal(result.status, 'COMMAND_ACCEPTED');
  assert.equal(Object.hasOwn(result, 'pin'), false);
  const row = await f.store.get('lock_credentials', result.credentialId);
  assert.equal(row.status, 'REVOCATION_PENDING');
  assert.equal(row.generatedBy, 'resident-generate-v1');
  assert.equal(f.sends.length, 1);
  const revoke = await f.store.find('resident_access_outbox', { kind: 'lock-password-revoke' }, 10);
  assert.equal(revoke.length, 1);
});

async function revokeLeaseAndQueue(f) {
  const lease = await f.store.get('resident_leases', 'lease1');
  await f.store.put('resident_leases', 'lease1', { ...lease, status: 'revoked', revision: 2 });
  await f.store.put('resident_access_outbox', 'outboxLease1', { schemaVersion: 1,
    kind: 'resident-access-revocation', status: 'PENDING_EXTERNAL', leaseId: 'lease1', userId: 'u1',
    roomId: 'r1', houseId: 'h1', communityId: 'c1', leaseRevision: 2, revokedGrantRevision: 1,
    reason: 'synthetic-early-termination', actions: ['face-revoke', 'lock-password-revoke'],
    createdAt: f.clock.value });
  return 'outboxLease1';
}

test('ordinary clients cannot forge timer/token cleanup; only trusted WeChat wx_trigger context or server token can consume', async () => {
  const f = fixture();
  const created = ok(await f.call(generate()));
  await revokeLeaseAndQueue(f);
  // A tenant cannot call the maintenance action even with the real server token.
  await fail(f, { action: 'consumeCleanupOutbox', token: MAINTENANCE_TOKEN, limit: 10 },
    TENANT, 'MAINTENANCE_UNAUTHORIZED');
  // An event that merely calls itself a timer is not trusted.
  const timerEvent = { Type: 'Timer', TriggerName: 'synthetic-timer',
    Time: 'synthetic-time', Message: '' };
  await fail(f, timerEvent, TENANT, 'MAINTENANCE_UNAUTHORIZED');
  const noContext = f.makeMain({ context: () => ({}), env: { LOCK_CREDENTIALS_OUTBOX_TRIGGER_TOKEN: MAINTENANCE_TOKEN } });
  assert.equal((await noContext(timerEvent)).code, 'MAINTENANCE_UNAUTHORIZED');
  assert.equal((await noContext({ action: 'consumeCleanupOutbox', token: 'x'.repeat(40), limit: 10 })).code,
    'MAINTENANCE_UNAUTHORIZED');
  assert.equal((await noContext({ action: 'consumeCleanupOutbox', limit: 10 })).code,
    'MAINTENANCE_UNAUTHORIZED');
  // A platform context that is not a timer cannot opt in either.
  const emptyContext = f.makeMain({ context: () => ({ SOURCE: 'wx_client' }),
    env: { LOCK_CREDENTIALS_OUTBOX_TRIGGER_ALLOW_TIMER: 'true' } });
  assert.equal((await emptyContext(timerEvent)).code, 'MAINTENANCE_UNAUTHORIZED');
  // The trusted WeChat timer source still needs the explicit deployment opt-in.
  const noOptIn = f.makeMain({ context: () => ({ SOURCE: 'wx_trigger' }), env: {} });
  assert.equal((await noOptIn(timerEvent)).code, 'MAINTENANCE_UNAUTHORIZED');
  assert.equal(f.sends.length, 1);

  // Independent trusted maintenance entry: no OPENID + server token.
  const tokenMain = f.makeMain({ context: () => ({}),
    env: { LOCK_CREDENTIALS_OUTBOX_TRIGGER_TOKEN: MAINTENANCE_TOKEN } });
  const accepted = await tokenMain({ action: 'consumeCleanupOutbox', token: MAINTENANCE_TOKEN, limit: 10 });
  assert.equal(accepted.code, 0, JSON.stringify(accepted));
  assert.equal(accepted.data.results.length, 1);
  assert.equal(accepted.data.results[0].state, 'COMMAND_ACCEPTED');
  assert.equal(f.sends.length, 2);
  assert.equal(bodyOf(f.sends[1]).get('keyboardPwdId'), '301');
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'REVOKED');
  const again = await tokenMain({ action: 'consumeCleanupOutbox', token: MAINTENANCE_TOKEN, limit: 10 });
  assert.equal(again.code, 0);
  assert.equal(again.data.attempted, 0);
  assert.equal(f.sends.length, 2);

  // WeChat's trusted wx_trigger context plus explicit opt-in.
  const g = fixture({ env: { LOCK_CREDENTIALS_OUTBOX_TRIGGER_ALLOW_TIMER: 'true' } });
  ok(await g.call(generate()));
  await revokeLeaseAndQueue(g);
  const timerMain = g.makeMain({ context: () => ({ SOURCE: 'wx_trigger' }),
    env: { LOCK_CREDENTIALS_OUTBOX_TRIGGER_ALLOW_TIMER: 'true' } });
  const timerResult = await timerMain(timerEvent);
  assert.equal(timerResult.code, 0, JSON.stringify(timerResult));
  assert.equal(timerResult.data.results[0].state, 'COMMAND_ACCEPTED');
  assert.equal(g.sends.length, 2);

  // Manual revokeCredential remains admin-only.
  const h = fixture();
  const made = ok(await h.call(generate()));
  await revokeLeaseAndQueue(h);
  const cleanup = { action: 'revokeCredential', outboxId: 'outboxLease1',
    credentialId: made.credentialId, revision: 1, requestId: 'manual' };
  await fail(h, cleanup, TENANT, 'ADMIN_REQUIRED');
  assert.equal(h.sends.length, 1);
});

test('WeChat wx_trigger timer requires exact SOURCE, no OPENID, opt-in and a standard Timer envelope', async () => {
  const timerEvent = { Type: 'Timer', TriggerName: 'synthetic-wx-trigger',
    Time: '2026-01-02T03:04:05Z', Message: '' };
  const allow = { LOCK_CREDENTIALS_OUTBOX_TRIGGER_ALLOW_TIMER: 'true' };
  const trustedContext = { SOURCE: 'wx_trigger', ENV: 'synthetic-env',
    FUNCTION_NAME: 'lockCredentials' };
  const f = fixture();
  const trusted = f.makeMain({ context: () => trustedContext, env: allow });
  const empty = await trusted(timerEvent);
  assert.equal(empty.code, 0, JSON.stringify(empty));
  assert.equal(empty.data.scanned, 0);
  assert.equal(empty.data.attempted, 0);
  assert.deepEqual(empty.data.results, []);
  assert.equal(empty.data.physicalStateVerified, false);
  assert.equal(f.sends.length, 0);

  for (const context of [null, {}, { APPID: 'wxapp', OPENID: 'tenant', SOURCE: 'wx_client' },
    { SOURCE: 'wx_client' }, { SOURCE: 'timer' }, { SOURCE: 'WX_TRIGGER' },
    { SOURCE: 'wx_trigger ' }, { source: 'wx_trigger' }, { TriggerSource: 'wx_trigger' },
    { TriggerType: 'Timer' }, { Type: 'Timer' },
    { SOURCE: 'wx_client,wx_trigger' }, { SOURCE: 'wx_trigger,wx_client' },
    { SOURCE: ['wx_client', 'wx_trigger'] }, { SOURCE: 'wx_trigger', OPENID: 'tenant' }]) {
    const main = f.makeMain({ context: () => context, env: allow });
    assert.equal((await main(timerEvent)).code, 'MAINTENANCE_UNAUTHORIZED', JSON.stringify(context));
  }
  for (const env of [{}, { LOCK_CREDENTIALS_OUTBOX_TRIGGER_ALLOW_TIMER: 'false' },
    { LOCK_CREDENTIALS_OUTBOX_TRIGGER_ALLOW_TIMER: 'TRUE' }]) {
    const main = f.makeMain({ context: () => trustedContext, env });
    assert.equal((await main(timerEvent)).code, 'MAINTENANCE_UNAUTHORIZED', JSON.stringify(env));
  }
  // A client event cannot claim Timer identity or a trusted source by itself.
  for (const context of [{}, { SOURCE: 'wx_client' }]) {
    const main = f.makeMain({ context: () => context, env: allow });
    assert.equal((await main({ ...timerEvent, action: 'consumeCleanupOutbox', limit: 5 })).code,
      'MAINTENANCE_UNAUTHORIZED', JSON.stringify(context));
  }
  // A SOURCE claimed inside the event payload cannot replace the trusted context.
  const claimed = await f.makeMain({ context: () => ({}), env: allow })({
    ...timerEvent, SOURCE: 'wx_trigger' });
  assert.equal(claimed.code, 'INVALID_INPUT');
  assert.equal(claimed.data, null);
  // Even with the trusted source, a non-standard Timer payload is not accepted.
  for (const event of [{ Type: 'Timer' },
    { Type: 'Timer', TriggerName: 'synthetic-wx-trigger', Time: '2026-01-02T03:04:05Z' },
    { action: 'consumeCleanupOutbox', limit: 5 }]) {
    assert.equal((await trusted(event)).code, 'MAINTENANCE_UNAUTHORIZED', JSON.stringify(event));
  }
  assert.equal(f.sends.length, 0);
  assert.equal((await f.store.find('lock_credential_cleanup_jobs', {}, 20)).length, 0);
});

test('trusted wx_trigger timer returns zero execution for empty cleanup lists and cleans only exact old generations', async () => {
  const timerEvent = { Type: 'Timer', TriggerName: 'synthetic-wx-cleanup',
    Time: '2026-01-02T03:04:05Z', Message: '' };
  const allow = { LOCK_CREDENTIALS_OUTBOX_TRIGGER_ALLOW_TIMER: 'true' };
  const wxContext = { SOURCE: 'wx_trigger' };

  // An empty cleanup shortlist is authorized but executes nothing.
  const emptyShortlist = fixture({ env: allow });
  const held = ok(await emptyShortlist.call(generate()));
  await revokeLeaseAndQueue(emptyShortlist);
  const original = await emptyShortlist.store.get('resident_access_config', 'main');
  await emptyShortlist.store.put('resident_access_config', 'main', { ...original,
    passwordCleanupDeviceIds: [], revision: original.revision + 1 });
  const shortlistMain = emptyShortlist.makeMain({ context: () => wxContext, env: allow });
  const none = await shortlistMain(timerEvent);
  assert.equal(none.code, 0, JSON.stringify(none));
  assert.equal(none.data.attempted, 0);
  assert.equal(none.data.results.length, 0);
  assert.equal(emptyShortlist.sends.length, 1);
  assert.equal((await emptyShortlist.store.get('lock_credentials', held.credentialId)).status, 'ACTIVE');

  // Only the generated credential at the outbox's exact old lease generation is cleaned.
  const f = fixture({ env: allow });
  const created = ok(await f.call(generate()));
  const grant = (await f.store.get('lock_credentials', created.credentialId)).grant;
  await f.store.put('lock_credentials', 'legacy_old', { userId: 'u1', deviceDocId: 'd1',
    deviceId: 'door1', leaseId: 'lease1', leaseRevision: 1, bindingRevision: 1, provider: 'ttlock',
    ttlockAccount: 'secondary', providerCredentialId: '555', status: 'ACTIVE', validFrom: VALID_FROM,
    validTo: VALID_TO, revision: 1, target: deviceTarget(f.device), grant });
  await f.store.put('lock_credentials', 'new_generation', { userId: 'u1', deviceDocId: 'd1',
    deviceId: 'door1', leaseId: 'lease1', leaseRevision: 2, bindingRevision: 1, provider: 'ttlock',
    ttlockAccount: 'secondary', providerCredentialId: '999', status: 'ACTIVE', validFrom: VALID_FROM,
    validTo: VALID_TO, revision: 1, target: deviceTarget(f.device),
    grant: { ...grant, leaseRevision: 2 }, generatedBy: 'resident-generate-v1' });
  const outboxId = await revokeLeaseAndQueue(f);
  const timerMain = f.makeMain({ context: () => wxContext, env: allow });
  const cleaned = await timerMain(timerEvent);
  assert.equal(cleaned.code, 0, JSON.stringify(cleaned));
  assert.equal(cleaned.data.attempted, 1);
  assert.equal(cleaned.data.results.length, 1);
  assert.equal(cleaned.data.results[0].credentialId, created.credentialId);
  assert.equal(cleaned.data.results[0].state, 'COMMAND_ACCEPTED');
  assert.equal(f.sends.length, 2);
  assert.equal(bodyOf(f.sends[1]).get('keyboardPwdId'), '301');
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'REVOKED');
  assert.equal((await f.store.get('lock_credentials', 'legacy_old')).status, 'ACTIVE');
  assert.equal((await f.store.get('lock_credentials', 'new_generation')).status, 'ACTIVE');
  assert.equal((await f.store.get('resident_access_outbox', outboxId)).status, 'PENDING_EXTERNAL');
  const again = await timerMain(timerEvent);
  assert.equal(again.code, 0);
  assert.equal(again.data.attempted, 0);
  assert.equal(f.sends.length, 2);

  // Binding cleanup through the same wx_trigger entry also leaves the new generation alone.
  const d = fixture({ env: allow });
  const made = ok(await d.call(generate()));
  const binding = await d.store.get('resident_device_bindings', 'd1');
  await d.store.put('resident_device_bindings', 'd1', { ...binding, revision: 2 });
  await d.store.put('resident_access_outbox', 'outboxDevice1', { schemaVersion: 1,
    kind: 'resident-device-revocation', status: 'PENDING_EXTERNAL', deviceDocId: 'd1',
    deviceId: 'door1', platform: 'ttlock', roomId: 'r1', houseId: 'h1', communityId: 'c1',
    revokedBindingRevision: 1, newBindingRevision: 2, reason: 'device-binding-updated',
    actions: ['face-revoke', 'lock-password-revoke'], createdAt: d.clock.value });
  const bindingGrant = (await d.store.get('lock_credentials', made.credentialId)).grant;
  await d.store.put('lock_credentials', 'new_binding', { userId: 'u1', deviceDocId: 'd1',
    deviceId: 'door1', leaseId: 'lease1', leaseRevision: 1, bindingRevision: 2, provider: 'ttlock',
    ttlockAccount: 'secondary', providerCredentialId: '999', status: 'ACTIVE', validFrom: VALID_FROM,
    validTo: VALID_TO, revision: 1, target: deviceTarget(d.device),
    grant: { ...bindingGrant, bindingRevision: 2 }, generatedBy: 'resident-generate-v1' });
  const bindingMain = d.makeMain({ context: () => wxContext, env: allow });
  const revoked = await bindingMain(timerEvent);
  assert.equal(revoked.code, 0, JSON.stringify(revoked));
  assert.equal(revoked.data.results.length, 1);
  assert.equal(revoked.data.results[0].credentialId, made.credentialId);
  assert.equal(revoked.data.results[0].state, 'COMMAND_ACCEPTED');
  assert.equal(d.sends.length, 2);
  assert.equal((await d.store.get('lock_credentials', made.credentialId)).status, 'REVOKED');
  assert.equal((await d.store.get('lock_credentials', 'new_binding')).status, 'ACTIVE');
});

test('automatic cleanup is limited to the exact cleanup shortlist and feature-generated old generations', async () => {
  const f = fixture();
  const created = ok(await f.call(generate()));
  const grant = (await f.store.get('lock_credentials', created.credentialId)).grant;
  // A same-generation legacy credential (no feature marker) must survive.
  await f.store.put('lock_credentials', 'legacy_old', { userId: 'u1', deviceDocId: 'd1',
    deviceId: 'door1', leaseId: 'lease1', leaseRevision: 1, bindingRevision: 1, provider: 'ttlock',
    ttlockAccount: 'secondary', providerCredentialId: '555', status: 'ACTIVE', validFrom: VALID_FROM,
    validTo: VALID_TO, revision: 1, target: deviceTarget(f.device), grant });
  // Another tenant's generated record on a different lease/binding generation survives.
  await f.store.put('lock_credentials', 'other_tenant', { userId: 'u2', deviceDocId: 'd1',
    deviceId: 'door1', leaseId: 'lease2', leaseRevision: 1, bindingRevision: 2, provider: 'ttlock',
    ttlockAccount: 'secondary', providerCredentialId: '999', status: 'ACTIVE', validFrom: VALID_FROM,
    validTo: VALID_TO, revision: 1, target: deviceTarget(f.device), grant: { ...grant, userId: 'u2',
      leaseId: 'lease2', leaseRevision: 1, bindingRevision: 2 }, generatedBy: 'resident-generate-v1' });
  // Even a feature-marked row with a different account marker is not adopted.
  await f.store.put('lock_credentials', 'other_account', { userId: 'u1', deviceDocId: 'd1',
    deviceId: 'door1', leaseId: 'lease1', leaseRevision: 1, bindingRevision: 1, provider: 'ttlock',
    ttlockAccount: 'primary', providerCredentialId: '777', status: 'ACTIVE', validFrom: VALID_FROM,
    validTo: VALID_TO, revision: 1, target: deviceTarget(f.device), grant,
    generatedBy: 'resident-generate-v1' });
  const outboxId = await revokeLeaseAndQueue(f);

  // Remove door1 from the cleanup shortlist: no target may be touched, no send.
  const config = await f.store.get('resident_access_config', 'main');
  await f.store.put('resident_access_config', 'main', { ...config, passwordCleanupDeviceIds: ['another-door'] });
  const tokenMain = f.makeMain({ context: () => ({}),
    env: { LOCK_CREDENTIALS_OUTBOX_TRIGGER_TOKEN: MAINTENANCE_TOKEN } });
  const blocked = await tokenMain({ action: 'consumeCleanupOutbox', token: MAINTENANCE_TOKEN, limit: 10 });
  assert.equal(blocked.code, 0);
  assert.equal(blocked.data.attempted, 0);
  assert.equal(f.sends.length, 1);
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'ACTIVE');

  await f.store.put('resident_access_config', 'main', { ...config, revision: 2 });
  const cleaned = await tokenMain({ action: 'consumeCleanupOutbox', token: MAINTENANCE_TOKEN, limit: 10 });
  assert.equal(cleaned.code, 0, JSON.stringify(cleaned));
  assert.equal(cleaned.data.results.length, 1);
  assert.equal(cleaned.data.results[0].credentialId, created.credentialId);
  assert.equal(cleaned.data.results[0].state, 'COMMAND_ACCEPTED');
  assert.equal(f.sends.length, 2);
  assert.equal(bodyOf(f.sends[1]).get('keyboardPwdId'), '301');
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'REVOKED');
  assert.equal((await f.store.get('lock_credentials', 'legacy_old')).status, 'ACTIVE');
  assert.equal((await f.store.get('lock_credentials', 'other_tenant')).status, 'ACTIVE');
  assert.equal((await f.store.get('lock_credentials', 'other_account')).status, 'ACTIVE');
  assert.equal((await f.store.get('resident_access_outbox', outboxId)).status, 'PENDING_EXTERNAL');
});

test('automatic cleanup of a device-binding outbox uses the old binding generation and leaves a new tenant alone', async () => {
  const f = fixture();
  const created = ok(await f.call(generate()));
  const binding = await f.store.get('resident_device_bindings', 'd1');
  await f.store.put('resident_device_bindings', 'd1', { ...binding, revision: 2 });
  await f.store.put('resident_access_outbox', 'outboxDevice1', { schemaVersion: 1,
    kind: 'resident-device-revocation', status: 'PENDING_EXTERNAL', deviceDocId: 'd1',
    deviceId: 'door1', platform: 'ttlock', roomId: 'r1', houseId: 'h1', communityId: 'c1',
    revokedBindingRevision: 1, newBindingRevision: 2, reason: 'device-binding-updated',
    actions: ['face-revoke', 'lock-password-revoke'], createdAt: f.clock.value });
  const grant = (await f.store.get('lock_credentials', created.credentialId)).grant;
  await f.store.put('lock_credentials', 'new_tenant', { userId: 'u2', deviceDocId: 'd1',
    deviceId: 'door1', leaseId: 'lease2', leaseRevision: 1, bindingRevision: 2, provider: 'ttlock',
    ttlockAccount: 'secondary', providerCredentialId: '999', status: 'ACTIVE', validFrom: VALID_FROM,
    validTo: VALID_TO, revision: 1, target: deviceTarget(f.device), generatedBy: 'resident-generate-v1',
    grant: { ...grant, userId: 'u2', leaseId: 'lease2', bindingRevision: 2 } });
  const tokenMain = f.makeMain({ context: () => ({}),
    env: { LOCK_CREDENTIALS_OUTBOX_TRIGGER_TOKEN: MAINTENANCE_TOKEN } });
  const cleaned = await tokenMain({ action: 'consumeCleanupOutbox', token: MAINTENANCE_TOKEN, limit: 10 });
  assert.equal(cleaned.code, 0, JSON.stringify(cleaned));
  assert.equal(cleaned.data.results.length, 1);
  assert.equal(cleaned.data.results[0].credentialId, created.credentialId);
  assert.equal(f.sends.length, 2);
  assert.equal(bodyOf(f.sends[1]).get('lockId'), '123');
  assert.equal(bodyOf(f.sends[1]).get('keyboardPwdId'), '301');
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'REVOKED');
  assert.equal((await f.store.get('lock_credentials', 'new_tenant')).status, 'ACTIVE');

  // The same user can generate again on the new binding generation.
  const next = ok(await f.call(generate('generate-2')));
  assert.equal(next.status, 'COMMAND_ACCEPTED');
  assert.equal(f.sends.length, 3);
  assert.equal((await f.store.get('lock_credentials', next.credentialId)).bindingRevision, 2);
});

test('automatic cleanup defers without config and records a later success; ambiguous delete is auditable and never retried', async () => {
  const f = fixture();
  const created = ok(await f.call(generate()));
  await revokeLeaseAndQueue(f);
  const original = await f.store.get('resident_access_config', 'main');
  await f.store.put('resident_access_config', 'main', { ...original, passwordCleanupDispatchEnabled: false });
  const tokenMain = f.makeMain({ context: () => ({}),
    env: { LOCK_CREDENTIALS_OUTBOX_TRIGGER_TOKEN: MAINTENANCE_TOKEN } });
  const deferred = await tokenMain({ action: 'consumeCleanupOutbox', token: MAINTENANCE_TOKEN, limit: 10 });
  assert.equal(deferred.code, 0);
  assert.equal(deferred.data.results[0].state, 'DEFERRED');
  assert.equal(deferred.data.results[0].errorCode, 'PASSWORD_EXECUTION_DISABLED');
  assert.equal(f.sends.length, 1);
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'ACTIVE');
  await f.store.put('resident_access_config', 'main', { ...original, revision: 2 });
  const done = await tokenMain({ action: 'consumeCleanupOutbox', token: MAINTENANCE_TOKEN, limit: 10 });
  assert.equal(done.code, 0);
  assert.equal(done.data.results[0].state, 'COMMAND_ACCEPTED');
  assert.equal(f.sends.length, 2);
  assert.equal((await f.store.get('lock_credentials', created.credentialId)).status, 'REVOKED');

  const g = fixture({ transport: async ({ request }) => request.url.endsWith('/delete')
    ? { status: 200, body: { undecodable: true } }
    : { status: 200, body: { errcode: 0, keyboardPwdId: 301 } } });
  const made = ok(await g.call(generate()));
  await revokeLeaseAndQueue(g);
  const gMain = g.makeMain({ context: () => ({}),
    env: { LOCK_CREDENTIALS_OUTBOX_TRIGGER_TOKEN: MAINTENANCE_TOKEN } });
  const first = await gMain({ action: 'consumeCleanupOutbox', token: MAINTENANCE_TOKEN, limit: 10 });
  assert.equal(first.code, 0);
  assert.equal(first.data.results[0].state, 'UNKNOWN_NO_RETRY');
  assert.equal(first.data.results[0].errorCode, 'UNKNOWN_NO_RETRY');
  assert.equal(first.data.results[0].physicalStateVerified, false);
  assert.equal(g.sends.length, 2);
  assert.equal((await g.store.get('lock_credentials', made.credentialId)).status, 'ACTIVE');
  assert.equal((await g.store.find('lock_credential_cleanup_receipts', {}, 20)).length, 0);
  const jobs = await g.store.find('lock_credential_cleanup_jobs', {}, 20);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].state, 'UNKNOWN_NO_RETRY');
  assert.equal(jobs[0].errorCode, 'UNKNOWN_NO_RETRY');
  assert.equal(jobs[0].physicalStateVerified, false);
  await noStoredPin(g, bodyOf(g.sends[0]).get('keyboardPwd'));
  const second = await gMain({ action: 'consumeCleanupOutbox', token: MAINTENANCE_TOKEN, limit: 10 });
  assert.equal(second.code, 0);
  assert.equal(second.data.results[0].state, 'UNKNOWN_NO_RETRY');
  assert.equal(g.sends.length, 2);
});

test('generate and change share the live per-user/device rate window; replay does not consume and the window recovers', async () => {
  const f = fixture({ config: { passwordRateLimitMax: 2 } });
  const rateId = `rate_${createHash('sha256').update('u1\0d1').digest('hex')}`;
  const generated = ok(await f.call(generate('rate-generate')));
  let rate = await f.store.get('lock_credential_commands', rateId);
  assert.equal(rate.count, 1); // live implementation keeps rate state in commands
  const generateReplay = ok(await f.call(generate('rate-generate')));
  assert.equal(generateReplay.commandId, generated.commandId);
  rate = await f.store.get('lock_credential_commands', rateId);
  assert.equal(rate.count, 1);
  assert.equal(f.sends.length, 1);

  const changeRequest = { action: 'change', deviceId: 'door1', credentialId: generated.credentialId,
    revision: 1, requestId: 'rate-change-1', pin: '765432' };
  const changed = ok(await f.call(changeRequest));
  assert.equal(changed.status, 'COMMAND_ACCEPTED');
  assert.equal(f.sends.length, 2);
  rate = await f.store.get('lock_credential_commands', rateId);
  assert.equal(rate.count, 2);
  const changeReplay = ok(await f.call(changeRequest));
  assert.equal(changeReplay.commandId, changed.commandId);
  assert.equal(f.sends.length, 2);
  rate = await f.store.get('lock_credential_commands', rateId);
  assert.equal(rate.count, 2);

  await fail(f, { ...changeRequest, revision: 2, requestId: 'rate-change-2', pin: '112233' },
    TENANT, 'PASSWORD_RATE_LIMIT');
  assert.equal(f.sends.length, 2);
  rate = await f.store.get('lock_credential_commands', rateId);
  assert.equal(rate.count, 2);
  f.clock.value += 600000; // windowStart + passwordRateLimitWindowMs
  const recovered = ok(await f.call({ ...changeRequest, revision: 2,
    requestId: 'rate-change-3', pin: '112233' }));
  assert.equal(recovered.status, 'COMMAND_ACCEPTED');
  assert.equal(f.sends.length, 3);
  rate = await f.store.get('lock_credential_commands', rateId);
  assert.equal(rate.count, 1);
});

test('missing or incomplete secondary sys_config account configuration closes generate without provider calls', async () => {
  for (const present of [[], ['client_id', 'client_secret', 'username']]) {
    const f = fixture();
    const calls = [];
    for (const [index, field] of present.entries()) {
      await f.store.put('sys_config', `synthetic_${index}`, { key: 'ttlock_secondary_' + field,
        value: 'synthetic-config-value' });
    }
    let sequence = 0;
    const main = createMain({ cloud: { getWXContext: () => TENANT }, store: f.store, key: KEY,
      env: {}, now: () => f.clock.value, randomId: () => `synthetic_${++sequence}`,
      randomPin: () => '48261573', fetchImpl: async (url, init) => {
        calls.push({ url, body: init && init.body });
        throw Error('provider transport must not run without secondary account configuration');
      } });
    const list = await main({ action: 'list', deviceId: 'door1' });
    assert.equal(list.code, 0, JSON.stringify(list));
    assert.equal(list.data.residentGenerateReady, false);
    const result = await main(generate());
    assert.equal(result.code, 'PROVIDER_CONFIGURATION_REQUIRED', JSON.stringify(result));
    assert.equal(result.data, null);
    assert.equal(calls.length, 0);
    assert.equal((await f.store.find('lock_credential_commands', {}, 20)).length, 0);
  }
});

test('integrated default provider still uses sys_config secondary session and cnapi for timed generation', async () => {
  const requests = [];
  const identityId = `wx_${createHash('sha256').update('wxapp\0tenant').digest('hex')}`;
  const seed = {
    users: [{ _id: 'u1', _openid: 'tenant', wechatAppId: 'wxapp', role: 'user',
      phone: '13800000000', phoneBoundAt: VALID_FROM, houses: ['h1'] }],
    devices: [{ _id: 'd1', deviceId: 'door1', platform: 'ttlock', type: 'unit', houseId: 'h1',
      lockId: 123, gatewayId: 'gateway1', ttlockAccount: 'secondary' }],
    tenant_auth_identities: [{ _id: identityId, appId: 'wxapp', openid: 'tenant', userId: 'u1' }],
    rooms: [{ _id: 'r1', houseId: 'h1', communityId: 'c1' }],
    resident_leases: [{ _id: 'lease1', userId: 'u1', roomId: 'r1', houseId: 'h1', communityId: 'c1',
      contractId: 'contract1', contractRevision: 1, qualification: 'signed', status: 'active',
      validFrom: VALID_FROM, validTo: VALID_TO, revision: 1 }],
    resident_access_heads: [{ _id: 'u1', userId: 'u1', revision: 1, leaseIds: ['lease1'] }],
    resident_device_bindings: [{ _id: 'd1', schemaVersion: 1, enabled: true, revision: 1,
      deviceDocId: 'd1', deviceId: 'door1', scope: 'unit', roomId: 'r1', houseId: 'h1',
      communityId: 'c1', target: deviceTarget({ _id: 'd1', deviceId: 'door1', platform: 'ttlock',
        type: 'unit', houseId: 'h1', lockId: 123, gatewayId: 'gateway1' }) }],
    tenancy_contracts: [{ _id: 'contract1', leaseId: 'lease1', userId: 'u1', roomId: 'r1',
      houseId: 'h1', communityId: 'c1', revision: 1, status: 'confirmed', qualification: 'signed',
      signedAt: VALID_FROM, evidenceRef: 'synthetic-confirmation', validFrom: VALID_FROM,
      validTo: VALID_TO }],
    resident_access_config: [baseConfig()],
    sys_config: [
      { _id: 's1', key: 'ttlock_secondary_client_id', value: 'synthetic-secondary-client' },
      { _id: 's2', key: 'ttlock_secondary_client_secret', value: 'synthetic-secondary-secret' },
      { _id: 's3', key: 'ttlock_secondary_username', value: 'synthetic-secondary-user' },
      { _id: 's4', key: 'ttlock_secondary_password_md5', value: 'synthetic-password-md5' },
    ],
  };
  const store = createMemoryStore(seed);
  const clock = { value: NOW };
  let sequence = 0;
  const fetchImpl = async (url, init) => {
    requests.push({ url, body: init && init.body });
    if (url === 'https://cnapi.ttlock.com/oauth2/token') {
      return { status: 200, ok: true, json: async () => ({ access_token: 'synthetic-session-token' }) };
    }
    if (url === 'https://cnapi.ttlock.com/v3/lock/list') {
      return { status: 200, ok: true, json: async () => ({ errcode: 0, total: 1, pageNo: 1,
        pages: 1, list: [{ lockId: 123 }] }) };
    }
    if (url === 'https://cnapi.ttlock.com/v3/keyboardPwd/add') {
      return { status: 200, ok: true, json: async () => ({ errcode: 0, keyboardPwdId: 301 }) };
    }
    throw Error('unexpected synthetic URL');
  };
  const main = createMain({ cloud: { getWXContext: () => TENANT }, store, key: KEY,
    env: {}, fetchImpl, now: () => clock.value, randomId: () => `synthetic_${++sequence}`,
    randomPin: () => '48261573' });
  const created = await main(generate());
  assert.equal(created.code, 0, JSON.stringify(created));
  assert.equal(created.data.status, 'COMMAND_ACCEPTED');
  assert.equal(created.data.pin, '48261573');
  assert.equal(requests.length, 3);
  assert.equal(requests[0].url, 'https://cnapi.ttlock.com/oauth2/token');
  assert.equal(requests[1].url, 'https://cnapi.ttlock.com/v3/lock/list');
  assert.equal(requests.every(item => item.url.startsWith('https://cnapi.ttlock.com/')), true);
  const add = requests[requests.length - 1];
  assert.equal(add.url, 'https://cnapi.ttlock.com/v3/keyboardPwd/add');
  const addBody = new URLSearchParams(add.body);
  assert.equal(addBody.get('keyboardPwdType'), '3');
  assert.equal(addBody.get('keyboardPwd'), '48261573');
  assert.equal(addBody.get('lockId'), '123');
  // The session token is sent only to the provider transport, never returned.
  assert.equal(JSON.stringify(created).includes('synthetic-session-token'), false);
});
