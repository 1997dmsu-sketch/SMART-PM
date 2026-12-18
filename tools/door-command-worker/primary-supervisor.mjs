import nativeFs from 'node:fs';
import nativePath from 'node:path';
import { safeResult } from './protocol.mjs';

// Process-level supervisor for the separate door-command worker (offline,
// defensive hardening). Importing this module performs no I/O, reads no
// credential, initializes no SDK and opens no connection. Every filesystem,
// clock and runtime dependency is injected; the defaults (native fs/path/clock)
// are only used when a caller supplies an explicit value.

// This module does NOT start, restart, register or drive the worker as a daemon.
// It supplies the missing runtime guardrails around the worker's existing
// durable single-send journal and its report-only recovery:
//
//   1. multi-instance protection  — an exclusive lock file, never auto-removed.
//   2. unreadable runtime log      — a distinct fail-closed code, never a guess.
//   3. abnormal recovery           — recovery only ever replays a stored REPORT;
//                                     claim/begin/provider are structurally forbidden.
//   4. consumption reconciliation  — a read-only audit of each journal entry
//                                     (including duplicate pending detection).
//   5. accepted/unknown/report     — a loop is only "closed" on the worker's exact
//                                     REPORTED + ACKNOWLEDGED + journalStatus OK;
//                                     REPORT_MARK_UNCONFIRMED / JOURNAL_RESULT_UNCONFIRMED /
//                                     REPORT_UNCONFIRMED are NOT closed. COMMAND_ACCEPTED is
//                                     only affirmed when the stored receipt satisfies
//                                     HTTP 2xx + deviceStatusCode===1 + subStatusCode==='ok'.
//   6. device-free self-check      — status from the journal and clock alone.
//   7. no duplicate door-open      — recovery dispatch attempts throw and fail.

const LOCK_FIELDS = Object.freeze(['version', 'instanceId', 'pid', 'createdAt', 'startedAt']);
const MAX_LOCK_BYTES = 1024;
const LOCK_STATES = Object.freeze(['RESULT', 'UNKNOWN']);
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const safeInteger = value => Number.isSafeInteger(value) && value >= 0;

export function fixedError(code) { const error = new Error(code); error.code = code; return error; }
function fail(code) { throw fixedError(code); }
const own = (value, key) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
};
function safeNow(now) {
  try { const value = now(); return Number.isSafeInteger(value) && value >= 0 ? value : null; }
  catch { return null; }
}
function preciseMetadata(metadata) {
  for (const key of ['dev', 'ino', 'nlink', 'size']) {
    if (typeof metadata[key] !== 'bigint') fail('SUPERVISOR_LOCK_METADATA');
  }
  return metadata;
}

// ---------------------------------------------------------------------------
// Multi-instance protection: an exclusive, identity-checked lock file.
// A stale or unowned lock is reported but NEVER removed, repaired or bypassed.
// ---------------------------------------------------------------------------
function readExistingLock(root, fs, lstat) {
  const entry = lstat(root);
  if (entry.isSymbolicLink() || !entry.isFile() || entry.nlink !== 1n
    || entry.size <= 0n || entry.size > BigInt(MAX_LOCK_BYTES)) fail('SUPERVISOR_LOCK_UNAVAILABLE');
  const bytes = fs.readFileSync(root);
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_LOCK_BYTES) fail('SUPERVISOR_LOCK_UNAVAILABLE');
  let parsed;
  try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('SUPERVISOR_LOCK_UNAVAILABLE'); }
  return describeLockPayload(parsed);
}
function describeLockPayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Reflect.ownKeys(value).length !== LOCK_FIELDS.length
    || LOCK_FIELDS.some(key => !Object.hasOwn(value, key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'))) {
    fail('SUPERVISOR_LOCK_UNAVAILABLE');
  }
  if (value.version !== 1 || !identifier(value.instanceId)
    || !Number.isSafeInteger(value.pid) || value.pid <= 0
    || !Number.isSafeInteger(value.createdAt) || value.createdAt < 0
    || !Number.isSafeInteger(value.startedAt) || value.startedAt < 0) fail('SUPERVISOR_LOCK_UNAVAILABLE');
  return Object.freeze({ instanceId: value.instanceId, pid: value.pid, createdAt: value.createdAt, startedAt: value.startedAt });
}

export function openSupervisorLock({ lockPath, fs = nativeFs, path = nativePath, pid, instanceId, now = Date.now, pidAlive = null } = {}) {
  if (typeof lockPath !== 'string' || !path.isAbsolute(lockPath) || /[\x00-\x1f\x7f]/.test(lockPath)) fail('SUPERVISOR_CONFIGURATION');
  if (!identifier(instanceId) || !Number.isSafeInteger(pid) || pid <= 0) fail('SUPERVISOR_CONFIGURATION');
  if (pidAlive !== null && typeof pidAlive !== 'function') fail('SUPERVISOR_CONFIGURATION');
  const root = path.resolve(lockPath);
  const timestamp = safeNow(now);
  if (timestamp === null) fail('SUPERVISOR_CLOCK_UNAVAILABLE');
  const statOptions = Object.freeze({ bigint: true });
  const lstat = name => preciseMetadata(fs.lstatSync(name, statOptions));
  const fstat = fd => preciseMetadata(fs.fstatSync(fd, statOptions));
  const payload = JSON.stringify({ version: 1, instanceId, pid, createdAt: timestamp, startedAt: timestamp });
  const bytes = Buffer.from(`${payload}\n`, 'utf8');
  if (bytes.length > MAX_LOCK_BYTES) fail('SUPERVISOR_CONFIGURATION');
  let fd;
  try {
    try {
      fd = fs.openSync(root, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
    } catch (error) {
      if (error && error.code === 'EEXIST') {
        const owner = readExistingLock(root, fs, lstat);
        let alive = null;
        try { alive = pidAlive === null ? null : pidAlive(owner.pid); } catch { alive = null; }
        return Object.freeze({ outcome: alive === false ? 'MULTI_INSTANCE_STALE_LOCK' : 'MULTI_INSTANCE_ACTIVE',
          lockPath: root, owner });
      }
      fail('SUPERVISOR_LOCK_UNAVAILABLE');
    }
    const opened = fstat(fd);
    if (!opened.isFile() || opened.nlink !== 1n) fail('SUPERVISOR_LOCK_UNAVAILABLE');
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    const written = fstat(fd), named = lstat(root);
    if (written.nlink !== 1n || written.size !== BigInt(bytes.length)
      || named.isSymbolicLink() || !named.isFile() || named.dev !== opened.dev || named.ino !== opened.ino) {
      fail('SUPERVISOR_LOCK_UNAVAILABLE');
    }
    fs.closeSync(fd); fd = undefined;
    const handle = Object.freeze({ lockPath: root, instanceId, pid, createdAt: timestamp,
      dev: opened.dev, ino: opened.ino, size: BigInt(bytes.length) });
    return Object.freeze({ outcome: 'LOCK_ACQUIRED', handle });
  } catch (error) {
    if (error && typeof error.code === 'string' && error.code.startsWith('SUPERVISOR_')) throw error;
    fail('SUPERVISOR_LOCK_UNAVAILABLE');
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* Remain failed closed. */ } }
  }
}

export function releaseSupervisorLock(handle, { fs = nativeFs, path = nativePath } = {}) {
  const valid = handle && typeof handle === 'object' && !Array.isArray(handle)
    && typeof handle.lockPath === 'string' && path.isAbsolute(handle.lockPath)
    && identifier(handle.instanceId) && Number.isSafeInteger(handle.pid) && handle.pid > 0
    && typeof handle.dev === 'bigint' && typeof handle.ino === 'bigint' && typeof handle.size === 'bigint';
  if (!valid) fail('SUPERVISOR_CONFIGURATION');
  const statOptions = Object.freeze({ bigint: true });
  const current = preciseMetadata(fs.lstatSync(handle.lockPath, statOptions));
  // Only ever unlink the exact file this handle created. A swapped, replaced or
  // otherwise changed path is someone else's lock and must be left untouched.
  if (current.isSymbolicLink() || !current.isFile() || current.nlink !== 1n
    || current.dev !== handle.dev || current.ino !== handle.ino || current.size !== handle.size) {
    fail('SUPERVISOR_LOCK_CHANGED');
  }
  fs.unlinkSync(handle.lockPath);
  return Object.freeze({ outcome: 'LOCK_RELEASED', lockPath: handle.lockPath });
}

// ---------------------------------------------------------------------------
// Consumption reconciliation and device-free runtime self-check.
// ---------------------------------------------------------------------------
function entrySnapshot(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const status = own(entry, 'status'), job = own(entry, 'job'), context = own(entry, 'context');
  if (!LOCK_STATES.includes(status) || !job || typeof job !== 'object' || !identifier(own(job, 'commandId'))
    || !context || typeof context !== 'object' || !identifier(own(context, 'claimId'))
    || !Number.isSafeInteger(own(context, 'revision')) || own(context, 'revision') < 0) return null;
  const reported = own(entry, 'reported');
  return Object.freeze({ commandId: own(job, 'commandId'), claimId: own(context, 'claimId'),
    revision: own(context, 'revision'), status, reported: reported === true });
}

export function classifyPendingEntry(entry) {
  const snapshot = entrySnapshot(entry);
  if (!snapshot) return Object.freeze({ kind: 'INVALID', replayable: false });
  if (snapshot.status === 'RESULT') {
    return Object.freeze({ kind: 'RESULT_PENDING_REPORT', outcome: 'STORED_RESULT', replayable: false, reportable: true });
  }
  return Object.freeze({ kind: 'UNKNOWN_PENDING_REPORT', outcome: 'UNKNOWN_NO_RETRY', replayable: false, reportable: true });
}

export function reconcileConsumption(entries) {
  if (!Array.isArray(entries)) return Object.freeze({ ok: false, violations: ['SUPERVISOR_JOURNAL_INVALID'], rows: [] });
  const rows = []; const violations = []; const seen = new Set();
  for (const entry of entries) {
    const snapshot = entrySnapshot(entry);
    if (!snapshot) { violations.push('SUPERVISOR_JOURNAL_INVALID'); continue; }
    if (seen.has(snapshot.commandId)) violations.push(`DUPLICATE_PENDING:${snapshot.commandId}`);
    seen.add(snapshot.commandId);
    const consumed = true; // A pending entry always carries a durable SEND_STARTED claim.
    const resultKnown = snapshot.status === 'RESULT';
    // No report marker may exist without a stored result; a reported entry is
    // never pending, so `reported` here must be false (defence in depth).
    if (snapshot.reported && !resultKnown) violations.push(`REPORT_WITHOUT_RESULT:${snapshot.commandId}`);
    if (snapshot.reported) violations.push(`REPORTED_STILL_PENDING:${snapshot.commandId}`);
    rows.push(Object.freeze({ commandId: snapshot.commandId, consumed, resultKnown,
      reported: snapshot.reported, replayable: false }));
  }
  return Object.freeze({ ok: violations.length === 0, violations: Object.freeze([...violations]),
    rows: Object.freeze(rows) });
}

export function assessRuntimeStatus({ journal, now = Date.now } = {}) {
  if (!journal || typeof journal.pending !== 'function') fail('SUPERVISOR_CONFIGURATION');
  const observedAt = safeNow(now);
  if (observedAt === null) return Object.freeze({ status: 'BLOCKED', code: 'SUPERVISOR_CLOCK_UNAVAILABLE',
    observedAt: null, dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false });
  let pending;
  try { pending = journal.pending(); }
  catch { return Object.freeze({ status: 'BLOCKED', code: 'SUPERVISOR_JOURNAL_UNREADABLE',
    observedAt, dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false }); }
  if (!Array.isArray(pending)) {
    return Object.freeze({ status: 'BLOCKED', code: 'SUPERVISOR_JOURNAL_UNREADABLE',
      observedAt, dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false });
  }
  const reconciliation = reconcileConsumption(pending);
  if (!reconciliation.ok) {
    return Object.freeze({ status: 'BLOCKED', code: 'SUPERVISOR_JOURNAL_INVALID',
      observedAt, dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false });
  }
  if (pending.length === 0) {
    return Object.freeze({ status: 'IDLE', code: 'NO_PENDING_RECOVERY', observedAt,
      pending: 0, dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false });
  }
  const counts = { pending: pending.length, result: 0, unknown: 0 };
  for (const entry of pending) {
    const snapshot = entrySnapshot(entry);
    if (snapshot.status === 'RESULT') counts.result += 1; else counts.unknown += 1;
  }
  return Object.freeze({ status: 'RECOVERY_NEEDED', code: null, observedAt, counts,
    dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false });
}

// ---------------------------------------------------------------------------
// Report-only recovery. The worker's authoritative recovery path is delegated
// to `runOnce`, but its cloud/journal/provider dependencies are wrapped so that
// claim, begin and provider construction throw even if the worker regressed.
// No recovery invocation may dispatch a device command.
// ---------------------------------------------------------------------------
function forbidDispatch(attempts, code) {
  return () => { attempts.dispatch += 1; throw fixedError(code); };
}

// COMMAND_ACCEPTED is only an accepted (受理) fact when the stored receipt
// satisfies the same three-field contract the cloud service enforces.
function isAcceptedReceipt(result) {
  return own(result, 'outcome') === 'COMMAND_ACCEPTED'
    && Number.isInteger(own(result, 'httpStatus')) && own(result, 'httpStatus') >= 200 && own(result, 'httpStatus') < 300
    && own(result, 'deviceStatusCode') === 1
    && own(result, 'subStatusCode') === 'ok';
}

// The report payload the worker is about to forward must be exactly consistent
// with the pre-flight snapshot: same command (commandId/claimId/revision), same
// outcome, same three fields (presence and value), no invented fields, and a
// COMMAND_ACCEPTED must satisfy the acceptance contract. Any mismatch is rejected
// BEFORE the real cloud report / local markReported, so a two-read journal change
// can never upgrade an UNKNOWN or affirm a contradictory accepted record.
function reportMatchesSnapshot(payload, snapshot, storedResult) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const expected = ['commandId', 'claimId', 'revision', 'outcome', 'httpStatus', 'deviceStatusCode', 'subStatusCode'];
  if (Reflect.ownKeys(payload).some(key => typeof key !== 'string' || !expected.includes(key))) return false;
  if (own(payload, 'commandId') !== snapshot.commandId) return false;
  if (own(payload, 'claimId') !== snapshot.claimId) return false;
  if (own(payload, 'revision') !== snapshot.revision) return false;
  if (own(payload, 'outcome') !== own(storedResult, 'outcome')) return false;
  for (const key of ['httpStatus', 'deviceStatusCode', 'subStatusCode']) {
    const stored = own(storedResult, key);
    const sent = own(payload, key);
    if (stored === undefined) { if (sent !== undefined) return false; }
    else if (sent !== stored) return false;
  }
  if (own(payload, 'outcome') === 'COMMAND_ACCEPTED' && !isAcceptedReceipt(payload)) return false;
  return true;
}

function classifyRecoveryResult(result, snapshot, storedResult, attempts) {
  const code = own(result, 'code');
  const reportStatus = own(result, 'reportStatus');
  const journalStatus = own(result, 'journalStatus');
  const outcome = own(result, 'outcome');
  const base = Object.freeze({ recovery: true, dispatchAttempts: attempts.dispatch,
    reportForwarded: attempts.reportForwarded, commandId: snapshot.commandId, code,
    reportStatus, journalStatus, outcome, dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false });

  if (code === 'REPORT_UNCONFIRMED' || reportStatus === 'PENDING') {
    return Object.freeze({ status: 'REPORT_PENDING', ...base });
  }
  if (code === 'REPORT_MARK_UNCONFIRMED') {
    // Cloud acknowledged, but the local REPORTED marker could not be made durable.
    return Object.freeze({ status: 'REPORT_MARK_UNCONFIRMED', ...base });
  }
  if (code === 'JOURNAL_RESULT_UNCONFIRMED' || (code === 'REPORTED' && journalStatus !== 'OK')) {
    // The result journal did not durably close; evidence is incomplete.
    return Object.freeze({ status: 'JOURNAL_RESULT_UNCONFIRMED', ...base });
  }
  if (code === 'REPORTED' && reportStatus === 'ACKNOWLEDGED' && journalStatus === 'OK') {
    if (outcome === 'COMMAND_ACCEPTED') {
      // Never affirm acceptance unless the stored receipt independently matches
      // HTTP 2xx + deviceStatusCode===1 + subStatusCode==='ok'.
      return isAcceptedReceipt(storedResult)
        ? Object.freeze({ status: 'REPORTED_ACCEPTED', ...base })
        : Object.freeze({ status: 'REPORTED_RESULT_UNCONFIRMED', ...base });
    }
    // DEVICE_REJECTED / UNKNOWN_NO_RETRY / ... closed as-is; UNKNOWN is never upgraded.
    return Object.freeze({ status: 'REPORTED', ...base });
  }
  return Object.freeze({ status: 'RECOVERY_RESULT_UNCONFIRMED', ...base });
}

export async function recoverRuntime({ lock, binding, journal, cloud, runOnce, authorization, now = Date.now, operationTimeoutMs = 5000 } = {}) {
  const held = lock && lock.handle && typeof lock.handle === 'object' && lock.outcome === 'LOCK_ACQUIRED';
  if (!held) fail('SUPERVISOR_LOCK_REQUIRED');
  if (!journal || !['pending', 'complete', 'markReported', 'claim'].every(key => typeof own(journal, key) === 'function')) fail('SUPERVISOR_CONFIGURATION');
  if (!cloud || !['report', 'claim', 'begin'].every(key => typeof own(cloud, key) === 'function')) fail('SUPERVISOR_CONFIGURATION');
  if (typeof runOnce !== 'function' || !identifier(authorization) || typeof now !== 'function'
    || !Number.isSafeInteger(operationTimeoutMs) || operationTimeoutMs < 1 || operationTimeoutMs > 5000) fail('SUPERVISOR_CONFIGURATION');

  // Pre-flight read-only check: nothing to recover means no dispatch at all.
  let pending;
  try { pending = journal.pending(); }
  catch { return Object.freeze({ status: 'BLOCKED', code: 'SUPERVISOR_JOURNAL_UNREADABLE',
    recovery: false, dispatchAttempts: 0, dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false }); }
  if (!Array.isArray(pending) || !reconcileConsumption(pending).ok) {
    return Object.freeze({ status: 'BLOCKED', code: 'SUPERVISOR_JOURNAL_INVALID',
      recovery: false, dispatchAttempts: 0, dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false });
  }
  if (pending.length === 0) {
    return Object.freeze({ status: 'IDLE', code: 'NO_PENDING_RECOVERY', recovery: false,
      dispatchAttempts: 0, dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false });
  }

  const entry = pending[0];
  const snapshot = entrySnapshot(entry);
  if (!snapshot) {
    return Object.freeze({ status: 'BLOCKED', code: 'SUPERVISOR_JOURNAL_INVALID',
      recovery: false, dispatchAttempts: 0, dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false });
  }
  const storedResult = snapshot.status === 'RESULT'
    ? safeResult(own(entry, 'result'))
    : Object.freeze({ outcome: 'UNKNOWN_NO_RETRY', physicalStateVerified: false, retryAllowed: false });
  if (!storedResult) {
    return Object.freeze({ status: 'BLOCKED', code: 'SUPERVISOR_JOURNAL_INVALID',
      recovery: false, dispatchAttempts: 0, dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false });
  }

  const attempts = { dispatch: 0, reportRejected: 0, reportForwarded: 0 };
  const guardedJournal = Object.freeze({
    pending: (...args) => Reflect.apply(journal.pending, journal, args),
    complete: (...args) => Reflect.apply(journal.complete, journal, args),
    markReported: (...args) => Reflect.apply(journal.markReported, journal, args),
    claim: forbidDispatch(attempts, 'SUPERVISOR_RECOVERY_CLAIM_FORBIDDEN'),
  });
  const guardedCloud = Object.freeze({
    report: (payload) => {
      // Reject contradictory / incomplete / two-read-divergent records BEFORE the
      // real cloud report or local markReported can run.
      if (!reportMatchesSnapshot(payload, snapshot, storedResult)) {
        attempts.reportRejected += 1;
        throw fixedError('SUPERVISOR_RECOVERY_REPORT_REJECTED');
      }
      attempts.reportForwarded += 1;
      return Reflect.apply(cloud.report, cloud, [payload]);
    },
    claim: forbidDispatch(attempts, 'SUPERVISOR_RECOVERY_CLAIM_FORBIDDEN'),
    begin: forbidDispatch(attempts, 'SUPERVISOR_RECOVERY_BEGIN_FORBIDDEN'),
  });
  const forbiddenProvider = forbidDispatch(attempts, 'SUPERVISOR_RECOVERY_DISPATCH_FORBIDDEN');

  let result;
  try {
    result = await runOnce({ authorization, binding, cloud: guardedCloud, journal: guardedJournal,
      providerFactory: forbiddenProvider, now, operationTimeoutMs });
  } catch {
    return Object.freeze({ status: 'BLOCKED', code: 'SUPERVISOR_RECOVERY_UNCONFIRMED', recovery: false,
      dispatchAttempts: attempts.dispatch, dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false });
  }
  if (own(result, 'recovery') !== true || attempts.dispatch !== 0) {
    return Object.freeze({ status: 'BLOCKED', code: 'SUPERVISOR_RECOVERY_DISPATCH_ATTEMPTED',
      recovery: own(result, 'recovery') === true, dispatchAttempts: attempts.dispatch,
      dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false });
  }
  if (attempts.reportRejected > 0) {
    // The report payload was contradictory, incomplete or divergent from the
    // validated snapshot: nothing reached the cloud or the local REPORTED marker.
    return Object.freeze({ status: 'REPORT_REJECTED', code: 'SUPERVISOR_RECOVERY_REPORT_REJECTED',
      recovery: true, rejected: true, commandId: snapshot.commandId, storedOutcome: own(storedResult, 'outcome'),
      dispatchAttempts: attempts.dispatch, reportRejected: attempts.reportRejected, reportForwarded: attempts.reportForwarded,
      dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false });
  }
  if (own(result, 'commandId') !== snapshot.commandId) {
    return Object.freeze({ status: 'BLOCKED', code: 'SUPERVISOR_RECOVERY_COMMAND_MISMATCH',
      recovery: true, dispatchAttempts: attempts.dispatch, commandId: own(result, 'commandId'),
      expectedCommandId: snapshot.commandId, dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false });
  }
  return classifyRecoveryResult(result, snapshot, storedResult, attempts);
}

// ---------------------------------------------------------------------------
// One supervised recovery pass: acquire the exclusive lock, self-check the
// journal without any device, run report-only recovery, then release the lock.
// A failed release is surfaced (lockReleaseStatus) and is never reported as a
// clean hand-over for the next round.
// ---------------------------------------------------------------------------
export async function runSupervisedRecoveryOnce(options = {}) {
  const acquired = openSupervisorLock(options);
  if (acquired.outcome !== 'LOCK_ACQUIRED') {
    return Object.freeze({ status: 'BLOCKED', code: acquired.outcome === 'MULTI_INSTANCE_STALE_LOCK'
      ? 'SUPERVISOR_MULTI_INSTANCE_STALE_LOCK' : 'SUPERVISOR_MULTI_INSTANCE_ACTIVE',
      owner: acquired.owner, recovery: false, dispatchAttempts: 0, lockReleased: false, lockReleaseStatus: 'NOT_HELD',
      dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false });
  }
  let result;
  try {
    const assessment = assessRuntimeStatus({ journal: options.journal, now: options.now });
    if (assessment.status === 'BLOCKED') {
      result = Object.freeze({ status: 'BLOCKED', code: assessment.code, recovery: false,
        dispatchAttempts: 0, dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false });
    } else if (assessment.status === 'IDLE') {
      result = Object.freeze({ status: 'IDLE', code: 'NO_PENDING_RECOVERY', recovery: false,
        dispatchAttempts: 0, dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false });
    } else {
      result = await recoverRuntime({ lock: acquired, binding: options.binding, journal: options.journal,
        cloud: options.cloud, runOnce: options.runOnce, authorization: options.authorization,
        now: options.now, operationTimeoutMs: options.operationTimeoutMs });
    }
  } catch {
    result = Object.freeze({ status: 'BLOCKED', code: 'SUPERVISOR_RECOVERY_UNCONFIRMED', recovery: false,
      dispatchAttempts: 0, dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false });
  }
  let lockReleaseStatus = 'RELEASED';
  try { releaseSupervisorLock(acquired.handle, { fs: options.fs, path: options.path }); }
  catch { lockReleaseStatus = 'FAILED'; }
  return Object.freeze({ ...result, lockReleaseStatus, lockReleased: lockReleaseStatus === 'RELEASED' });
}
