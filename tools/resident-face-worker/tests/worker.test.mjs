import test from 'node:test';
import assert from 'node:assert/strict';
import { runFaceWorkerOnce } from '../worker.mjs';

const TOKEN = 'SYNTHETIC-FACE-RELAY-TOKEN-0000000000000000';
const WORKER = 'face-worker-01';
const DEVICE = { deviceId: 'gate_1', relayKey: 'relay_1', bindingRevision: 1, doorNo: 1, expectedModel: 'DS-K1T671BM',
  planTemplateNo: '1', accessPlanFingerprint: 'a'.repeat(64), timeZoneOffsetMinutes: 480, devIndex: 'D31B2485-32A0-424D-8ED0-47F1602E6904' };
const JOB = { taskId: 'task_1', claimId: 'claim_1', revision: 1, status: 'EXECUTING', grant: { validFrom: 1, validTo: Date.now() + 600000 },
  device: DEVICE, employeeNo: 'R1', name: '合成', room: 'house_1', fileId: 'cloud://ns/resident-face/abc/portrait.jpg',
  expiresAt: Date.now() + 600000, claimExpiresAt: Date.now() + 30000, validityMode: 'fixed', dailyHours: '24x7' };

function fixture({ claim = { code: 0, data: { job: null } }, begun, executed } = {}) {
  const calls = [];
  const cloud = {
    async callFunction(name, data) {
      calls.push(data);
      if (data.action === 'claim') return { result: claim };
      if (data.action === 'begin') return { result: begun };
      if (data.action === 'consumeExecution') return { result: { code: 0, data: { job: { ...JOB, executionPermitId: 'permit_1' } } } };
      if (data.action === 'verifyExecution') return { result: { code: 0, data: { job: { ...JOB, executionPermitId: 'permit_1' } } } };
      if (data.action === 'report') return { result: { code: 0, data: {} } };
      return { result: { code: 0, data: {} } };
    },
    async downloadFile() { return { fileContent: Buffer.from('synthetic-jpeg') }; },
  };
  const bridgeFactory = ({ consumeExecution, verifyExecution }) => ({
    async executeOnce(job, photo) { await consumeExecution(job); await verifyExecution({ ...job, executionPermitId: 'permit_1' }); return executed; },
  });
  return { calls, cloud, bridgeFactory };
}

test('idle claim returns IDLE without touching device', async () => {
  const { cloud, bridgeFactory } = fixture();
  const result = await runFaceWorkerOnce({ cloud, workerId: WORKER, token: TOKEN, local: {}, bridgeFactory });
  assert.equal(result.outcome, 'IDLE');
  assert.equal(result.code, 'NO_ISSUED_JOB');
});

test('successful enrollment reports DEVICE_ENROLLMENT_CONFIRMED with library', async () => {
  const { calls, cloud, bridgeFactory } = fixture({
    claim: { code: 0, data: { job: JOB } },
    begun: { code: 0, data: { job: { ...JOB, revision: 2 } } },
    executed: { exitCode: 0, output: { outcome: 'device-enrollment-confirmed-pending-site', enrollment: { FDID: 'FD_01', faceLibType: 'blackFD' } } },
  });
  const result = await runFaceWorkerOnce({ cloud, workerId: WORKER, token: TOKEN, local: { origin: 'https://127.0.0.1:18443', username: 'admin', password: 'x'.repeat(8), certificatePath: '/tmp/c.pem', developmentTls: true }, bridgeFactory });
  assert.equal(result.outcome, 'DEVICE_ENROLLMENT_CONFIRMED');
  assert.equal(result.FDID, 'FD_01');
  assert.equal(result.faceLibType, 'blackFD');
  assert.equal(result.code, 'REPORTED');
  const report = calls.find(c => c.action === 'report');
  assert.equal(report.outcome, 'DEVICE_ENROLLMENT_CONFIRMED');
  assert.equal(report.FDID, 'FD_01');
  assert.equal(report.faceLibType, 'blackFD');
});

test('device failure maps to FAILED and reports', async () => {
  const { calls, cloud, bridgeFactory } = fixture({
    claim: { code: 0, data: { job: JOB } },
    begun: { code: 0, data: { job: { ...JOB, revision: 2 } } },
    executed: { exitCode: 4, output: { outcome: 'failed' } },
  });
  const result = await runFaceWorkerOnce({ cloud, workerId: WORKER, token: TOKEN, local: {}, bridgeFactory });
  assert.equal(result.outcome, 'FAILED');
  assert.equal(calls.find(c => c.action === 'report').outcome, 'FAILED');
});

test('uncertain execution maps to UNKNOWN_NO_RETRY and never retries inside the tick', async () => {
  const { calls, cloud, bridgeFactory } = fixture({
    claim: { code: 0, data: { job: JOB } },
    begun: { code: 0, data: { job: { ...JOB, revision: 2 } } },
    executed: { exitCode: 5, output: { outcome: 'stopped' } },
  });
  const result = await runFaceWorkerOnce({ cloud, workerId: WORKER, token: TOKEN, local: {}, bridgeFactory });
  assert.equal(result.outcome, 'UNKNOWN_NO_RETRY');
  assert.equal(calls.find(c => c.action === 'report').outcome, 'UNKNOWN_NO_RETRY');
});
