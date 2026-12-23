'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createMemoryStore } = require('../lockCredentials/lib/store');
const { createLockCredentialService, parseInput } = require('../lockCredentials/lib/service');
const { createTTLockAdapter, buildTTLockRequest, normalizeTTLock } = require('../lockCredentials/lib/providers');
const { createSecretBox } = require('../lockCredentials/lib/secret');
const { createMain } = require('../lockCredentials');
const { authorizeAccess, deviceTarget } = require('../lockCredentials/lib/access-policy');
const context = { APPID: 'wxapp', OPENID: 'tenant' };
const KEY = Buffer.alloc(32, 7); // synthetic test-only key, not deployed configuration
const CONTRACT = 'ttlock-keyboardpwd-v3-gateway-v1';
function fixture(options = {}) {
  const clock = { value: 10000 };
  const user = { _id: 'u1', _openid: 'tenant', wechatAppId: 'wxapp', role: 'user',
    phone: '13800000000', phoneBoundAt: 1000, houses: ['h1'] };
  const device = { _id: 'd1', deviceId: 'door1', platform: 'ttlock', type: 'unit', houseId: 'h1', lockId: 123, gatewayId: 'gateway1' };
  const identityId = `wx_${createHash('sha256').update('wxapp\0tenant').digest('hex')}`;
  const lease = { _id: 'lease1', userId: 'u1', roomId: 'r1', houseId: 'h1', communityId: 'c1',
    contractId: 'contract1', contractRevision: 1, qualification: 'signed', status: 'active', validFrom: 1000, validTo: 100000, revision: 1 };
  const seed = {
    users: [user], devices: [device], tenant_auth_identities: [{ _id: identityId, appId: 'wxapp', openid: 'tenant', userId: 'u1' }],
    rooms: [{ _id: 'r1', houseId: 'h1', communityId: 'c1' }],
    resident_leases: [lease], resident_access_heads: [{ _id: 'u1', userId: 'u1', revision: 1, leaseIds: ['lease1'] }],
    resident_device_bindings: [{ _id: 'd1', schemaVersion: 1, enabled: true, revision: 1,
      deviceDocId: 'd1', deviceId: 'door1', scope: 'unit', roomId: 'r1', houseId: 'h1', communityId: 'c1', target: deviceTarget(device) }],
    tenancy_contracts: [{ _id: 'contract1', leaseId: 'lease1', userId: 'u1', roomId: 'r1', houseId: 'h1', communityId: 'c1',
      revision: 1, status: 'confirmed', qualification: 'signed', signedAt: 1000, evidenceRef: 'synthetic-confirmation', validFrom: 1000, validTo: 100000 }],
    resident_access_config: [{ _id: 'main', enabled: true, passwordDispatchEnabled: true,
      revision: 1, passwordContracts: { ttlock: CONTRACT } }],
  };
  options.mutateSeed?.(seed);
  const base = createMemoryStore(seed), sends = [];
  const store = options.wrapStore ? options.wrapStore(base) : base;
  const adapter = createTTLockAdapter({ now: () => clock.value,
    tokenProvider: options.tokenProvider ? () => options.tokenProvider({ store, base, clock }) : async () => ({ clientId: 'synthetic-client', accessToken: 'synthetic-token' }),
    transport: async request => {
      sends.push(request);
      if (options.transport) return options.transport({ request, store, base, clock });
      return { status: 200, body: { errcode: 0, keyboardPwdId: 301 } };
    } });
  let sequence = 0;
  const service = createLockCredentialService({ store, key: Object.hasOwn(options, 'key') ? options.key : KEY,
    providers: options.providers ?? { ttlock: adapter }, authorizeAccess: options.authorizeAccess || authorizeAccess,
    now: () => clock.value, randomId: () => `synthetic_${++sequence}` });
  return { service, store, base, sends, clock, user, device, lease };
}
const add = (requestId = 'request1', pin = '654321') => ({ action: 'add', deviceId: 'door1', requestId, pin });
const runAdd = f => f.service.handle(add(), context);
const rejectsCode = (work, code) => assert.rejects(work, error => error.code === code);

test('add -> list -> change -> delete uses owned credential revision, no secret projection', async () => {
  const f = fixture();
  const created = await runAdd(f);
  assert.equal(created.status, 'COMMAND_ACCEPTED'); assert.equal(created.revision, 1);
  let list = await f.service.handle({ action: 'list', deviceId: 'door1' }, context);
  assert.deepEqual(list.credentials, [{ credentialId: created.credentialId, revision: 1, status: 'ACTIVE', validFrom: 1000, validTo: 100000 }]);
  const changed = await f.service.handle({ action: 'change', deviceId: 'door1', credentialId: created.credentialId,
    revision: 1, requestId: 'change1', pin: '765432' }, context);
  assert.equal(changed.status, 'COMMAND_ACCEPTED'); assert.equal(changed.revision, 2);
  const request = new URLSearchParams(f.sends[1].body);
  assert.equal(request.get('newKeyboardPwd'), '765432'); assert.equal(request.has('keyboardPwd'), false);
  const deleted = await f.service.handle({ action: 'delete', deviceId: 'door1', credentialId: created.credentialId, revision: 2, requestId: 'delete1' }, context);
  assert.equal(deleted.status, 'COMMAND_ACCEPTED'); assert.equal(deleted.revision, 3);
  list = await f.service.handle({ action: 'list', deviceId: 'door1' }, context);
  assert.equal(list.credentials[0].status, 'REVOKED'); assert.equal(f.sends.length, 3);
  const publicText = JSON.stringify([created, changed, deleted, list]);
  for (const value of ['654321', '765432', 'providerCredentialId', 'synthetic-token', 'envelope']) assert.equal(publicText.includes(value), false);
  for (const row of await f.store.find('lock_credential_commands', { kind: 'command' }, 20)) assert.equal(Object.hasOwn(row, 'envelope'), false);
});
test('TTLock dates derive from lease, exclusive upper bound and gateway operation fields', () => {
  const device = { lockId: 123 }, cfg = { clientId: 'c', accessToken: 't' };
  for (const operation of ['add', 'change', 'delete']) {
    const req = buildTTLockRequest({ operation, device, pin: '123456', providerCredentialId: '301', validFrom: 1000, validTo: 20000 }, cfg, 10000);
    const body = new URLSearchParams(req.body);
    assert.equal(req.url, `https://cnapi.ttlock.com/v3/keyboardPwd/${operation}`);
    assert.equal(body.get(operation === 'add' ? 'addType' : operation === 'change' ? 'changeType' : 'deleteType'), '2');
    if (operation !== 'delete') { assert.equal(body.get('startDate'), '1000'); assert.equal(body.get('endDate'), '19999'); }
    else assert.equal(body.has('keyboardPwd'), false);
  }
});
test('malformed TTLock IDs/status are UNKNOWN, never acceptance', () => {
  for (const keyboardPwdId of [null, 'oops', -1, 0, {}, '999999999999999999']) assert.equal(normalizeTTLock({ status: 200, body: { errcode: 0, keyboardPwdId } }, 'add').outcome, 'UNKNOWN_NO_RETRY');
  assert.equal(normalizeTTLock({ status: 500, body: { errcode: 0, keyboardPwdId: 301 } }, 'add').outcome, 'UNKNOWN_NO_RETRY');
  assert.equal(normalizeTTLock({ status: 200, body: { errcode: -1 } }, 'add').outcome, 'DEVICE_REJECTED');
  assert.equal(normalizeTTLock({ status: 200, body: { errcode: 0, keyboardPwdId: 301, lockId: 999 } }, 'add', null, 123).outcome, 'UNKNOWN_NO_RETRY');
});
test('reject event identity, hidden property, symbols and getter without evaluating it', () => {
  assert.throws(() => parseInput({ ...add(), userId: 'u1' }), /INVALID_INPUT/);
  const hidden = add(); Object.defineProperty(hidden, 'x', { value: 1 });
  assert.throws(() => parseInput(hidden), /INVALID_INPUT/);
  assert.throws(() => parseInput({ ...add(), [Symbol('hidden')]: 1 }), /INVALID_INPUT/);
  let read = false; const getter = add(); Object.defineProperty(getter, 'pin', { enumerable: true, get() { read = true; return '123456'; } });
  assert.throws(() => parseInput(getter), /INVALID_INPUT/); assert.equal(read, false);
  assert.throws(() => parseInput({ action: '__proto__' }), /INVALID_INPUT/);
  let coerced = false;
  assert.throws(() => parseInput({ action: { toString() { coerced = true; return 'add'; } } }), /INVALID_INPUT/);
  assert.equal(coerced, false);
});
test('missing/forged trusted context has no writes or provider mutation', async () => {
  for (const ctx of [null, {}, { APPID: 'otherApp', OPENID: 'tenant' }, { APPID: 'wxapp', OPENID: 'otherUser' }]) {
    const f = fixture(); await assert.rejects(() => f.service.handle(add(), ctx));
    assert.equal(f.sends.length, 0); assert.equal((await f.store.find('lock_credential_commands', {}, 20)).length, 0);
  }
});
test('disabled account, unverified phone, public gate, missing lease, admin without lease deny', async () => {
  const cases = [s => { s.users[0].disabled = true; }, s => { delete s.users[0].phoneBoundAt; },
    s => { s.devices[0].type = 'main'; }, s => { s.resident_leases[0].status = 'revoked'; },
    s => { s.users[0].role = 'admin'; s.resident_access_heads[0].leaseIds = []; }];
  for (const mutateSeed of cases) { const f = fixture({ mutateSeed }); await assert.rejects(() => runAdd(f)); assert.equal(f.sends.length, 0); }
});
test('exact lease upper bound fails, lower bound allows only current valid lease', async () => {
  const f = fixture(); f.clock.value = 100000; await assert.rejects(() => runAdd(f)); assert.equal(f.sends.length, 0);
  const g = fixture(); g.clock.value = 1000; assert.equal((await runAdd(g)).status, 'COMMAND_ACCEPTED');
});
test('same request ID repeated/concurrent invokes one mutation only', async () => {
  const f = fixture(); const answers = await Promise.all([runAdd(f), runAdd(f), runAdd(f)]);
  assert.equal(f.sends.length, 1); assert.equal(new Set(answers.map(x => x.commandId)).size, 1);
  const replay = await runAdd(f); assert.equal(replay.status, 'COMMAND_ACCEPTED'); assert.equal(f.sends.length, 1);
  await rejectsCode(() => f.service.handle(add('request1', '111111'), context), 'REQUEST_ID_CONFLICT');
});
test('concurrent different request IDs cannot mutate same device twice', async () => {
  const f = fixture(); const answers = await Promise.allSettled([runAdd(f), f.service.handle(add('request2'), context)]);
  assert.equal(answers.filter(x => x.status === 'fulfilled').length, 1); assert.equal(f.sends.length, 1);
});
test('wrong revision/device/credential owner deny zero additional mutations', async () => {
  const f = fixture(); const created = await runAdd(f);
  const bad = { action: 'change', deviceId: 'door1', credentialId: created.credentialId, revision: 9, requestId: 'change', pin: '234567' };
  await rejectsCode(() => f.service.handle(bad, context), 'CREDENTIAL_REVISION_CONFLICT');
  const row = await f.store.get('lock_credentials', created.credentialId); await f.store.put('lock_credentials', row._id, { ...row, userId: 'other' });
  await rejectsCode(() => f.service.handle({ ...bad, revision: 1 }, context), 'CREDENTIAL_REVISION_CONFLICT');
  assert.equal(f.sends.length, 1);
});
test('encryption mandatory; disabled dispatch/missing provider contract have zero writes', async () => {
  for (const options of [{ key: null }, { providers: {} }, { mutateSeed: s => { s.resident_access_config[0].passwordDispatchEnabled = false; } },
    { mutateSeed: s => { s.resident_access_config[0].passwordContracts = {}; } }]) {
    const f = fixture(options); await assert.rejects(() => runAdd(f));
    assert.equal(f.sends.length, 0); assert.equal((await f.store.find('lock_credential_commands', {}, 20)).length, 0);
  }
});
test('AES-GCM rejects changed ciphertext or AAD; no PIN appears in encrypted envelope', () => {
  const box = createSecretBox(KEY), envelope = box.encrypt({ pin: '654321' }, 'command1');
  assert.equal(JSON.stringify(envelope).includes('654321'), false);
  assert.deepEqual(box.decrypt(envelope, 'command1'), { pin: '654321' });
  assert.throws(() => box.decrypt(envelope, 'other-command'), /SECRET_STORAGE_UNAVAILABLE/);
  assert.throws(() => box.decrypt({ ...envelope, ciphertext: 'AAAA' }, 'command1'), /SECRET_STORAGE_UNAVAILABLE/);
});
test('lease revoked during auth preparation is rejected immediately before transport', async () => {
  const f = fixture({ tokenProvider: async ({ base }) => {
    const lease = await base.get('resident_leases', 'lease1'); await base.put('resident_leases', 'lease1', { ...lease, status: 'revoked', revision: 2 });
    return { clientId: 'c', accessToken: 't' };
  } });
  const result = await runAdd(f); assert.equal(result.status, 'INVALIDATED'); assert.equal(f.sends.length, 0);
  const command = await f.store.get('lock_credential_commands', result.commandId); assert.equal(Object.hasOwn(command, 'envelope'), false);
});
test('token preparation crosses expiry: no provider mutation', async () => {
  const f = fixture({ tokenProvider: async ({ clock }) => { clock.value = 100000; return { clientId: 'c', accessToken: 't' }; } });
  assert.equal((await runAdd(f)).status, 'INVALIDATED'); assert.equal(f.sends.length, 0);
});
test('clock rollback inside lease cannot extend a reserved password command', async () => {
  const f = fixture({ tokenProvider: async ({ clock }) => { clock.value = 9000; return { clientId: 'c', accessToken: 't' }; } });
  assert.equal((await runAdd(f)).status, 'INVALIDATED'); assert.equal(f.sends.length, 0);
});
test('fresh clock after awaited authorization closes last-read expiry boundary', async () => {
  let calls = 0, f;
  f = fixture({ authorizeAccess: async args => {
    const grant = await authorizeAccess(args); if (++calls === 3) f.clock.value = grant.validTo; return grant;
  } });
  assert.equal((await runAdd(f)).status, 'INVALIDATED'); assert.equal(f.sends.length, 0);
});
test('unknown provider response is immutable nonretry, blocks next command and purges PIN', async () => {
  const f = fixture({ transport: async () => ({ status: 200, body: { anything: true } }) });
  const first = await runAdd(f); assert.equal(first.status, 'UNKNOWN_NO_RETRY');
  const replay = await runAdd(f); assert.equal(replay.status, 'UNKNOWN_NO_RETRY');
  await rejectsCode(() => f.service.handle(add('next'), context), 'PASSWORD_OPERATION_UNRESOLVED');
  assert.equal(f.sends.length, 1); const row = await f.store.get('lock_credential_commands', first.commandId);
  assert.equal(Object.hasOwn(row, 'envelope'), false); assert.equal((await f.store.find('lock_credentials', {}, 20)).length, 0);
  assert.equal((await f.store.find('resident_access_outbox', {}, 20))[0].kind, 'lock-password-reconcile');
});
test('provider throw after send is unknown, never retry or raw secret error', async () => {
  const f = fixture({ transport: async () => { throw new Error('secret-body-654321'); } });
  const result = await runAdd(f); assert.equal(result.status, 'UNKNOWN_NO_RETRY');
  assert.equal(JSON.stringify(result).includes('654321'), false); await runAdd(f); assert.equal(f.sends.length, 1);
});
test('accepted write raced with revoke queues external cleanup rather than active permission', async () => {
  const f = fixture({ transport: async ({ base }) => {
    const lease = await base.get('resident_leases', 'lease1'); await base.put('resident_leases', 'lease1', { ...lease, status: 'revoked', revision: 2 });
    return { status: 200, body: { errcode: 0, keyboardPwdId: 301 } };
  } });
  const result = await runAdd(f); assert.equal(result.status, 'COMMAND_ACCEPTED');
  assert.equal((await f.store.get('lock_credentials', result.credentialId)).status, 'REVOCATION_PENDING');
  const outbox = await f.store.find('resident_access_outbox', {}, 20); assert.equal(outbox.length, 1); assert.equal(outbox[0].status, 'PENDING_EXTERNAL');
});
test('tampered envelope is invalidated without provider invocation', async () => {
  const f = fixture({ wrapStore: base => ({ ...base, transaction: work => base.transaction(tx => work({ ...tx,
    put: (collection, id, value) => tx.put(collection, id,
      collection === 'lock_credential_commands' && value.kind === 'command' && value.status === 'PREPARED'
        ? { ...value, envelope: { ...value.envelope, ciphertext: 'AAAA' } } : value),
  })) }) });
  const result = await runAdd(f); assert.equal(result.status, 'INVALIDATED'); assert.equal(f.sends.length, 0);
});
test('status is owner only; list does not expose provider credential IDs', async () => {
  const f = fixture(); const result = await runAdd(f);
  assert.equal((await f.service.handle({ action: 'getStatus', commandId: result.commandId }, context)).status, 'COMMAND_ACCEPTED');
  await assert.rejects(() => f.service.handle({ action: 'getStatus', commandId: result.commandId }, { APPID: 'wxapp', OPENID: 'other' }));
  assert.equal(JSON.stringify(await f.service.handle({ action: 'list', deviceId: 'door1' }, context)).includes('providerCredentialId'), false);
});
test('delete after lease expiry is not allowed through tenant endpoint', async () => {
  const f = fixture(), created = await runAdd(f); f.clock.value = 100000;
  await assert.rejects(() => f.service.handle({ action: 'delete', deviceId: 'door1', credentialId: created.credentialId, revision: 1, requestId: 'expired-delete' }, context));
  assert.equal(f.sends.length, 1);
});
test('Tuya product is outside this feature: no adapter export and no credential mutation', async () => {
  assert.equal(Object.hasOwn(require('../lockCredentials/lib/providers'), 'createTuyaAdapter'), false);
  const f = fixture({ mutateSeed: seed => { seed.devices[0].platform = 'tuya'; } });
  await rejectsCode(() => runAdd(f), 'UNIT_LOCK_REQUIRED');
  assert.equal(f.sends.length, 0); assert.equal((await f.store.find('lock_credential_commands', {}, 20)).length, 0);
});
test('injecting a Tuya capability cannot enable its excluded product branch or listing', async () => {
  let invoked = 0;
  const f = fixture({ providers: { tuya: { contractVersion: 'not-supported', validatePin: () => true, execute: async () => { invoked++; } } },
    mutateSeed: seed => { seed.devices[0].platform = 'tuya'; seed.resident_access_config[0].passwordContracts.tuya = 'not-supported'; } });
  await rejectsCode(() => runAdd(f), 'UNIT_LOCK_REQUIRED');
  await rejectsCode(() => f.service.handle({ action: 'list', deviceId: 'door1' }, context), 'UNIT_LOCK_REQUIRED');
  assert.equal(invoked, 0); assert.equal(f.sends.length, 0);
});
test('public entry is injectable and sanitizes unexpected error codes', async () => {
  const f = fixture(); const main = createMain({ cloud: { getWXContext: () => context }, store: f.store,
    key: KEY, providers: {}, now: () => 10000 });
  const result = await main(add()); assert.equal(result.code, 'PROVIDER_CONFIGURATION_REQUIRED');
  assert.equal(result.data, null); assert.equal(JSON.stringify(result).includes('654321'), false);
});
test('business+audit rollback prevents provider mutation and leaves no reservation', async () => {
  const f = fixture({ wrapStore: base => ({ ...base, transaction: work => base.transaction(tx => work({ ...tx,
    put: async (collection, id, value) => { if (collection === 'lock_credential_audit') throw Error('synthetic-commit-failure'); return tx.put(collection, id, value); },
  })) }) });
  await assert.rejects(() => runAdd(f)); assert.equal(f.sends.length, 0);
  assert.equal((await f.store.find('lock_credential_commands', {}, 20)).length, 0);
});
test('final DB failure after write reports unknown and never replays; later status purges expired envelope', async () => {
  let txCount = 0;
  const f = fixture({ wrapStore: base => ({ ...base, transaction: work => {
    if (++txCount === 4) return Promise.reject(Error('synthetic-final-commit-failure'));
    return base.transaction(work);
  } }) });
  const result = await runAdd(f); assert.equal(result.status, 'UNKNOWN_NO_RETRY'); assert.equal(result.persistenceVerified, false); assert.equal(f.sends.length, 1);
  const original = await f.store.get('lock_credential_commands', result.commandId); assert.equal(original.status, 'EXECUTING');
  await runAdd(f); assert.equal(f.sends.length, 1);
  f.clock.value = 40001;
  const expired = await f.service.handle({ action: 'getStatus', commandId: result.commandId }, context);
  assert.equal(expired.status, 'UNKNOWN_NO_RETRY');
  assert.equal(Object.hasOwn(await f.store.get('lock_credential_commands', result.commandId), 'envelope'), false);
});

const adminContext = { APPID: 'wxapp', OPENID: 'operator' };
async function cleanupFixture(options = {}) {
  const f = fixture(options), created = await runAdd(f);
  await f.base.put('users', 'admin1', { _id: 'admin1', _openid: 'operator', wechatAppId: 'wxapp', role: 'admin' });
  const mapping = `wx_${createHash('sha256').update('wxapp\0operator').digest('hex')}`;
  await f.base.put('tenant_auth_identities', mapping, { appId: 'wxapp', openid: 'operator', userId: 'admin1' });
  await f.base.put('resident_access_config', 'main', { enabled: true, passwordDispatchEnabled: false,
    passwordCleanupDispatchEnabled: true, revision: 2, passwordContracts: { ttlock: CONTRACT } });
  await f.base.put('resident_leases', 'lease1', { ...f.lease, status: 'revoked', revision: 2 });
  await f.base.put('resident_access_outbox', 'outboxLease1', { schemaVersion: 1,
    kind: 'resident-access-revocation', status: 'PENDING_EXTERNAL', leaseId: 'lease1', userId: 'u1',
    roomId: 'r1', houseId: 'h1', communityId: 'c1', leaseRevision: 2, revokedGrantRevision: 1,
    actions: ['face-revoke', 'lock-password-revoke'], createdAt: 10000 });
  return { ...f, created, cleanup: { action: 'revokeCredential', outboxId: 'outboxLease1',
    credentialId: created.credentialId, revision: 1, requestId: 'cleanup1' } };
}
test('admin cleanup deletes known revoked lease generation even after lease expiry, source remains pending other effects', async () => {
  const f = await cleanupFixture(); f.clock.value = 100001;
  const result = await f.service.handle(f.cleanup, adminContext);
  assert.equal(result.status, 'COMMAND_ACCEPTED'); assert.equal(result.revision, 2);
  assert.equal(result.cleanupStatus, 'PENDING_EXTERNAL'); assert.equal(f.sends.length, 2);
  assert.equal(new URLSearchParams(f.sends[1].body).get('keyboardPwdId'), '301');
  const row = await f.base.get('lock_credentials', f.created.credentialId); assert.equal(row.status, 'REVOKED'); assert.equal(row.userId, 'u1');
  const receipt = await f.base.get('lock_credential_cleanup_receipts', result.cleanupReceiptId);
  assert.equal(receipt.providerReceiptConfirmed, true); assert.equal(receipt.physicalStateVerified, false);
  assert.equal((await f.base.get('resident_access_outbox', 'outboxLease1')).status, 'PENDING_EXTERNAL');
  assert.equal(JSON.stringify(receipt).includes('654321'), false);
});
test('tenant/editor cannot invoke cleanup and no anonymous target is accepted', async () => {
  const f = await cleanupFixture();
  await rejectsCode(() => f.service.handle(f.cleanup, context), 'ADMIN_REQUIRED');
  await f.base.put('users', 'admin1', { _id: 'admin1', _openid: 'operator', wechatAppId: 'wxapp', role: 'editor' });
  await rejectsCode(() => f.service.handle(f.cleanup, adminContext), 'ADMIN_REQUIRED');
  assert.equal(f.sends.length, 1);
  assert.throws(() => parseInput({ ...f.cleanup, lockId: 9999 }), /INVALID_INPUT/);
});
test('old revocation outbox cannot delete renewed credential generation under same credential ID', async () => {
  const f = await cleanupFixture(), row = await f.base.get('lock_credentials', f.created.credentialId);
  await f.base.put('lock_credentials', row._id, { ...row, revision: 2, leaseRevision: 2,
    grant: { ...row.grant, leaseRevision: 2, contractRevision: 2, headRevision: 2 } });
  await rejectsCode(() => f.service.handle({ ...f.cleanup, revision: 2 }, adminContext), 'CLEANUP_GENERATION_MISMATCH');
  assert.equal(f.sends.length, 1); assert.equal((await f.base.get('lock_credentials', row._id)).status, 'ACTIVE');
});
test('cleanup device outbox uses stored old target, not a rebound current device target', async () => {
  const f = await cleanupFixture();
  await f.base.put('devices', 'd1', { ...f.device, lockId: 9999 });
  await f.base.put('resident_device_bindings', 'd1', { revision: 2 });
  await f.base.put('resident_access_outbox', 'outboxDevice1', { schemaVersion: 1,
    kind: 'resident-device-revocation', status: 'PENDING_EXTERNAL', deviceDocId: 'd1', deviceId: 'door1', platform: 'ttlock',
    roomId: 'r1', houseId: 'h1', communityId: 'c1', revokedBindingRevision: 1, newBindingRevision: 2,
    actions: ['face-revoke', 'lock-password-revoke'], createdAt: 10000 });
  const result = await f.service.handle({ ...f.cleanup, outboxId: 'outboxDevice1' }, adminContext);
  assert.equal(result.status, 'COMMAND_ACCEPTED'); assert.equal(new URLSearchParams(f.sends[1].body).get('lockId'), '123');
});
test('cleanup duplicate request sends once, new request cannot re-delete confirmed revoked credential', async () => {
  const f = await cleanupFixture();
  const first = await f.service.handle(f.cleanup, adminContext);
  const second = await f.service.handle(f.cleanup, adminContext);
  assert.equal(first.commandId, second.commandId); assert.equal(second.status, 'COMMAND_ACCEPTED'); assert.equal(f.sends.length, 2);
  await assert.rejects(() => f.service.handle({ ...f.cleanup, requestId: 'new-cleanup' }, adminContext));
  assert.equal(f.sends.length, 2);
});
test('cleanup provider unknown preserves ACTIVE/pending fact and never retries or creates confirmed receipt', async () => {
  let count = 0;
  const f = await cleanupFixture({ transport: async () => (++count === 1
    ? { status: 200, body: { errcode: 0, keyboardPwdId: 301 } }
    : { status: 200, body: { undecodable: true } }) });
  const first = await f.service.handle(f.cleanup, adminContext); assert.equal(first.status, 'UNKNOWN_NO_RETRY');
  assert.equal((await f.base.get('lock_credentials', f.created.credentialId)).status, 'ACTIVE');
  assert.equal((await f.base.find('lock_credential_cleanup_receipts', {}, 20)).length, 0);
  assert.equal((await f.base.get('resident_access_outbox', 'outboxLease1')).status, 'PENDING_EXTERNAL');
  await f.service.handle(f.cleanup, adminContext); assert.equal(f.sends.length, 2);
  await rejectsCode(() => f.service.handle({ ...f.cleanup, requestId: 'new-cleanup' }, adminContext), 'PASSWORD_OPERATION_UNRESOLVED');
  assert.equal(f.sends.length, 2);
});
test('cleanup has separate disabled-by-default dispatch gate and needs durable exact source', async () => {
  const f = await cleanupFixture();
  const cfg = await f.base.get('resident_access_config', 'main');
  await f.base.put('resident_access_config', 'main', { ...cfg, passwordCleanupDispatchEnabled: false });
  await rejectsCode(() => f.service.handle(f.cleanup, adminContext), 'PASSWORD_EXECUTION_DISABLED');
  await f.base.put('resident_access_config', 'main', cfg);
  await rejectsCode(() => f.service.handle({ ...f.cleanup, outboxId: 'missing' }, adminContext), 'CLEANUP_SOURCE_REQUIRED');
  assert.equal(f.sends.length, 1);
});

test('list advertises resident changes only with configured dispatch and provider, never writes', async () => {
  for(const options of [{}, {key:null}, {providers:{}}, {mutateSeed:s=>{s.resident_access_config[0].passwordDispatchEnabled=false;}}]) {
    const f=fixture(options);
    const result=await f.service.handle({action:'list',deviceId:'door1'},context);
    assert.equal(result.residentChangeReady,Object.keys(options).length===0);
    assert.equal(f.sends.length,0);
  }
});
test('list excludes adoption of prior account credentials and stale grants', async()=>{
 const f=fixture();
 const added=await runAdd(f);
 const saved=await f.store.get('lock_credentials',added.credentialId);
 for(const patch of [{ttlockAccount:'other'},{target:null},{grant:{...saved.grant,headRevision:2}}]){
   await f.store.put('lock_credentials',added.credentialId,{...saved,...patch});
   const list=await f.service.handle({action:'list',deviceId:'door1'},context);
   assert.ok(list.credentials.every(c=>c.status!=='ACTIVE'));
 }
 assert.equal(f.sends.length,1);
});
