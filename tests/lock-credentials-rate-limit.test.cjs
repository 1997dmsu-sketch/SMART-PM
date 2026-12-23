'use strict';
// 住户自助改密 · 频率限制与第二账号保护（受控合成适配器，离线）
// 复用既有 fixtures 结构，不修改 lock-credentials.test.cjs 的原 34 项断言。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createMemoryStore } = require('../cloudfunctions/lockCredentials/lib/store');
const { createLockCredentialService } = require('../cloudfunctions/lockCredentials/lib/service');
const { createTTLockAdapter } = require('../cloudfunctions/lockCredentials/lib/providers');
const { createMain } = require('../cloudfunctions/lockCredentials');
const { authorizeAccess, deviceTarget } = require('../cloudfunctions/lockCredentials/lib/access-policy');

const context = { APPID: 'wxapp', OPENID: 'tenant' };
const KEY = Buffer.alloc(32, 7); // 合成测试专用，非部署配置
const CONTRACT = 'ttlock-keyboardpwd-v3-gateway-v1';

function fixture(options = {}) {
  const clock = { value: 10000 };
  const real = options.realistic === true;
  const validFrom = real ? 1600000000000 : 1000;
  const validTo = real ? 4102444800000 : 100000;
  const boundAt = real ? 1600000000000 : 1000;
  const user = { _id: 'u1', _openid: 'tenant', wechatAppId: 'wxapp', role: 'user',
    phone: '13800000000', phoneBoundAt: boundAt, houses: ['h1'] };
  const device = { _id: 'd1', deviceId: 'door1', platform: 'ttlock', type: 'unit', houseId: 'h1', lockId: 123, gatewayId: 'gateway1' };
  const identityId = `wx_${createHash('sha256').update('wxapp\0tenant').digest('hex')}`;
  const lease = { _id: 'lease1', userId: 'u1', roomId: 'r1', houseId: 'h1', communityId: 'c1',
    contractId: 'contract1', contractRevision: 1, qualification: 'signed', status: 'active', validFrom, validTo, revision: 1 };
  const cfg = { _id: 'main', enabled: true, passwordDispatchEnabled: true, revision: 1, passwordContracts: { ttlock: CONTRACT } };
  if (options.max !== undefined) cfg.passwordRateLimitMax = options.max;
  if (options.windowMs !== undefined) cfg.passwordRateLimitWindowMs = options.windowMs;
  const seed = {
    users: [user], devices: [device], tenant_auth_identities: [{ _id: identityId, appId: 'wxapp', openid: 'tenant', userId: 'u1' }],
    rooms: [{ _id: 'r1', houseId: 'h1', communityId: 'c1' }],
    resident_leases: [lease], resident_access_heads: [{ _id: 'u1', userId: 'u1', revision: 1, leaseIds: ['lease1'] }],
    resident_device_bindings: [{ _id: 'd1', schemaVersion: 1, enabled: true, revision: 1,
      deviceDocId: 'd1', deviceId: 'door1', scope: 'unit', roomId: 'r1', houseId: 'h1', communityId: 'c1', target: deviceTarget(device) }],
    tenancy_contracts: [{ _id: 'contract1', leaseId: 'lease1', userId: 'u1', roomId: 'r1', houseId: 'h1', communityId: 'c1',
      revision: 1, status: 'confirmed', qualification: 'signed', signedAt: boundAt, evidenceRef: 'synthetic-confirmation', validFrom, validTo }],
    resident_access_config: [cfg],
  };
  options.mutateSeed?.(seed);
  const store = createMemoryStore(seed);
  const sends = [];
  const adapter = createTTLockAdapter({ now: () => clock.value,
    tokenProvider: async () => ({ clientId: 'synthetic-client', accessToken: 'synthetic-token' }),
    transport: async request => {
      sends.push(request);
      if (options.transport) return options.transport({ request });
      return { status: 200, body: { errcode: 0, keyboardPwdId: 301 } };
    } });
  let sequence = 0;
  const service = createLockCredentialService({ store, key: KEY, providers: { ttlock: adapter },
    authorizeAccess, now: () => clock.value, randomId: () => `synthetic_${++sequence}` });
  return { service, store, sends, clock, device, lease };
}
const addTo = (deviceId, requestId, pin = '654321') => ({ action: 'add', deviceId, requestId, pin });
const runAdd = (f, requestId, pin) => f.service.handle(addTo('door1', requestId, pin), context);
const rejectsCode = (work, code) => assert.rejects(work, error => error.code === code);
const cred1 = () => ({ _id: 'cred1',
  grant: {userId:'u1',deviceDocId:'d1',deviceId:'door1',roomId:'r1',houseId:'h1',communityId:'c1',
    leaseId:'lease1',leaseRevision:1,headRevision:1,bindingRevision:1,contractId:'contract1',contractRevision:1,
    validFrom:1000,validTo:100000}, validFrom:1000,validTo:100000, userId: 'u1', deviceDocId: 'd1', deviceId: 'door1',
  leaseId: 'lease1', leaseRevision: 1, bindingRevision: 1, provider: 'ttlock', providerCredentialId: '301', status: 'ACTIVE', revision: 1 });
const change = (requestId, revision, pin = '111111') => ({ action: 'change', deviceId: 'door1', credentialId: 'cred1', revision, requestId, pin });
const rateId = `rate_${createHash('sha256').update('u1\0d1').digest('hex')}`;

test('频率限制：默认策略放行小预算后拒绝新请求，且不产生额外设备调用', async () => {
  const f = fixture(); // 默认 max=5
  for (let i = 0; i < 5; i++) assert.equal((await runAdd(f, `req${i}`)).status, 'COMMAND_ACCEPTED');
  await rejectsCode(() => runAdd(f, 'req5'), 'PASSWORD_RATE_LIMIT');
  assert.equal(f.sends.length, 5);
  assert.equal((await f.store.find('lock_credential_commands', { kind: 'command' }, 20)).length, 5);
});

test('频率限制：失败（设备拒绝）同样计入预算，不能重试绕过', async () => {
  const f = fixture({ max: 1, transport: async () => ({ status: 200, body: { errcode: -1 } }) });
  const first = await runAdd(f, 'req0');
  assert.equal(first.status, 'DEVICE_REJECTED');
  await rejectsCode(() => runAdd(f, 'req1'), 'PASSWORD_RATE_LIMIT');
  assert.equal(f.sends.length, 1);
});

test('频率限制：未知结果同样计入预算（UNKNOWN_NO_RETRY 不受影响，仍不自动重发）', async () => {
  const f = fixture({ max: 1, transport: async () => ({ status: 200, body: { undecodable: true } }) });
  const first = await runAdd(f, 'req0');
  assert.equal(first.status, 'UNKNOWN_NO_RETRY');
  const replay = await runAdd(f, 'req0');
  assert.equal(replay.status, 'UNKNOWN_NO_RETRY'); assert.equal(replay.commandId, first.commandId);
  await rejectsCode(() => runAdd(f, 'req1'), 'PASSWORD_OPERATION_UNRESOLVED');
  assert.equal(f.sends.length, 1);
});

test('频率限制：幂等重放不重复计次', async () => {
  const f = fixture({ max: 1 });
  const first = await runAdd(f, 'req0');
  const replay = await runAdd(f, 'req0');
  assert.equal(replay.commandId, first.commandId); assert.equal(replay.status, 'COMMAND_ACCEPTED');
  assert.equal(f.sends.length, 1);
  await rejectsCode(() => runAdd(f, 'req1'), 'PASSWORD_RATE_LIMIT');
  assert.equal(f.sends.length, 1);
});

test('频率限制：窗口越过 windowStart+windowMs 后自动恢复', async () => {
  const f = fixture({ max: 1, windowMs: 60000 });
  assert.equal((await runAdd(f, 'req0')).status, 'COMMAND_ACCEPTED');
  await rejectsCode(() => runAdd(f, 'req1'), 'PASSWORD_RATE_LIMIT');
  f.clock.value = 10000 + 60000; // 恰好一个窗口后
  assert.equal((await runAdd(f, 'req2')).status, 'COMMAND_ACCEPTED');
  assert.equal(f.sends.length, 2);
});

test('频率限制：时钟回退不重置窗口，无法绕过限制', async () => {
  const f = fixture({ max: 1, windowMs: 60000 });
  assert.equal((await runAdd(f, 'req0')).status, 'COMMAND_ACCEPTED');
  f.clock.value = 5000; // 回退到窗口起点之前
  await rejectsCode(() => runAdd(f, 'req1'), 'PASSWORD_RATE_LIMIT');
  assert.equal(f.sends.length, 1);
});

test('频率限制：预算按「住户 × 绑定门锁」隔离，非全局', async () => {
  const second = { _id: 'd2', deviceId: 'door2', platform: 'ttlock', type: 'unit', houseId: 'h1', lockId: 456, gatewayId: 'gateway2' };
  const f = fixture({ max: 1, mutateSeed: seed => {
    seed.devices.push(second);
    seed.resident_device_bindings.push({ _id: 'd2', schemaVersion: 1, enabled: true, revision: 1,
      deviceDocId: 'd2', deviceId: 'door2', scope: 'unit', roomId: 'r1', houseId: 'h1', communityId: 'c1', target: deviceTarget(second) });
  } });
  assert.equal((await f.service.handle(addTo('door1', 'd1r0'), context)).status, 'COMMAND_ACCEPTED');
  await rejectsCode(() => f.service.handle(addTo('door1', 'd1r1'), context), 'PASSWORD_RATE_LIMIT');
  assert.equal((await f.service.handle(addTo('door2', 'd2r0', '123456'), context)).status, 'COMMAND_ACCEPTED');
  assert.equal(f.sends.length, 2);
});

test('频率限制：无本人权限的调用先被拒绝，不消耗预算', async () => {
  const f = fixture({ max: 1, mutateSeed: seed => { seed.resident_device_bindings = []; } });
  await rejectsCode(() => runAdd(f, 'req0'), 'ACCESS_DENIED');
  assert.equal(f.sends.length, 0);
  assert.equal((await f.store.find('lock_credential_rate', {}, 20)).length, 0);
});

test('频率限制：撤权路径（revokeCredential）不受频控影响', async () => {
  const f = fixture({ max: 1 });
  const created = await runAdd(f, 'req0'); // 消耗唯一预算
  assert.equal(created.status, 'COMMAND_ACCEPTED');
  const admin = { APPID: 'wxapp', OPENID: 'operator' };
  await f.store.put('users', 'admin1', { _id: 'admin1', _openid: 'operator', wechatAppId: 'wxapp', role: 'admin' });
  const mapping = `wx_${createHash('sha256').update('wxapp\0operator').digest('hex')}`;
  await f.store.put('tenant_auth_identities', mapping, { appId: 'wxapp', openid: 'operator', userId: 'admin1' });
  await f.store.put('resident_access_config', 'main', { enabled: true, passwordDispatchEnabled: false,
    passwordCleanupDispatchEnabled: true, revision: 2, passwordContracts: { ttlock: CONTRACT } });
  await f.store.put('resident_leases', 'lease1', { ...f.lease, status: 'revoked', revision: 2 });
  await f.store.put('resident_access_outbox', 'outbox1', { schemaVersion: 1, kind: 'resident-access-revocation',
    status: 'PENDING_EXTERNAL', leaseId: 'lease1', userId: 'u1', roomId: 'r1', houseId: 'h1', communityId: 'c1',
    leaseRevision: 2, revokedGrantRevision: 1, actions: ['lock-password-revoke'], createdAt: 10000 });
  const cleanup = { action: 'revokeCredential', outboxId: 'outbox1', credentialId: created.credentialId, revision: 1, requestId: 'cleanup1' };
  const result = await f.service.handle(cleanup, admin);
  assert.equal(result.status, 'COMMAND_ACCEPTED');
  assert.equal(f.sends.length, 2); // 1 次住户新增 + 1 次管理员撤权
});

test('改密 change：使用已有授权凭据成功，重放不重复计次，换 requestId 超限', async () => {
  const f = fixture({ max: 1, mutateSeed: seed => { seed.lock_credentials = [cred1()]; } });
  const first = await f.service.handle(change('c1', 1), context);
  assert.equal(first.status, 'COMMAND_ACCEPTED'); assert.equal(first.revision, 2); // 凭据 revision 1 -> 2
  const replay = await f.service.handle(change('c1', 1), context);
  assert.equal(replay.commandId, first.commandId); assert.equal(replay.status, 'COMMAND_ACCEPTED');
  assert.equal(f.sends.length, 1); // 重放不额外发送
  await rejectsCode(() => f.service.handle(change('c2', 2), context), 'PASSWORD_RATE_LIMIT');
  assert.equal(f.sends.length, 1);
});

test('改密 change：同 requestId 并发只发一次设备写入', async () => {
  const f = fixture({ mutateSeed: seed => { seed.lock_credentials = [cred1()]; } });
  const answers = await Promise.all([change('cc', 1), change('cc', 1), change('cc', 1)].map(e => f.service.handle(e, context)));
  assert.equal(f.sends.length, 1);
  assert.equal(new Set(answers.map(a => a.commandId)).size, 1);
  const replay = await f.service.handle(change('cc', 1), context);
  assert.equal(replay.status, 'COMMAND_ACCEPTED');
  assert.equal(f.sends.length, 1);
});

test('改密 change：不同 requestId 并发仅一个落库，只有一次设备写入', async () => {
  const f = fixture({ mutateSeed: seed => { seed.lock_credentials = [cred1()]; } });
  const answers = await Promise.allSettled([
    f.service.handle(change('c1', 1, '111111'), context),
    f.service.handle(change('c2', 1, '222222'), context),
  ]);
  assert.equal(answers.filter(a => a.status === 'fulfilled').length, 1);
  assert.equal(f.sends.length, 1);
});

test('频率限制：既有计数行异常（缺失/负数/非整数/身份不匹配）在重置或写入前拒绝', async () => {
  const malformed = [
    { _id: rateId, userId: 'u1', deviceDocId: 'd1', deviceId: 'door1', windowStart: 10000 }, // 缺 count
    { _id: rateId, userId: 'u1', deviceDocId: 'd1', deviceId: 'door1', windowStart: 10000, count: -1 }, // 负数
    { _id: rateId, userId: 'u1', deviceDocId: 'd1', deviceId: 'door1', windowStart: 10000, count: 1.5 }, // 非整数
    { _id: rateId, userId: 'other', deviceDocId: 'd1', deviceId: 'door1', windowStart: 10000, count: 0 }, // 身份不匹配
  ];
  for (const row of malformed) {
    const f = fixture({ mutateSeed: seed => { seed.lock_credential_rate = [row]; } });
    await rejectsCode(() => runAdd(f, 'req0'), 'RATE_STATE_INVALID');
    assert.equal(f.sends.length, 0);
    assert.equal((await f.store.find('lock_credential_commands', {}, 20)).length, 0);
    assert.deepEqual(await f.store.get('lock_credential_rate', rateId), row); // 未被重置/覆盖
  }
});

test('无效限流配置使改密失败关闭（PASSWORD_CONFIGURATION_INVALID）', async () => {
  const f = fixture({ mutateSeed: seed => { seed.resident_access_config[0].passwordRateLimitMax = 0; } });
  await rejectsCode(() => runAdd(f, 'req0'), 'PASSWORD_CONFIGURATION_INVALID');
  assert.equal(f.sends.length, 0);
  assert.equal((await f.store.find('lock_credential_commands', {}, 20)).length, 0);
});

test('无效限流配置不阻断独立撤权（gate cleanup 跳过限流校验）', async () => {
  const f = fixture({ max: 1 });
  const created = await runAdd(f, 'req0');
  assert.equal(created.status, 'COMMAND_ACCEPTED');
  const admin = { APPID: 'wxapp', OPENID: 'operator' };
  await f.store.put('users', 'admin1', { _id: 'admin1', _openid: 'operator', wechatAppId: 'wxapp', role: 'admin' });
  const mapping = `wx_${createHash('sha256').update('wxapp\0operator').digest('hex')}`;
  await f.store.put('tenant_auth_identities', mapping, { appId: 'wxapp', openid: 'operator', userId: 'admin1' });
  // 撤权开关开 + 无效限流配置（max=0、windowMs 过小）；改密路径会因此失败，撤权应不受影响
  await f.store.put('resident_access_config', 'main', { enabled: true, passwordDispatchEnabled: false,
    passwordCleanupDispatchEnabled: true, revision: 2, passwordContracts: { ttlock: CONTRACT },
    passwordRateLimitMax: 0, passwordRateLimitWindowMs: 1000 });
  await f.store.put('resident_leases', 'lease1', { ...f.lease, status: 'revoked', revision: 2 });
  await f.store.put('resident_access_outbox', 'outbox1', { schemaVersion: 1, kind: 'resident-access-revocation',
    status: 'PENDING_EXTERNAL', leaseId: 'lease1', userId: 'u1', roomId: 'r1', houseId: 'h1', communityId: 'c1',
    leaseRevision: 2, revokedGrantRevision: 1, actions: ['lock-password-revoke'], createdAt: 10000 });
  const cleanup = { action: 'revokeCredential', outboxId: 'outbox1', credentialId: created.credentialId, revision: 1, requestId: 'cleanup1' };
  const result = await f.service.handle(cleanup, admin);
  assert.equal(result.status, 'COMMAND_ACCEPTED');
  assert.equal(f.sends.length, 2); // 1 次住户新增 + 1 次管理员撤权
});

test('第二账号保护：通用/第一账号环境不启用写 provider（生产改密不可用）', async () => {
  const f = fixture({ realistic: true });
  let fetchCalls = 0;
  const main = createMain({ cloud: { getWXContext: () => context }, store: f.store, key: KEY,
    env: { TTLOCK_CLIENT_ID: 'primary-client', TTLOCK_ACCESS_TOKEN: 'primary-token' },
    fetchImpl: async () => { fetchCalls += 1; return { status: 200, json: async () => ({ errcode: 0, keyboardPwdId: 301 }) }; } });
  const result = await main(addTo('door1', 'req0'));
  assert.equal(result.code, 'PROVIDER_CONFIGURATION_REQUIRED');
  assert.equal(fetchCalls, 0);
});

test('第二账号保护：显式第二账号 keyboardPwd 写凭据才启用 provider（只读名不生效）', async () => {
  const f = fixture({ realistic: true });
  let fetchCalls = 0;
  // 只读命名空间（sys_config ttlock_secondary_* 的环境等价）绝不启用写
  const readonlyEnv = { TTLOCK_SECONDARY_CLIENT_ID: 'secondary-read-client', TTLOCK_SECONDARY_ACCESS_TOKEN: 'secondary-read-token' };
  const mainReadonly = createMain({ cloud: { getWXContext: () => context }, store: f.store, key: KEY,
    env: readonlyEnv,
    fetchImpl: async () => { fetchCalls += 1; return { status: 200, json: async () => ({ errcode: 0, keyboardPwdId: 301 }) }; } });
  const blocked = await mainReadonly(addTo('door1', 'req0'));
  assert.equal(blocked.code, 'PROVIDER_CONFIGURATION_REQUIRED');
  assert.equal(fetchCalls, 0);
  // 显式写命名空间才启用
  const mainWrite = createMain({ cloud: { getWXContext: () => context }, store: f.store, key: KEY,
    env: { TTLOCK_SECONDARY_KEYBOARDPWD_CLIENT_ID: 'secondary-write-client', TTLOCK_SECONDARY_KEYBOARDPWD_ACCESS_TOKEN: 'secondary-write-token' },
    fetchImpl: async () => { fetchCalls += 1; return { status: 200, json: async () => ({ errcode: 0, keyboardPwdId: 301 }) }; } });
  const result = await mainWrite(addTo('door1', 'req1'));
  assert.equal(result.code, 0);
  assert.equal(result.data.status, 'COMMAND_ACCEPTED');
  assert.equal(fetchCalls, 1);
});

test('change refuses stale grants, unrelated occupants, other rooms and expired leases before dispatch', async () => {
  for (const alter of [
    (r)=>{delete r.grant;}, (r)=>{r.userId='other';}, (r)=>{r.grant.roomId='other';},
    (r)=>{r.grant.contractRevision++;}, (r)=>{r.deviceDocId='other';},
    (_,s)=>{s.resident_device_bindings[0].enabled=false;},
    (_,s)=>{s.resident_leases[0].status='revoked';}
  ]) {
    const f=fixture({mutateSeed:s=>{const r=cred1();alter(r,s);s.lock_credentials=[r];}});
    await assert.rejects(f.service.handle(change('change',1),context));
    assert.equal(f.sends.length,0);
  }
  const f=fixture({mutateSeed:s=>{s.lock_credentials=[cred1()];}});
  f.clock.value=f.lease.validTo;
  await assert.rejects(f.service.handle(change('expired',1),context));
  assert.equal(f.sends.length,0);
});
