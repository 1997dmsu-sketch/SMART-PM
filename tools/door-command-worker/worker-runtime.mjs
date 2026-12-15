import { createControlledDoorCommand } from '../door-command-adapter/controlled-open.mjs';
import { AUTHORIZATION, BINDING_FIELDS, bindingSnapshot, jobSnapshot, sameBinding, sameJob,
  exact, own, identifier, revision, safeResult, unknown, bounded } from './protocol.mjs';

const finished = (outcome, code, extra = {}) => Object.freeze({ exitCode: 2, outcome, code,
  physicalStateVerified: false, retryAllowed: false, ...extra });
const currentTime = now => { try { const value = now(); return Number.isSafeInteger(value) && value >= 0 ? value : null; } catch { return null; } };
function context(value) {
  try {
    const claimId = own(value, 'claimId'), claimRevision = own(value, 'revision');
    return identifier(claimId) && revision(claimRevision) ? Object.freeze({ claimId, revision: claimRevision }) : null;
  } catch { return null; }
}
function claimEnvelope(value, binding, now) {
  if (!Number.isSafeInteger(now) || now < 0) return null;
  if (exact(value, ['job']) && own(value, 'job') === null) return { job: null };
  if (!exact(value, ['job', 'claimId', 'revision', 'claimExpiresAt'])) return null;
  const job = jobSnapshot(own(value, 'job')), claim = context(value), expires = own(value, 'claimExpiresAt');
  return job && claim && sameBinding(binding, job) && Number.isSafeInteger(expires)
    && expires > now && expires <= job.expiresAt && job.expiresAt > now && job.expiresAt - now <= 60000
    ? Object.freeze({ job, ...claim, claimExpiresAt: expires }) : null;
}
function begunEnvelope(value, claim, now) {
  if (!Number.isSafeInteger(now) || now < 0) return null;
  if (!exact(value, ['job', 'claimId', 'revision'])) return null;
  const job = jobSnapshot(own(value, 'job')), begin = context(value);
  return job && begin && sameJob(job, claim.job) && begin.claimId === claim.claimId
    && begin.revision === claim.revision + 1 && now < job.expiresAt && now < claim.claimExpiresAt
    ? Object.freeze({ job, ...begin }) : null;
}
function reportPayload(job, claim, result) {
  const payload = { commandId: job.commandId, claimId: claim.claimId, revision: claim.revision, outcome: result.outcome };
  if (result.httpStatus !== undefined) payload.httpStatus = result.httpStatus;
  if (result.deviceStatusCode !== undefined) payload.deviceStatusCode = result.deviceStatusCode;
  if (result.subStatusCode !== undefined) payload.subStatusCode = result.subStatusCode;
  return payload;
}
function validReceipt(receipt, job, claim, result) {
  try {
    return own(receipt, 'commandId') === job.commandId && own(receipt, 'status') === result.outcome
      && revision(own(receipt, 'revision')) && own(receipt, 'revision') > claim.revision
      && own(receipt, 'physicalStateVerified') === false && own(receipt, 'retryAllowed') === false;
  } catch { return false; }
}

/** One invocation handles at most one pending receipt OR one newly issued job.
 * The cloud client owns relay authentication. No polling, requeue or device retry.
 */
export async function runDoorWorkerOnce(options = {}) {
  // This check precedes all dependency/property access that could read a private source.
  if (own(options, 'authorization') !== AUTHORIZATION) return finished('LOCKED', 'EXPLICIT_AUTHORIZATION_REQUIRED');
  let controller;
  try {
    const binding = bindingSnapshot(own(options, 'binding'));
    const cloud = own(options, 'cloud'), journal = own(options, 'journal');
    const factory = own(options, 'providerFactory');
    const sourceClock = own(options, 'now') || Date.now;
    let clockFloor = -1, clockInvalid = false;
    const now = () => {
      if (clockInvalid) return NaN;
      const value = currentTime(sourceClock);
      if (value === null || value < clockFloor) { clockInvalid = true; return NaN; }
      clockFloor = value;
      return value;
    };
    const timeoutMs = own(options, 'operationTimeoutMs') ?? 5000;
    if (!binding || typeof sourceClock !== 'function' || currentTime(now) === null || typeof factory !== 'function'
      || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000
      || !cloud || !journal || !['claim', 'begin', 'report'].every(key => typeof own(cloud, key) === 'function')
      || !['claim', 'complete', 'pending', 'markReported'].every(key => typeof own(journal, key) === 'function')) {
      return finished('BLOCKED', 'INVALID_WORKER_CONFIGURATION');
    }
    const invoke = (object, key, args) => bounded(() => Reflect.apply(own(object, key), object, args), timeoutMs);
    const report = async (job, claim, result, journalStatus, recovery = false) => {
      let response;
      try { response = await invoke(cloud, 'report', [reportPayload(job, claim, result)]); }
      catch { return finished(result.outcome, 'REPORT_UNCONFIRMED', { exitCode: 5, commandId: job.commandId,
        journalStatus, reportStatus: 'PENDING', recovery }); }
      if (!validReceipt(response, job, claim, result)) return finished(result.outcome, 'REPORT_UNCONFIRMED', {
        exitCode: 5, commandId: job.commandId, journalStatus, reportStatus: 'PENDING', recovery });
      try { await invoke(journal, 'markReported', [job]); }
      catch { return finished(result.outcome, 'REPORT_MARK_UNCONFIRMED', { exitCode: 6, commandId: job.commandId,
        journalStatus: 'FAILED', reportStatus: 'ACKNOWLEDGED', recovery }); }
      return finished(result.outcome, journalStatus === 'FAILED' ? 'JOURNAL_RESULT_UNCONFIRMED' : 'REPORTED', {
        exitCode: journalStatus === 'FAILED' ? 6 : result.outcome === 'COMMAND_ACCEPTED' ? 0 : 4,
        commandId: job.commandId, journalStatus, reportStatus: 'ACKNOWLEDGED', recovery,
        ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
        ...(result.deviceStatusCode !== undefined ? { deviceStatusCode: result.deviceStatusCode } : {}),
        ...(result.subStatusCode !== undefined ? { subStatusCode: result.subStatusCode } : {}),
        ...(result.cleanupStatus ? { cleanupStatus: result.cleanupStatus } : {}),
      });
    };

    let pending;
    try { pending = await invoke(journal, 'pending', []); }
    catch { return finished('BLOCKED', 'JOURNAL_RECOVERY_UNAVAILABLE'); }
    if (!Array.isArray(pending)) return finished('BLOCKED', 'JOURNAL_RECOVERY_INVALID');
    if (pending.length) {
      const entry = pending[0], job = jobSnapshot(own(entry, 'job')), claim = context(own(entry, 'context'));
      const stored = own(entry, 'status');
      if (!job || job.relayKey !== binding.relayKey || !claim || !['RESULT', 'UNKNOWN'].includes(stored)) return finished('BLOCKED', 'JOURNAL_RECOVERY_INVALID');
      const result = stored === 'RESULT' ? safeResult(own(entry, 'result')) : unknown();
      if (!result) return finished('BLOCKED', 'JOURNAL_RECOVERY_INVALID');
      let durability = 'OK';
      if (stored === 'UNKNOWN') {
        try { await invoke(journal, 'complete', [job, result]); } catch { durability = 'FAILED'; }
      }
      // Recovery never claims/begins/builds a provider, even after expiry.
      return report(job, claim, result, durability, true);
    }

    let rawClaim;
    try { rawClaim = await invoke(cloud, 'claim', []); }
    catch { return finished('BLOCKED', 'CLAIM_UNAVAILABLE'); }
    const claim = claimEnvelope(rawClaim, binding, currentTime(now));
    if (!claim) return finished('BLOCKED', 'INVALID_CLAIM_ENVELOPE');
    if (claim.job === null) return finished('IDLE', 'NO_ISSUED_JOB', { exitCode: 0 });
    let rawBegin;
    try { rawBegin = await invoke(cloud, 'begin', [{ commandId: claim.job.commandId, claimId: claim.claimId, revision: claim.revision }]); }
    catch { return finished('BLOCKED', 'BEGIN_UNAVAILABLE'); }
    const begun = begunEnvelope(rawBegin, claim, currentTime(now));
    if (!begun) return finished('BLOCKED', 'INVALID_BEGIN_ENVELOPE');
    let durable = false, journalFailed = false, dispatchStopped = false;
    const provider = Object.freeze({ async execute(job) {
      let reservation;
      try { reservation = await invoke(journal, 'claim', [job, { claimId: begun.claimId, revision: begun.revision }]); }
      catch { journalFailed = true; return unknown(); }
      if (own(reservation, 'status') !== 'CLAIMED') return unknown();
      durable = true;
      const validStart = () => { const value = currentTime(now); return !dispatchStopped && value !== null && value < job.expiresAt && value < claim.claimExpiresAt; };
      if (!validStart()) return { outcome: 'INVALID_COMMAND', physicalStateVerified: false, retryAllowed: false };
      try {
        const created = await bounded(() => factory(job, { canSend: validStart }), timeoutMs);
        const execute = own(created, 'execute');
        if (typeof execute !== 'function') return unknown();
        if (!validStart()) return { outcome: 'INVALID_COMMAND', physicalStateVerified: false, retryAllowed: false };
        return await bounded(() => Reflect.apply(execute, created, [job]), timeoutMs);
      } catch { return unknown(); }
    } });
    // This is the independently returned, validated BEGIN snapshot, not the
    // initial local configuration passed off as a current cloud recheck.
    const confirmedBinding = Object.freeze(Object.fromEntries(BINDING_FIELDS.map(key => [key, begun.job[key]])));
    controller = createControlledDoorCommand({ binding, provider,
      readCurrentBinding: async () => confirmedBinding, now });
    const prepared = controller.prepare(begun.job);
    const approval = prepared.outcome === 'PREPARED' ? controller.approve(prepared.context, true) : null;
    let observed;
    try { observed = approval?.outcome === 'APPROVED_IN_MEMORY'
      ? await bounded(() => controller.executeOnce(approval.token), timeoutMs + 1) : null; }
    catch { observed = unknown(); }
    dispatchStopped = true;
    const result = safeResult(observed) || (own(observed, 'outcome') === 'BLOCKED'
      ? Object.freeze({ outcome: 'INVALID_COMMAND', physicalStateVerified: false, retryAllowed: false }) : unknown());
    if (!durable) return finished(result.outcome, journalFailed ? 'SEND_JOURNAL_UNCONFIRMED' : 'SEND_NOT_AUTHORIZED', {
      exitCode: 6, commandId: begun.job.commandId, journalStatus: 'FAILED', reportStatus: 'NOT_SENT' });
    let journalStatus = 'OK';
    try { await invoke(journal, 'complete', [begun.job, result]); } catch { journalStatus = 'FAILED'; }
    return report(begun.job, begun, result, journalStatus);
  } catch { return finished('UNKNOWN_NO_RETRY', 'WORKER_RESULT_UNCONFIRMED', { exitCode: 5 }); }
  finally { try { controller?.close(); } catch {} }
}
