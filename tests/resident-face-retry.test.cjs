'use strict';
// D-807 重试/幂等/撤权保护回归：同一租期代内，上传窗口过期后住户可重新发起登记，
// 且每次获准重开都必须轮换上传路径，旧窗口迟到 fileId 一律拒绝；带撤权/执行/认领/消费
// 证据、无可信过期证据或时间倒退的任务不得重开（幂等与不确定结果禁止重发）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createService } = require('../cloudfunctions/residentFaceAccess/lib/service');
const { createMemoryStore } = require('../cloudfunctions/residentFaceAccess/lib/store');
const { deviceTarget } = require('../cloudfunctions/residentFaceAccess/lib/access-policy');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the independent network guard');
const baseline = guard.assertLoadTimeClean();
test.after(() => guard.assertNoViolations(baseline, 'resident face retry tests are pure synthetic'));
const hash = value => createHash('sha256').update(value).digest('hex');
const token = 'SYNTHETIC-FACE-WORKER-TOKEN-NOT-REAL-0002';
const wx = { OPENID: 'o_1', APPID: 'app_1' };

function fixture() {
  const state = { now: 1760000000000 };
  const user = { _id: 'u_1', _openid: 'o_1', wechatAppId: 'app_1', enabled: true, phoneBoundAt: state.now - 10000,
    phone: '10000000001', name: '合成测试', houses: ['h_1'] };
  const device = { _id: 'd_1', deviceId: 'gate_1', platform: 'hikvision', type: 'main', houseId: 'public',
    relayKey: 'r_1', bindingRevision: 1, doorNo: 1, expectedModel: 'DS-K1T671BM', planTemplateNo: '1',
    accessPlanFingerprint: 'a'.repeat(64), timeZoneOffsetMinutes: 480 };
  const lease = { _id: 'l_1', userId: user._id, roomId: 'room_1', houseId: 'h_1', communityId: 'community_1',
    contractId: 'contract_1', contractRevision: 1, status: 'active', qualification: 'signed',
    validFrom: state.now - 1000, validTo: state.now + 86400000, revision: 1 };
  const seed = { users: [user], devices: [device], rooms: [{ _id: 'room_1', houseId: 'h_1', communityId: 'community_1' }],
    resident_leases: [lease], resident_access_heads: [{ _id: 'u_1', userId: 'u_1', revision: 1, leaseIds: ['l_1'] }],
    resident_device_bindings: [{ _id: 'd_1', deviceDocId: 'd_1', deviceId: 'gate_1', schemaVersion: 1,
      enabled: true, revision: 1, scope: 'main', roomId: null, houseId: 'public', communityId: 'community_1', target: deviceTarget(device) }],
    tenancy_contracts: [{ _id: 'contract_1', leaseId: 'l_1', userId: 'u_1', roomId: 'room_1', houseId: 'h_1', communityId: 'community_1',
      revision: 1, status: 'confirmed', qualification: 'signed', validFrom: lease.validFrom, validTo: lease.validTo,
      signedAt: state.now - 2000, evidenceRef: 'synthetic-record' }],
    resident_face_config: [{ _id: 'main', enabled: true, dispatchEnabled: true, revision: 1, storageNamespace: 'synthetic-env.synthetic-bucket', taskTtlMs: 600000, claimTtlMs: 30000 }],
    resident_face_workers: [{ _id: 'worker_1', enabled: true, revision: 1, tokenHash: hash(token), deviceIds: ['gate_1'] }] };
  const store = createMemoryStore(seed);
  let seq = 0;
  const service = createService({ store, now: () => state.now, randomId: () => `claim_${++seq}` });
  const handle = event => service.handle(event, wx);
  const worker = fields => service.handle({ workerId: 'worker_1', token, ...fields });
  const prepare = () => handle({ action: 'prepare', deviceId: 'gate_1' });
  const create = result => handle({ action: 'create', taskId: result.taskId,
    fileId: `cloud://${result.storageNamespace}/${result.cloudPath}`, consent: true });
  const executing = async () => {
    const p = await prepare();
    await create(p);
    const claimed = await worker({ action: 'claim' });
    const begun = await worker({ action: 'begin', taskId: p.taskId, claimId: claimed.job.claimId, revision: claimed.job.revision });
    const consumed = await worker({ action: 'consumeExecution', taskId: p.taskId, claimId: begun.job.claimId, revision: begun.job.revision });
    return { p, claimed, begun, consumed };
  };
  return { state, lease, store, service, handle, worker, prepare, create, executing };
}

// 一次性注入任务集合持久化失败的 store 包装，用于验证 create 持久化失败后的事务回滚与重试恢复。
function withFlakyPut(store, predicate) {
  let armed = true;
  return {
    get: (...args) => store.get(...args),
    find: (...args) => store.find(...args),
    async transaction(work) {
      return store.transaction(async tx => {
        const put = async (collection, id, value) => {
          if (armed && predicate(collection, id, value)) {
            armed = false;
            const error = new Error('SYNTHETIC_PERSIST_FAILURE');
            error.code = 'SYNTHETIC_PERSIST_FAILURE';
            throw error;
          }
          return tx.put(collection, id, value);
        };
        return work({ get: tx.get, put });
      });
    },
  };
}

test('租期仍有效但上传窗口已过时，重新 prepare 会重开一个可上传窗口并轮换路径（修复回归）', async () => {
  const f = fixture();
  const first = await f.prepare();
  assert.equal(first.status, 'AWAITING_UPLOAD');
  // 上传窗口（taskTtlMs=600000）过去，但租期（validTo = now+86400000）仍有效。
  f.state.now += 600000;
  const reopened = await f.prepare();
  assert.equal(reopened.status, 'AWAITING_UPLOAD');
  assert.equal(reopened.taskId, first.taskId, '同一租期代内重开，任务标识保持确定性');
  assert.notEqual(reopened.cloudPath, first.cloudPath, '每次获准重开必须轮换上传路径');
  assert.match(reopened.cloudPath, /^resident-face\/[a-f0-9]{64}\/f_[a-f0-9]{64}\/portrait\.jpg$/);
  assert.ok(reopened.expiresAt > f.state.now, '重开窗口必须给出新的未来过期时间');
  // 重开后可以真正上传并创建登记任务。
  const queued = await f.create(reopened);
  assert.equal(queued.status, 'QUEUED');
  assert.equal((await f.store.find('resident_face_tasks', {})).length, 1);
});

test('重开窗口轮换上传路径，旧窗口迟到的 fileId/提交被拒绝', async () => {
  const f = fixture();
  const first = await f.prepare();
  const oldFileId = `cloud://${first.storageNamespace}/${first.cloudPath}`;
  f.state.now += 600000;
  const reopened = await f.prepare();
  assert.equal(reopened.status, 'AWAITING_UPLOAD');
  assert.notEqual(reopened.cloudPath, first.cloudPath);
  // 旧窗口迟到的提交（携带旧 fileId）必须被拒绝，不被当作新上传。
  await assert.rejects(f.handle({ action: 'create', taskId: reopened.taskId, fileId: oldFileId, consent: true }), /FILE_OWNERSHIP_INVALID/);
  // 新窗口用新路径提交成功。
  const queued = await f.create(reopened);
  assert.equal(queued.status, 'QUEUED');
});

test('过期 QUEUED 任务重开后同样轮换路径并拒绝旧 fileId', async () => {
  const f = fixture();
  const p = await f.prepare();
  const queued = await f.create(p);
  assert.equal(queued.status, 'QUEUED');
  const oldFileId = `cloud://${p.storageNamespace}/${p.cloudPath}`;
  f.state.now += 600000; // QUEUED 上传任务过期
  const reopened = await f.prepare();
  assert.equal(reopened.status, 'AWAITING_UPLOAD');
  assert.notEqual(reopened.cloudPath, p.cloudPath, '过期 QUEUED 重开也必须轮换路径');
  await assert.rejects(f.handle({ action: 'create', taskId: reopened.taskId, fileId: oldFileId, consent: true }), /FILE_OWNERSHIP_INVALID/);
  const requeued = await f.create(reopened);
  assert.equal(requeued.status, 'QUEUED');
});

test('租期已经结束时不重开窗口，prepare 拒绝（LEASE_REQUIRED）', async () => {
  const f = fixture();
  await f.prepare();
  f.state.now = f.lease.validTo; // 租期结束
  await assert.rejects(f.prepare(), /LEASE_REQUIRED/);
});

test('已入队/已派发/未决/失败任务不会被 prepare 自动重开（幂等与禁止重发）', async () => {
  // QUEUED：不重开，返回原状态视图。
  {
    const f = fixture();
    const p = await f.prepare();
    await f.create(p);
    const again = await f.prepare();
    assert.equal(again.status, 'QUEUED');
    assert.equal(again.cloudPath, undefined, '非上传态不再下发上传路径');
  }
  // UNKNOWN_NO_RETRY：不重开、不重发。
  {
    const f = fixture();
    const { consumed } = await f.executing();
    await f.worker({ action: 'report', taskId: consumed.job.taskId, claimId: consumed.job.claimId, revision: consumed.job.revision,
      executionPermitId: consumed.job.executionPermitId, outcome: 'UNKNOWN_NO_RETRY' });
    const again = await f.prepare();
    assert.equal(again.status, 'UNKNOWN_NO_RETRY');
    assert.equal(again.cloudPath, undefined);
  }
  // FAILED：不重开。
  {
    const f = fixture();
    const { consumed } = await f.executing();
    await f.worker({ action: 'report', taskId: consumed.job.taskId, claimId: consumed.job.claimId, revision: consumed.job.revision,
      executionPermitId: consumed.job.executionPermitId, outcome: 'FAILED' });
    const again = await f.prepare();
    assert.equal(again.status, 'FAILED');
    assert.equal(again.cloudPath, undefined);
  }
});

test('带撤权/执行/认领/消费标记或无可信过期证据的 EXPIRED 任务不重开', async () => {
  const patches = [
    { revocationRequested: true },
    { executionConsumedAt: 1760000000000 },
    { claimId: 'claim_stale' },
    { executionPermitId: 'permit_stale' },
    { receipt: 'UNKNOWN_NO_RETRY' },
    { workerId: 'worker_1' },
    { expiryRecorded: false }, // 无可信过期证据
  ];
  for (const patch of patches) {
    const f = fixture();
    const p = await f.prepare();
    const task = await f.store.get('resident_face_tasks', p.taskId);
    await f.store.put('resident_face_tasks', p.taskId, { ...task, status: 'EXPIRED', expiryRecorded: true, ...patch });
    const again = await f.prepare();
    assert.equal(again.status, 'EXPIRED', `标记 ${JSON.stringify(patch)} 的任务不应被重开`);
    assert.equal(again.cloudPath, undefined, `标记 ${JSON.stringify(patch)} 的任务不应下发上传路径`);
  }
});

test('时间倒退（now < createdAt）时不重开', async () => {
  const f = fixture();
  const p = await f.prepare();
  const createdAt = (await f.store.get('resident_face_tasks', p.taskId)).createdAt;
  f.state.now = createdAt - 1; // 倒退到创建之前（仍在租期 validFrom 之后）
  const again = await f.prepare();
  assert.equal(again.status, 'EXPIRED');
  assert.equal(again.cloudPath, undefined);
});

test('同一新窗口并发 prepare 幂等（同一任务、同一上传路径）', async () => {
  const f = fixture();
  await f.prepare();
  f.state.now += 600000;
  const [a, b] = await Promise.all([f.prepare(), f.prepare()]);
  assert.equal(a.status, 'AWAITING_UPLOAD');
  assert.deepEqual(a, b);
});

test('任务创建持久化失败回滚后，重试 create 幂等恢复为 QUEUED', async () => {
  const f = fixture();
  const wrapped = withFlakyPut(f.store, (collection, id, value) => collection === 'resident_face_tasks' && value.status === 'QUEUED');
  const service = createService({ store: wrapped, now: () => f.state.now, randomId: () => 'claim_retry' });
  const handle = event => service.handle(event, wx);
  const p = await handle({ action: 'prepare', deviceId: 'gate_1' });
  const fileId = `cloud://${p.storageNamespace}/${p.cloudPath}`;
  // 首次 create 的持久化写入失败 → 事务回滚，任务仍 AWAITING_UPLOAD。
  await assert.rejects(handle({ action: 'create', taskId: p.taskId, fileId, consent: true }), /SYNTHETIC_PERSIST_FAILURE/);
  assert.equal((await f.store.get('resident_face_tasks', p.taskId)).status, 'AWAITING_UPLOAD');
  // 重试成功（幂等恢复）。
  const queued = await handle({ action: 'create', taskId: p.taskId, fileId, consent: true });
  assert.equal(queued.status, 'QUEUED');
  assert.equal((await f.store.get('resident_face_tasks', p.taskId)).status, 'QUEUED');
});

test('client rechecks an expired window and queues exactly one synthetic upload through the cloud entry', async () => {
  const f = fixture();
  const initial = await f.prepare();
  f.state.now = initial.expiresAt + 1;
  const main = require('../cloudfunctions/residentFaceAccess').createMain({
    cloud: { getWXContext: () => wx }, store: f.store, now: () => f.state.now
  });
  const uploads = [];
  const client = { cloud: {
    async callFunction({ name, data }) {
      if (name === 'phoneLogin') return { result: { code: 0, userInfo: { _id: 'u_1', role: 'user', houses: [] } } };
      assert.equal(name, 'residentFaceAccess');
      return { result: await main(data) };
    },
    async uploadFile({ cloudPath }) {
      uploads.push(cloudPath);
      return { fileID: 'cloud://' + initial.storageNamespace + '/' + cloudPath };
    }
  } };
  const source = require('node:fs').readFileSync(require.resolve('../miniprogram/services/api.js'), 'utf8');
  const mod = { exports: {} };
  const config = { mode: 'live', cloudEnv: 'synthetic-env', allowDeviceOperations: true, allowResidentFaceOperations: true };
  require('node:vm').compileFunction(source, ['module', 'require', 'wx', 'Date'])(mod, id => {
    if (id === '../config/runtime') return config;
    assert.equal(id, './demo');
    return { conversations: [], houses: [], locks: [] };
  }, client, class extends Date { static now() { return f.state.now; } });
  const api = mod.exports;
  await api.loginWithPhone('synthetic-code');
  const renewed = await api.prepareResidentFace({ deviceId: 'gate_1' });
  assert.equal(renewed.taskId, initial.taskId);
  assert.notEqual(renewed.cloudPath, initial.cloudPath);
  const taskId = renewed.taskId;
  const fileId = await api.uploadResidentFace({ taskId, filePath: '/synthetic/image.jpg' });
  assert.deepEqual(uploads, [renewed.cloudPath]);
  const queued = await api.createResidentFaceTask({ taskId, fileId, consent: true });
  assert.equal(queued.status, 'QUEUED');
  assert.equal((await api.prepareResidentFace({ deviceId: 'gate_1' })).status, 'QUEUED');
  assert.equal((await f.store.find('resident_face_tasks', {})).length, 1);
});
