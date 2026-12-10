import { createHash } from 'node:crypto';
import { createResidentFaceBridge } from '../resident-face-access/bridge.mjs';

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const fail = (code) => { const error = new Error(code); error.code = code; throw error; };
const own = (value, key) => {
  try { if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined; const d = Object.getOwnPropertyDescriptor(value, key); return d && Object.hasOwn(d, 'value') ? d.value : undefined; } catch { return undefined; }
};
const integer = value => Number.isSafeInteger(value) && value > 0;

function validJob(job) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) return false;
  return typeof own(job, 'taskId') === 'string' && ID.test(own(job, 'taskId'))
    && typeof own(job, 'claimId') === 'string' && ID.test(own(job, 'claimId'))
    && Number.isSafeInteger(own(job, 'revision')) && own(job, 'revision') >= 1
    && typeof own(job, 'fileId') === 'string' && own(job, 'fileId')
    && own(job, 'device') && typeof own(job, 'device') === 'object'
    && typeof own(own(job, 'device'), 'deviceId') === 'string';
}

// Consume/verify callbacks close over the authorized cloud client + worker identity.
function cloudCallbacks(cloud, workerId, token) {
  const call = async (action, job, extra = {}) => {
    const raw = await cloud.callFunction('residentFaceAccess',
      { action, workerId, token, taskId: job.taskId, claimId: job.claimId, revision: job.revision, ...extra });
    const body = own(raw, 'result') ?? raw;
    // The bridge consumes/verifies against the service handle() shape, i.e. { job }.
    return own(body, 'data');
  };
  const permit = { id: null };
  return {
    consumeExecution: async job => {
      const data = await call('consumeExecution', job);
      const returnedJob = own(data, 'job');
      if (returnedJob && typeof own(returnedJob, 'executionPermitId') === 'string') permit.id = own(returnedJob, 'executionPermitId');
      return data;
    },
    verifyExecution: job => call('verifyExecution', job, { executionPermitId: job.executionPermitId }),
    permit,
  };
}

function classify(result) {
  // runInMemoryEnrollment returns { exitCode, output:{ outcome, error, enrollment } }.
  if (!result || !Number.isInteger(own(result, 'exitCode'))) return { outcome: 'UNKNOWN_NO_RETRY' };
  const exit = own(result, 'exitCode');
  const output = own(result, 'output') || {};
  const error = own(output, 'error') || {};
  const diagnostic = {};
  if (typeof error.code === 'string') diagnostic.errorCode = error.code;
  if (typeof error.message === 'string') diagnostic.errorMessage = error.message.slice(0, 160);
  if (exit === 0) {
    const enrollment = own(output, 'enrollment') || {};
    const payload = { outcome: 'DEVICE_ENROLLMENT_CONFIRMED' };
    if (typeof enrollment.FDID === 'string') payload.FDID = enrollment.FDID;
    if (typeof enrollment.faceLibType === 'string') payload.faceLibType = enrollment.faceLibType;
    return payload;
  }
  if (exit === 2 || exit === 4) return { outcome: 'FAILED', ...diagnostic };
  return { outcome: 'UNKNOWN_NO_RETRY', ...diagnostic };
}

async function downloadPhoto(cloud, fileId) {
  const response = await cloud.downloadFile({ fileID: fileId });
  const bytes = response && response.fileContent;
  if (!Buffer.isBuffer(bytes) || bytes.length < 1) fail('PHOTO_DOWNLOAD_FAILED');
  return bytes;
}

/**
 * One invocation: claim at most one queued job, download its photo, run the
 * bridge (which consumes the execution permit exactly once and re-verifies
 * before every device request), then report. No polling, requeue or device
 * retry lives here — the outer loop drives the poll cadence.
 */
export async function runFaceWorkerOnce({ cloud, workerId, token, local, now = Date.now, bridgeFactory = createResidentFaceBridge } = {}) {
  if (!cloud || typeof cloud.callFunction !== 'function' || typeof cloud.downloadFile !== 'function'
    || !ID.test(workerId) || typeof token !== 'string' || token.length < 32 || token.length > 256
    || /[\x00-\x20\x7f]/.test(token) || !local || typeof local !== 'object') return { exitCode: 2, outcome: 'BLOCKED', code: 'INVALID_WORKER_CONFIGURATION' };
  try {
    let claim;
    try { claim = await cloud.callFunction('residentFaceAccess', { action: 'claim', workerId, token }); }
    catch { return { exitCode: 2, outcome: 'BLOCKED', code: 'CLAIM_UNAVAILABLE' }; }
    const claimed = own(claim, 'result') ?? claim;
    if (own(claimed, 'code') !== 0 || !own(claimed, 'data')) return { exitCode: 2, outcome: 'BLOCKED', code: 'CLAIM_UNAVAILABLE' };
    const data = own(claimed, 'data');
    if (!own(data, 'job')) return { exitCode: 0, outcome: 'IDLE', code: 'NO_ISSUED_JOB', physicalStateVerified: false, retryAllowed: false };
    const job = own(data, 'job');
    if (!validJob(job)) return { exitCode: 2, outcome: 'BLOCKED', code: 'INVALID_CLAIM_ENVELOPE' };

    let begin;
    try { begin = await cloud.callFunction('residentFaceAccess', { action: 'begin', workerId, token, taskId: job.taskId, claimId: job.claimId, revision: job.revision }); }
    catch { return { exitCode: 2, outcome: 'BLOCKED', code: 'BEGIN_UNAVAILABLE' }; }
    const begunRaw = own(begin, 'result') ?? begin;
    if (own(begunRaw, 'code') !== 0 || !own(begunRaw, 'data') || !own(own(begunRaw, 'data'), 'job')) {
      return { exitCode: 2, outcome: 'BLOCKED', code: 'BEGIN_DENIED', taskId: job.taskId };
    }
    const begun = own(own(begunRaw, 'data'), 'job');
    if (!validJob(begun)) return { exitCode: 2, outcome: 'BLOCKED', code: 'INVALID_BEGIN_ENVELOPE', taskId: job.taskId };

    let photo;
    try { photo = await downloadPhoto(cloud, begun.fileId); }
    catch { return { exitCode: 4, outcome: 'FAILED', code: 'PHOTO_DOWNLOAD_FAILED', taskId: job.taskId }; }

    const bridgeLocal = { ...begun.device, allowDeviceOperations: true,
      origin: local.origin, username: local.username, password: local.password,
      certificatePath: local.certificatePath, developmentTls: local.developmentTls === true };
    const { consumeExecution, verifyExecution, permit } = cloudCallbacks(cloud, workerId, token);
    const bridge = bridgeFactory({ local: bridgeLocal, now, consumeExecution, verifyExecution });
    let result;
    try { result = await bridge.executeOnce(begun, photo); }
    catch (error) {
      result = { exitCode: 5, output: { error: {
        code: (error && error.code) || 'BRIDGE_EXECUTION_FAILED',
        message: String((error && error.message) || error).slice(0, 160) } } };
    }

    const report = classify(result);
    // Only fields the server accepts may go into the report payload.
    const reportFields = { action: 'report', workerId, token, taskId: begun.taskId, claimId: begun.claimId,
      revision: begun.revision, executionPermitId: permit.id, outcome: report.outcome,
      ...(report.FDID ? { FDID: report.FDID } : {}), ...(report.faceLibType ? { faceLibType: report.faceLibType } : {}) };
    let reported = false;
    try {
      const response = await cloud.callFunction('residentFaceAccess', reportFields);
      const recv = own(response, 'result') ?? response;
      reported = own(recv, 'code') === 0;
    } catch { reported = false; }
    const outcome = report.outcome;
    return { exitCode: outcome === 'DEVICE_ENROLLMENT_CONFIRMED' ? 0 : 4, outcome,
      code: reported ? 'REPORTED' : 'REPORT_UNCONFIRMED', taskId: begun.taskId, ...(report.FDID ? { FDID: report.FDID } : {}),
      ...(report.faceLibType ? { faceLibType: report.faceLibType } : {}),
      ...(report.errorCode ? { errorCode: report.errorCode } : {}),
      ...(report.errorMessage ? { errorMessage: report.errorMessage } : {}), reported };
  } catch {
    return { exitCode: 5, outcome: 'UNKNOWN_NO_RETRY', code: 'WORKER_RESULT_UNCONFIRMED' };
  }
}
