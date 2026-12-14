import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { assessDoorReadiness, safeData } from './readiness.mjs';
import { EXPECTED_TARGET, validateAuditedRelease } from '../door-reconciliation/reconciliation.mjs';

const digest = value => createHash('sha256').update(value, 'utf8').digest('hex');
const unknown = 'UNKNOWN_NO_RETRY';
const pending = ['QUEUED', 'CLAIMED', 'EXECUTING'];
const identity = ['openid', 'appId', 'userDocId'];
const samePerson = (a, b) => identity.every(k => typeof a[k] === 'string' && a[k].length && a[k] === b[k]);
const result = (status, reason) => Object.freeze({
  scope: 'STOPPED_PRIMARY_OBSERVATION', status, reason, historicalOutcome: unknown,
  dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false,
});
const blocked = code => result('BLOCKED', code);

function stopped(proof, at) {
  return proof?.scope?.deviceId === EXPECTED_TARGET.deviceId && proof.scope.relayKey === EXPECTED_TARGET.relayKey
    && proof.scope.instanceId === 'ins-hnngzebq' && proof.scope.service === 'smart-pm-door-worker.service'
    && proof.activeState === 'inactive' && proof.subState === 'dead' && proof.mainPID === 0
    && proof.controlGroupEmpty === true && proof.originalProcessExited === true && proof.inflight === 'NONE'
    && proof.journalPending === 0 && pending.every(k => proof.globalActiveCounts?.[k] === 0)
    && Number.isSafeInteger(proof.observedAt) && Number.isSafeInteger(proof.expiresAt)
    && proof.observedAt <= at && at < proof.expiresAt && proof.expiresAt - proof.observedAt <= 300000;
}

// The trusted operator supplies a separately pinned incident manifest. All raw
// evidence stays in memory on the audit host. No digest represents a credential.
function unchanged(row, command, pin, owner, binding, accepted, at) {
  if (!row || row.commandId !== pin.commandId || !command || command._id !== command.commandId
    || command.action !== 'ordinary-open' || command.deviceDocId !== binding._id || !samePerson(command, owner)
    || command.status !== unknown || command.revision !== pin.revision || command.createdAt !== pin.createdAt
    || !Number.isSafeInteger(command.createdAt) || command.createdAt < 0
    || !Number.isSafeInteger(command.expiresAt) || command.expiresAt <= command.createdAt || command.expiresAt >= at
    || !Number.isSafeInteger(command.claimExpiresAt) || command.claimExpiresAt <= command.createdAt
    || command.claimExpiresAt > command.expiresAt || command.claimExpiresAt >= at
    || typeof command.claimId !== 'string' || !command.claimId
    || !Number.isSafeInteger(command.updatedAt) || command.updatedAt < command.createdAt || command.updatedAt >= at
    || typeof row.archive !== 'string' || digest(row.archive) !== pin.archiveSha256) return false;
  const original = JSON.parse(row.archive);
  if (!equal(original, { command, requests: row.requests, unlockAudit: row.unlockAudit })
    || !Array.isArray(row.requests) || row.requests.length !== 1) return false;
  const request = row.requests[0], audit = row.unlockAudit;
  if (request?.kind !== 'request' || !/^request_[0-9a-f]{64}$/.test(request._id)
    || request.commandId !== command.commandId || request.deviceId !== command.deviceId || request.openid !== command.openid
    || audit?._id !== command.commandId || audit.commandId !== command.commandId || audit._openid !== command.openid
    || audit.deviceId !== command.deviceId || audit.status !== 'unknown_no_retry' || audit.success !== null
    || audit.physicalStateVerified !== false || !equal(row.journal, pin.journal)) return false;
  // No inference of non-execution from a missing receipt. Only two recorded
  // terminal shapes can be accounted for, never a pending send or late result.
  if (command.revision === 4) {
    if (command.executionRevision !== 3 || command.lateReceipt !== false || Object.hasOwn(command, 'expiryRecorded')
      || command.updatedAt >= command.claimExpiresAt
      || !equal(command.receipt, { outcome: unknown }) || !Array.isArray(pin.journal) || pin.journal.length !== 3
      || !pin.journal.every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v))) return false;
  } else if (command.revision !== 3 || command.expiryRecorded !== true || command.updatedAt < command.expiresAt
      || ['executionRevision', 'receipt', 'lateReceipt'].some(k => Object.hasOwn(command, k))
      || !equal(pin.journal, [null, null, null])) return false;
  return accepted.some(later => Number.isSafeInteger(later.createdAt) && later.createdAt > Math.max(command.updatedAt, command.expiresAt)
    && later.createdAt < owner.createdAt && later.deviceDocId === command.deviceDocId
    && samePerson(later, command) && later.action === 'ordinary-open'
    && equal(later.receipt, { outcome: 'COMMAND_ACCEPTED', httpStatus: 200, deviceStatusCode: 1, subStatusCode: 'ok' }));
}

// Diagnostic only. The ordinary deployment check still reports the unresolved
// history. Never used as authorization or as an automatic exception in request,
// claim, begin, dispatch, or the general release checker.
export function reviewStoppedPrimary(snapshot, pins, at) {
  try {
    const baseline = assessDoorReadiness(snapshot);
    if (baseline.status !== 'BLOCKED' || !equal(baseline.reasons, ['DEVICE_COMMAND_UNRESOLVED'])
      || baseline.registrationIdCheck !== 'MATCHED' || baseline.gatewayModelCheck !== 'MATCHED'
      || snapshot.activeMarkers.length || snapshot.journalPending.length
      || snapshot.commands.some(c => pending.includes(c.status))) return blocked('CURRENT_STATE_UNCONFIRMED');
    const { commands, bindings, reconciliations, releases, observation } = snapshot;
    if (!Number.isSafeInteger(at) || !stopped(observation?.before, at) || !stopped(observation?.after, at)
      || observation.before.observedAt >= observation.after.observedAt
      || !Number.isSafeInteger(observation.gatewayAt) || observation.gatewayAt < observation.before.observedAt
      || observation.gatewayAt > observation.after.observedAt) return blocked('STOP_EVIDENCE_INVALID');
    const owner = commands.find(c => c.commandId === EXPECTED_TARGET.commandId);
    if (reconciliations?.length !== 1 || releases?.length !== 1 || !owner || owner.createdAt >= observation.before.observedAt
      || reconciliations[0].recordedAt > observation.before.observedAt
      || !validateAuditedRelease({ command: owner, binding: bindings[0], reconciliation: reconciliations[0], release: releases[0] }).ok)
      return blocked('RELEASE_EVIDENCE_INVALID');
    const rows = observation.rows;
    const older = commands.filter(c => c.status === unknown && c.commandId !== owner.commandId);
    const accepted = commands.filter(c => c.status === 'COMMAND_ACCEPTED');
    if (!safeData(pins) || !Array.isArray(pins) || pins.length !== 2 || new Set(pins.map(p => p.commandId)).size !== 2
      || !equal(pins.map(p => p.revision).sort(), [3, 4]) || older.length !== 2
      || !Array.isArray(rows) || rows.length !== 2 || !pins.every(pin => unchanged(
        rows.find(r => r.commandId === pin.commandId), older.find(c => c.commandId === pin.commandId),
        pin, owner, bindings[0], accepted, observation.before.observedAt)))
      return blocked('HISTORY_EVIDENCE_INVALID');
    return result('QUIESCENT', 'ORIGINALS_PRESERVED_NO_CURRENT_WORK');
  } catch { return blocked('OBSERVATION_INVALID'); }
}
