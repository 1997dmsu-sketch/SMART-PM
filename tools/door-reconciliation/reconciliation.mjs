import { createHash } from 'node:crypto';
import { types } from 'node:util';

// An inert, single-incident maintenance primitive. No SDK, CLI, environment,
// credentials, worker import, device call, or automatic invocation belongs here.
export const RECONCILIATION_COLLECTIONS = Object.freeze({
  commands: 'door_commands', devices: 'devices',
  reconciliations: 'door_command_reconciliations', releases: 'door_command_releases',
});
export const EXPECTED_TARGET = Object.freeze({
  commandId: '6e5d322c-6c99-4162-90ba-7fd1fc6e873b', deviceId: 'qsy-gate-01',
  relayKey: 'qsy-relay-01', doorNo: 1, expectedModel: 'DS-K1T671BM', bindingRevision: 1,
  revision: 4, executionRevision: 3,
});
const CREATED_AT = 1797130994683;
const MAX_FRESHNESS_MS = 300000;
const BINDING_KEYS = ['deviceId', 'relayKey', 'doorNo', 'expectedModel', 'bindingRevision'];
const COMMAND_KEYS = ['kind', 'commandId', ...BINDING_KEYS, 'action', 'deviceDocId', 'createdAt', 'status', 'revision', 'executionRevision'];
const RECEIPT_KEYS = new Set(['outcome', 'httpStatus', 'deviceStatusCode', 'subStatusCode']);
const OPERATION = 'RELEASE_EXACT_ACTIVE_MARKER';
const sha256 = value => createHash('sha256').update(value, 'utf8').digest('hex');
const maintenanceErrors = new WeakSet();
const fail = code => { const error = Object.assign(new Error(code), { code }); maintenanceErrors.add(error); throw error; };
function object(value, code) {
  if (!value || types.isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype || Object.getOwnPropertySymbols(value).length) fail(code);
  for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) {
    if (!Object.hasOwn(descriptor, 'value')) fail(code);
  }
  return value;
}
function text(value, code, max = 240) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) fail(code);
  return value;
}
function integer(value, code) { if (!Number.isSafeInteger(value) || value < 0) fail(code); return value; }
function digest(value, code) { if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) fail(code); return value; }
function canonical(value, seen = new Set(), depth = 0) {
  if (value === null || ['string', 'boolean'].includes(typeof value)) return JSON.stringify(value);
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  object(value, 'INVALID_CANONICAL_OBJECT');
  const keys = Object.keys(value);
  if (depth > 24 || keys.length > 128 || seen.has(value)) fail('INVALID_CANONICAL_OBJECT');
  seen.add(value);
  const answer = `{${keys.sort().map(key => `${JSON.stringify(key)}:${canonical(value[key], seen, depth + 1)}`).join(',')}}`;
  seen.delete(value); return answer;
}
const checksum = value => sha256(canonical(value));
const equal = (a, b) => canonical(a) === canonical(b);
function target(value) {
  object(value, 'TARGET_INVALID');
  for (const [key, expected] of Object.entries(EXPECTED_TARGET)) if (value[key] !== expected) fail('TARGET_MISMATCH');
  return { ...EXPECTED_TARGET };
}
export function activeMarkerId(deviceId) {
  if (deviceId !== EXPECTED_TARGET.deviceId) fail('TARGET_MISMATCH');
  return `active_${sha256(deviceId)}`;
}
export function auditedReleaseIds(commandId, revision, executionRevision) {
  if (commandId !== EXPECTED_TARGET.commandId || revision !== 4 || executionRevision !== 3) fail('TARGET_MISMATCH');
  const key = sha256(`${commandId}\0${revision}\0${executionRevision}`);
  return Object.freeze({ reconciliationId: `reconcile_${key}`, releaseId: `release_${key}` });
}
function receiptProjection(value) {
  object(value, 'RECEIPT_INVALID');
  if (Object.keys(value).some(key => !RECEIPT_KEYS.has(key))
    || value.outcome !== 'UNKNOWN_NO_RETRY' || value.httpStatus !== 403) fail('RECEIPT_INVALID');
  if (Object.hasOwn(value, 'deviceStatusCode') && (!Number.isSafeInteger(value.deviceStatusCode) || value.deviceStatusCode < 0 || value.deviceStatusCode > 9999)) fail('RECEIPT_INVALID');
  if (Object.hasOwn(value, 'subStatusCode') && (typeof value.subStatusCode !== 'string' || value.subStatusCode.length > 128 || /[\x00-\x1f\x7f]/.test(value.subStatusCode))) fail('RECEIPT_INVALID');
  return Object.fromEntries(Object.keys(value).map(key => [key, value[key]]));
}
export function projectCommandForReconciliation(value) {
  object(value, 'COMMAND_INVALID'); target(value);
  if (value.kind !== 'command' || value.status !== 'UNKNOWN_NO_RETRY' || value.action !== 'ordinary-open'
    || value.createdAt !== CREATED_AT || (Object.hasOwn(value, '_id') && value._id !== value.commandId)) fail('COMMAND_INVALID');
  text(value.deviceDocId, 'DEVICE_DOCUMENT_INVALID');
  const result = Object.fromEntries(COMMAND_KEYS.map(key => [key, value[key]]));
  result.receipt = receiptProjection(value.receipt);
  return result;
}
function bindingProjection(value, command) {
  object(value, 'BINDING_INVALID');
  if (value._id !== command.deviceDocId || BINDING_KEYS.some(key => value[key] !== command[key])) fail('BINDING_MISMATCH');
  return { _id: value._id, ...Object.fromEntries(BINDING_KEYS.map(key => [key, value[key]])) };
}
function markerProjection(value) {
  object(value, 'MARKER_INVALID');
  const expected = { _id: activeMarkerId(EXPECTED_TARGET.deviceId), kind: 'active', deviceId: EXPECTED_TARGET.deviceId, commandId: EXPECTED_TARGET.commandId };
  if (!equal(value, expected)) fail('MARKER_MISMATCH');
  return expected;
}
function snapshotProjection(value) {
  object(value, 'SNAPSHOT_INVALID');
  const command = projectCommandForReconciliation(value.command);
  return { observedAt: integer(value.observedAt, 'SNAPSHOT_TIME_INVALID'), command,
    binding: bindingProjection(value.binding, command), activeMarker: markerProjection(value.activeMarker) };
}
function artifact(value, code) {
  object(value, code);
  return { reference: text(value.reference, code, 512), sha256: digest(value.sha256, code) };
}
function authorizationProjection(value) {
  object(value, 'AUTHORIZATION_REQUIRED');
  if (value.schemaVersion !== 1 || value.granted !== true || value.operation !== OPERATION
    || value.preserveOriginal !== true || value.dispatchAuthorized !== false) fail('AUTHORIZATION_INVALID');
  const issuedAt = integer(value.issuedAt, 'AUTHORIZATION_TIME_INVALID');
  const expiresAt = integer(value.expiresAt, 'AUTHORIZATION_TIME_INVALID');
  if (expiresAt <= issuedAt || expiresAt - issuedAt > 3600000) fail('AUTHORIZATION_TIME_INVALID');
  return { schemaVersion: 1, reference: text(value.reference, 'AUTHORIZATION_REFERENCE_REQUIRED', 512),
    actor: text(value.actor, 'AUTHORIZATION_ACTOR_REQUIRED'), granted: true, operation: OPERATION,
    issuedAt, expiresAt, target: target(value.target), preserveOriginal: true, dispatchAuthorized: false };
}
function evidenceProjection(value) {
  object(value, 'EVIDENCE_REQUIRED');
  const preservation = { ...artifact(value.preservation, 'PRESERVATION_REQUIRED'),
    observedAt: integer(value.preservation.observedAt, 'PRESERVATION_TIME_INVALID') };
  for (const key of ['originalCommandPreserved', 'originalReceiptPreserved', 'originalRequestMarkerPreserved', 'originalUnlockAuditPreserved', 'originalJournalPreserved']) {
    if (value.preservation[key] !== true) fail('PRESERVATION_INCOMPLETE'); preservation[key] = true;
  }
  const nativeDiagnosis = artifact(value.nativeDiagnosis, 'NATIVE_EVIDENCE_REQUIRED');
  if (value.nativeDiagnosis.relation !== 'CORRELATED' || value.nativeDiagnosis.conclusion !== 'STILL_UNKNOWN') fail('NATIVE_CONCLUSION_INVALID');
  Object.assign(nativeDiagnosis, { relation: 'CORRELATED', conclusion: 'STILL_UNKNOWN' });
  const raw = object(value.workerStop, 'WORKER_STOP_EVIDENCE_REQUIRED');
  const scope = object(raw.scope, 'WORKER_SCOPE_INVALID');
  if (scope.instanceId !== 'ins-hnngzebq' || scope.service !== 'smart-pm-door-worker.service'
    || scope.deviceId !== EXPECTED_TARGET.deviceId || scope.relayKey !== EXPECTED_TARGET.relayKey) fail('WORKER_SCOPE_MISMATCH');
  if (raw.mainPID !== 0 || raw.controlGroupEmpty !== true || raw.originalProcessExited !== true
    || raw.activeState !== 'inactive' || raw.subState !== 'dead' || raw.inflight !== 'NONE' || raw.journalPending !== 0) fail('WORKER_NOT_CONFIRMED_STOPPED');
  const observedAt = integer(raw.observedAt, 'WORKER_TIME_INVALID');
  const expiresAt = integer(raw.expiresAt, 'WORKER_TIME_INVALID');
  if (expiresAt <= observedAt || expiresAt - observedAt > MAX_FRESHNESS_MS) fail('WORKER_TIME_INVALID');
  const workerStop = { ...artifact(raw, 'WORKER_ARTIFACT_REQUIRED'),
    scope: { instanceId: scope.instanceId, service: scope.service, deviceId: scope.deviceId, relayKey: scope.relayKey },
    observedAt, expiresAt, mainPID: 0, controlGroupEmpty: true, originalProcessExited: true,
    activeState: 'inactive', subState: 'dead', inflight: 'NONE', journalPending: 0 };
  return { preservation, nativeDiagnosis, workerStop };
}
function fresh(spec, timestamp) {
  const { authorization: auth, evidence, snapshot } = spec;
  if (timestamp < auth.issuedAt || timestamp >= auth.expiresAt) fail('AUTHORIZATION_EXPIRED');
  if (snapshot.observedAt > timestamp || timestamp - snapshot.observedAt > MAX_FRESHNESS_MS) fail('SNAPSHOT_EXPIRED');
  if (evidence.preservation.observedAt > timestamp || timestamp - evidence.preservation.observedAt > MAX_FRESHNESS_MS) fail('PRESERVATION_EXPIRED');
  const stop = evidence.workerStop;
  if (timestamp < stop.observedAt || timestamp >= stop.expiresAt) fail('WORKER_EVIDENCE_EXPIRED');
}
function intentFor(snapshot) {
  const commandSha256 = checksum(snapshot.command);
  const receiptSha256 = checksum(snapshot.command.receipt);
  const bindingSha256 = checksum(snapshot.binding);
  const markerSha256 = checksum(snapshot.activeMarker);
  const fields = { target: { ...EXPECTED_TARGET }, commandSha256, receiptSha256, bindingSha256, markerSha256 };
  return { ...fields, intentSha256: checksum(fields) };
}
const safety = () => ({ originalStatus: 'UNKNOWN_NO_RETRY', physicalStateVerified: false,
  retryAllowed: false, requeueAuthorized: false, dispatchAuthorized: false });
function makePair(spec, recordedAt) {
  const ids = auditedReleaseIds(EXPECTED_TARGET.commandId, 4, 3);
  const intent = intentFor(spec.snapshot);
  const evidenceSha256 = checksum(spec.evidence);
  const common = { schemaVersion: 1, commandId: EXPECTED_TARGET.commandId, deviceId: EXPECTED_TARGET.deviceId,
    ...intent, recordedAt, ...safety() };
  return {
    reconciliation: { _id: ids.reconciliationId, kind: 'door-command-reconciliation', ...common,
      conclusion: 'STILL_UNKNOWN', nativeRelation: 'CORRELATED', snapshotObservedAt: spec.snapshot.observedAt,
      authorization: spec.authorization, evidence: spec.evidence, evidenceSha256 },
    release: { _id: ids.releaseId, kind: 'door-command-active-release', ...common,
      reconciliationId: ids.reconciliationId, releasedMarkerId: spec.snapshot.activeMarker._id,
      markerRemoved: true, authorizationReference: spec.authorization.reference, evidenceSha256 },
  };
}
// Pure helper shared by readiness: no live reads and no mutation. Its inputs
// must be obtained through the caller's trusted, complete database readers.
export function validateAuditedRelease(input = {}) {
  try {
    const { command, binding, reconciliation, release } = object(input, 'AUDIT_INPUT_INVALID');
    const projected = projectCommandForReconciliation(command);
    const snapshot = { observedAt: integer(object(reconciliation, 'AUDIT_MISSING').snapshotObservedAt, 'AUDIT_TIME_INVALID'),
      command: projected, binding: bindingProjection(binding, projected),
      activeMarker: { _id: activeMarkerId(projected.deviceId), kind: 'active', deviceId: projected.deviceId, commandId: projected.commandId } };
    const spec = { snapshot, authorization: authorizationProjection(reconciliation.authorization), evidence: evidenceProjection(reconciliation.evidence) };
    const at = integer(reconciliation.recordedAt, 'AUDIT_TIME_INVALID'); fresh(spec, at);
    const expected = makePair(spec, at);
    // Exact records also reject added/changed conclusions and misleading flags.
    if (!equal(reconciliation, expected.reconciliation) || !equal(release, expected.release)) fail('AUDIT_PAIR_MISMATCH');
    return Object.freeze({ ok: true, code: 'EXACT_AUDITED_RELEASE', ...auditedReleaseIds(projected.commandId, 4, 3),
      commandId: projected.commandId, originalStatus: 'UNKNOWN_NO_RETRY', physicalStateVerified: false, dispatchAuthorized: false });
  } catch (error) {
    return Object.freeze({ ok: false, code: maintenanceErrors.has(error) ? error.code : 'AUDIT_INVALID' });
  }
}

export async function releaseExactActiveMarker({ store, snapshot, authorization, evidence, now = Date.now } = {}) {
  if (!store || typeof store.transaction !== 'function' || typeof now !== 'function') fail('TRANSACTION_ADAPTER_REQUIRED');
  const spec = { snapshot: snapshotProjection(snapshot), authorization: authorizationProjection(authorization), evidence: evidenceProjection(evidence) };
  let previous = -1;
  const checkTime = () => {
    const timestamp = integer(now(), 'CLOCK_INVALID');
    if (timestamp < previous) fail('CLOCK_ROLLED_BACK'); previous = timestamp;
    fresh(spec, timestamp); return timestamp;
  };
  checkTime();
  const ids = auditedReleaseIds(EXPECTED_TARGET.commandId, 4, 3);
  try { return await store.transaction(async tx => {
    if (!tx || !['get', 'create', 'remove'].every(key => typeof tx[key] === 'function')) fail('TRANSACTION_POINTS_REQUIRED');
    checkTime();
    const existingReconciliation = await tx.get(RECONCILIATION_COLLECTIONS.reconciliations, ids.reconciliationId);
    const existingRelease = await tx.get(RECONCILIATION_COLLECTIONS.releases, ids.releaseId);
    const command = await tx.get(RECONCILIATION_COLLECTIONS.commands, EXPECTED_TARGET.commandId);
    const binding = await tx.get(RECONCILIATION_COLLECTIONS.devices, spec.snapshot.command.deviceDocId);
    if (!equal(projectCommandForReconciliation(command), spec.snapshot.command)) fail('COMMAND_CAS_MISMATCH');
    if (!equal(bindingProjection(binding, spec.snapshot.command), spec.snapshot.binding)) fail('BINDING_CAS_MISMATCH');
    const marker = await tx.get(RECONCILIATION_COLLECTIONS.commands, spec.snapshot.activeMarker._id);
    if (existingReconciliation || existingRelease) {
      const validated = validateAuditedRelease({ command, binding, reconciliation: existingReconciliation, release: existingRelease });
      if (!validated.ok) fail('EXISTING_AUDIT_CONFLICT');
      if (marker !== null) {
        object(marker, 'CURRENT_MARKER_INVALID');
        if (Object.keys(marker).length !== 4 || marker._id !== spec.snapshot.activeMarker._id || marker.kind !== 'active'
          || marker.deviceId !== EXPECTED_TARGET.deviceId || !/^[A-Za-z0-9_-]{1,128}$/.test(text(marker.commandId, 'CURRENT_MARKER_INVALID'))) fail('CURRENT_MARKER_INVALID');
        if (marker.commandId === EXPECTED_TARGET.commandId) fail('RELEASED_MARKER_REAPPEARED');
      }
      checkTime();
      return Object.freeze({ state: 'ALREADY_RELEASED', ...ids, commandId: EXPECTED_TARGET.commandId,
        currentMarkerPreserved: Boolean(marker), ...safety() });
    }
    if (!equal(markerProjection(marker), spec.snapshot.activeMarker)) fail('MARKER_CAS_MISMATCH');
    const recordedAt = checkTime();
    const pair = makePair(spec, recordedAt);
    await tx.create(RECONCILIATION_COLLECTIONS.reconciliations, ids.reconciliationId, pair.reconciliation);
    await tx.create(RECONCILIATION_COLLECTIONS.releases, ids.releaseId, pair.release);
    await tx.remove(RECONCILIATION_COLLECTIONS.commands, spec.snapshot.activeMarker._id);
    // Expiry/clock failure after awaited operations throws out the entire tx.
    checkTime();
    return Object.freeze({ state: 'RELEASED', ...ids, commandId: EXPECTED_TARGET.commandId, ...safety() });
  }); } catch (error) {
    if (maintenanceErrors.has(error)) throw error;
    fail('RECONCILIATION_TRANSACTION_FAILED');
  }
}
