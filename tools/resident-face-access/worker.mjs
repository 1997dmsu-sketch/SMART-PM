import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { buildEnrollmentInput, leaseTimes } from './bridge.mjs';
import { gateway } from './gateway.mjs';

const check = value => { if (!value) throw Error('FACE_WORKER_BLOCKED'); };
const identity = ({ taskId, claimId, revision }) => ({ taskId, claimId, revision });
const binding = ['deviceId','relayKey','bindingRevision','doorNo','expectedModel','planTemplateNo','timeZoneOffsetMinutes','accessPlanFingerprint'];
function bound(job, local) {
  check(job.gatewayLibrary === local.faceLibType && job.gatewayIndex === local.devIndex && job.gatewayRegistration === local.registrationId && /^f_[a-f0-9]{64}$/.test(job.taskId)
    && job.employeeNo === 'R' + createHash('sha256').update(job.taskId).digest('hex').slice(0,31)
    && binding.every(k => job.device[k] !== undefined && job.device[k] === local[k]));
}
export function createWorker({ local, app, token, now = Date.now, transport }) {
  local = Object.freeze({ ...local });
  check(local.allowDeviceOperations === true && local.privacyChecksConfirmed === true
    && /^[a-zA-Z0-9_-]{1,128}$/.test(local.workerId) && typeof local.workerId === 'string'
    && typeof token === 'string' && /^[!-~]{32,256}$/.test(token)
    && typeof local.storageNamespace === 'string' && /^[A-Za-z0-9._-]{1,200}$/.test(local.storageNamespace)
    && binding.every(k => local[k] !== undefined) && /^[a-f0-9]{64}$/.test(local.accessPlanFingerprint)
    && typeof app?.callFunction === 'function' && typeof app.downloadFile === 'function');
  check(local.libraryVerified === true && ['staticFD','blackFD','infraredFD'].includes(local.faceLibType)
    && typeof local.registrationId === 'string' && /^[A-Za-z0-9]{1,31}$/.test(local.registrationId));
  const devIndex = local.devIndex;
  const bindingHash = createHash('sha256').update(JSON.stringify([devIndex,local.registrationId,local.faceLibType,
    ...binding.map(k => local[k])])).digest('hex');
  let cursor = '', busy = false;
  async function call(action, data) {
    const response = await app.callFunction({ name:'residentFaceAccess', data:{ action, workerId:local.workerId, token, ...data } });
    check(response?.result?.code === 0 && response.result.data && !response.result.data.denied);
    return response.result.data;
  }
  async function sweep() {
    const page = await call('gatewaySweep', { devIndex, bindingHash, cursor });
    cursor = page.cursor;
    const job = page.removal;
    if (!job) return page.blocked ? 'REMOVAL_BINDING_BLOCKED' : null;
    const ref = { taskId:job.taskId, claimId:job.claimId };
    let provider, removed = 'unknown';
    try {
      bound(job,local);
      const verify = async () => check((await call('verifyRemoval',ref)).authorized === true);
      provider = gateway(local,verify,transport);
      await provider.remove({ employeeNo:job.employeeNo, name:job.name,
        ...leaseTimes(job.grant,local.timeZoneOffsetMinutes) });
      removed = true;
    } finally {
      provider?.close();
      await call('finishRemoval',{ ...ref, removed });
    }
    return 'DEVICE_REMOVAL_CONFIRMED';
  }
  async function enroll() {
    const claimed = (await call('gatewayClaim',{ devIndex, bindingHash })).job;
    if (!claimed) return 'IDLE';
    bound(claimed,local);
    const started = (await call('begin',identity(claimed))).job;
    bound(started,local);
    const job = (await call('consumeExecution',identity(started))).job;
    const { executionPermitId, ...snapshot } = job;
    check(executionPermitId && isDeepStrictEqual(snapshot,started));
    const ref = { ...identity(job), executionPermitId };
    const verify = async () => {
      check(isDeepStrictEqual((await call('verifyExecution',ref)).job, job));
      buildEnrollmentInput(job,local,now());
    };
    let bytes, provider, outcome = 'FAILED';
    try {
      const person = buildEnrollmentInput(job,local,now());
      const prefix = 'cloud://' + local.storageNamespace + '/resident-face/';
      check(typeof job.fileId === 'string' && job.fileId.startsWith(prefix)
        && /^[a-f0-9]{64}$/.test(job.fileId.slice(prefix.length,prefix.length+64))
        && job.fileId.slice(prefix.length+64) === '/' + job.taskId + '/portrait.jpg');
      await verify();
      const file = await app.downloadFile({ fileID:job.fileId });
      bytes = file?.fileContent;
      check(!file?.code && Buffer.isBuffer(bytes) && bytes.length >= 12 && bytes.length <= 204800
        && bytes.readUIntBE(0,3) === 0xffd8ff && bytes.readUInt16BE(bytes.length-2) === 0xffd9);
      provider = gateway(local,verify,transport);
      await provider.enroll(person,bytes,async () => {
        check(isDeepStrictEqual((await call('gatewayIntent',ref)).job, job));
        outcome = 'UNKNOWN_NO_RETRY';
      }, async () => check((await call('gatewayCreated',ref)).recorded === true));
      outcome = 'DEVICE_ENROLLMENT_CONFIRMED';
    } catch {
      // Once a mutation may have left the process never classify a timeout as safe to retry.
    } finally {
      if (Buffer.isBuffer(bytes)) bytes.fill(0);
      provider?.close();
    }
    const receipt = await call('report',{ ...ref, outcome });
    check(receipt.taskId === job.taskId && receipt.status === outcome);
    return receipt.revocationRequested ? 'REVOCATION_PENDING' : outcome;
  }
  return { async tick() {
    check(!busy);
    busy = true;
    try {
      const removal = await sweep();
      if (removal) return removal;
      if (local.enrollmentEnabled !== true) return 'CLEANUP_ONLY';
      return await enroll();
    } finally { busy = false; }
  } };
}
