import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal, types } from 'node:util';
import { activeMarkerId, EXPECTED_TARGET, RECONCILIATION_COLLECTIONS as C } from '../door-reconciliation/reconciliation.mjs';
import { reviewStoppedPrimary } from './primary-history.mjs';
import { assessDoorReadiness, safeData } from './readiness.mjs';

// Offline primitives only. No reader, store, authority or dispatch path is supplied here.
const unknown = 'UNKNOWN_NO_RETRY';
const kind = 'door-command-history-observation';
const safety = Object.freeze({ historicalOutcome: unknown, physicalStateVerified: false, retryAllowed: false,
  requeueAuthorized: false, dispatchAuthorized: false });
const errors = new WeakSet();
function requireThat(condition, code) {
  if (condition) return;
  const error = Object.assign(new Error(code), { code });
  errors.add(error);
  throw error;
}
const identifier = x => typeof x === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(x);
const reference = x => typeof x === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(x);
const sha256 = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const auditId = pin => 'history_observation_' + digest([pin.commandId, pin.revision]);

// Take a detached, canonical snapshot before the first await. Do not silently
// collapse undefined, hidden fields, non-finite numbers or sparse arrays.
function data(value) {
  requireThat(safeData(value), 'HISTORY_INPUT_INVALID');
  function copy(v) {
    if (v === null || typeof v === 'string' || typeof v === 'boolean' || Number.isSafeInteger(v)) return v;
    requireThat(typeof v === 'object', 'HISTORY_INPUT_INVALID');
    const keys = Object.keys(v);
    if (Array.isArray(v)) {
      requireThat(keys.length === v.length, 'HISTORY_INPUT_INVALID');
      return v.map(copy);
    }
    requireThat(keys.length === Object.getOwnPropertyNames(v).length, 'HISTORY_INPUT_INVALID');
    return Object.fromEntries(keys.sort().map(k => [k, copy(v[k])]));
  }
  return copy(value);
}

function checkStop(proof, target, floor) {
  // The worker's socket count alone says nothing about work at the gateway.
  // Require an independently archived exit observation for this exact path.
  const { scope, observedAt, expiresAt, gatewayExit } = proof;
  requireThat(Number.isSafeInteger(gatewayExit?.observedAt) && gatewayExit.observedAt >= floor
    && gatewayExit.observedAt <= observedAt && observedAt - gatewayExit.observedAt <= 30000
    && sha256(gatewayExit.evidenceSha256) && equal(proof, {
      scope: { instanceId: scope.instanceId, service: scope.service, deviceId: target.deviceId, relayKey: target.relayKey },
      observedAt, expiresAt, mainPID: 0, activeState: 'inactive', subState: 'dead',
      controlGroupEmpty: true, originalProcessExited: true, journalPending: 0, inflight: 'NONE',
      globalActiveCounts: { QUEUED: 0, CLAIMED: 0, EXECUTING: 0 }, relatedSockets: 0,
      gatewayExit: { devIndex: target.devIndex, doorNo: target.doorNo, action: 'ordinary-open',
        observedAt: gatewayExit.observedAt, evidenceSha256: gatewayExit.evidenceSha256,
        state: 'ALL_EXITED', inflightCount: 0 },
    }), 'GATEWAY_EXIT_UNCONFIRMED');
}

function confirmed(snapshot, pins, at) {
  requireThat(reviewStoppedPrimary(snapshot, pins, at).status === 'QUIESCENT', 'HISTORY_REVIEW_BLOCKED');
  const { before, gatewayAt, after } = snapshot.observation;
  requireThat(snapshot.commands.every(c => c._id === c.commandId)
    && identifier(snapshot.bindings[0]._id)
    && pins.every(({ commandId, revision, createdAt, archiveSha256, journal }, i) =>
      equal(pins[i], { commandId, revision, createdAt, archiveSha256, journal }))
    && new Set(snapshot.observation.rows.map(r => r.requests[0]._id)).size === 2, 'HISTORY_ORIGINALS_INVALID');
  checkStop(before, snapshot.target, Math.max(snapshot.releases[0].recordedAt, at - 300000));
  checkStop(after, snapshot.target, Math.max(gatewayAt, before.observedAt + 1, at - 300000));
  return { before, gatewayAt, after };
}

function checkAuthorization(auth, snapshot, pins, at) {
  const { actor, reference: ref, issuedAt, expiresAt } = auth;
  const { deviceId, relayKey, doorNo, expectedModel, bindingRevision, devIndex, registrationId } = snapshot.target;
  const target = { deviceId, relayKey, doorNo, expectedModel, bindingRevision, devIndex, registrationId,
    deviceDocId: snapshot.bindings[0]._id };
  requireThat(reference(actor) && reference(ref) && !/^R[67]$/i.test(ref)
    && ref !== snapshot.reconciliations[0].authorization.reference
    && equal(auth, { schemaVersion: 1, operation: 'OBSERVE_EXACT_HISTORICAL_UNKNOWNS',
      granted: true, preserveOriginal: true, dispatchAuthorized: false, actor, reference: ref,
      issuedAt, expiresAt, target, pins }), 'HISTORY_AUTHORIZATION_INVALID');
  requireThat(Number.isSafeInteger(issuedAt) && Number.isSafeInteger(expiresAt)
    && issuedAt > snapshot.releases[0].recordedAt && issuedAt <= snapshot.observation.before.gatewayExit.observedAt
    && issuedAt <= at && at < expiresAt && expiresAt - issuedAt <= 3600000, 'HISTORY_AUTHORIZATION_EXPIRED');
}

function makePair(snapshot, pins, authorization, recordedAt) {
  const proof = confirmed(snapshot, pins, recordedAt);
  checkAuthorization(authorization, snapshot, pins, recordedAt);
  const owner = snapshot.commands.find(c => c.commandId === EXPECTED_TARGET.commandId);
  const bindingSha256 = digest([snapshot.target, snapshot.bindings[0]]);
  const releaseSha256 = digest([owner, snapshot.reconciliations[0], snapshot.releases[0]]);
  const pairSha256 = digest(data({ authorization, proof, recordedAt, bindingSha256, releaseSha256 }));
  return pins.map(pin => ({
    _id: auditId(pin), kind, schemaVersion: 1, commandId: pin.commandId, deviceId: owner.deviceId,
    revision: pin.revision, archiveSha256: pin.archiveSha256, journalSha256: digest(pin.journal),
    executionRevisionPresent: pin.revision === 4, receiptPresent: pin.revision === 4,
    recordedAt, authorization, proof, bindingSha256, releaseSha256, pairSha256,
    conclusion: 'STILL_UNKNOWN', ...safety,
  }));
}

// A later observation must be new. Revalidate the historical authorization at
// its recording time and the live proofs at the caller's current time.
export function reviewAuditedHistory(snapshot, pins, at) {
  const scope = 'AUDITED_HISTORY_OBSERVATION';
  try {
    snapshot = data(snapshot);
    pins = data(pins);
    const current = confirmed(snapshot, pins, at);
    const audits = snapshot.historyAudits;
    requireThat(Array.isArray(audits) && audits.length === 2, 'HISTORY_PAIR_REQUIRED');
    const { proof, recordedAt, authorization } = audits[0];
    requireThat(Number.isSafeInteger(recordedAt) && recordedAt < current.before.gatewayExit.observedAt,
      'POST_AUDIT_OBSERVATION_REQUIRED');
    const original = { ...snapshot, observation: { rows: snapshot.observation.rows,
      before: proof.before, gatewayAt: proof.gatewayAt, after: proof.after } };
    const expected = makePair(original, pins, authorization, recordedAt);
    requireThat(expected.every(item => audits.some(row => equal(row, item))), 'HISTORY_PAIR_INVALID');
    return Object.freeze({ scope, status: 'QUIESCENT', currentPendingCount: 0, historicalUnknownCount: 3,
      observedHistoryCount: 2, ...safety });
  } catch (error) {
    return Object.freeze({ scope, status: 'BLOCKED',
      reason: errors.has(error) ? error.code : 'HISTORY_INVALID', ...safety });
  }
}

// Special read-only precheck for the independently audited incident. Never
// filter rows from the baseline query, and never accept a cached verdict.
export function assessAuditedDoorReadiness(snapshot, pins, at) {
  const baseline = assessDoorReadiness(snapshot);
  const observed = reviewAuditedHistory(snapshot, pins, at);
  const clear = observed.status === 'QUIESCENT'
    && equal(baseline.reasons, ['DEVICE_COMMAND_UNRESOLVED']);
  return Object.freeze({
    ...baseline, ...safety, scope: 'AUDITED_READ_ONLY_PRECHECK',
    status: clear ? 'READY' : 'BLOCKED',
    reasons: Object.freeze(clear ? [] : [...baseline.reasons, observed.reason || 'HISTORY_UNCONFIRMED']),
    ...(clear ? { currentPendingCount: observed.currentPendingCount,
      historicalUnknownCount: observed.historicalUnknownCount } : {}),
  });
}

// Point reads alone cannot detect extra audits or a newly queued command.
// The injected transaction must protect this complete range against phantoms.
async function compareOriginals(tx, snapshot, pins) {
  const { target, bindings, commands, reconciliations, releases, observation } = snapshot;
  const get = async (collection, id, expected) => {
    requireThat(equal(data(await tx.get(collection, id)), expected), 'HISTORY_SNAPSHOT_CHANGED');
  };
  const scope = data(await tx.readScope({ deviceId: target.deviceId, commandIds: pins.map(p => p.commandId) }));
  requireThat(equal(scope, {
    bindingIds: [bindings[0]._id], activeMarkerIds: [], historyAuditIds: [],
    reconciliationIds: [reconciliations[0]._id], releaseIds: [releases[0]._id],
    unknownIds: commands.filter(c => c.status === unknown).map(c => c.commandId).sort(),
    requestIds: observation.rows.map(row => row.requests[0]._id).sort(),
    globalActiveCounts: { QUEUED: 0, CLAIMED: 0, EXECUTING: 0 },
  }), 'HISTORY_SCOPE_CHANGED');
  await get(C.devices, bindings[0]._id, bindings[0]);
  await get(C.commands, activeMarkerId(target.deviceId), null);
  for (const pin of pins) await get(C.commands, auditId(pin), null);
  for (const doc of [...commands, ...reconciliations, ...releases]) await get(C.commands, doc._id, doc);
  for (const row of observation.rows) {
    await get(C.commands, row.requests[0]._id, row.requests[0]);
    await get('unlockRecords', row.commandId, row.unlockAudit);
  }
}

export async function appendHistoryObservations(options) {
  try {
    requireThat(options && typeof options === 'object' && !types.isProxy(options), 'HISTORY_OPTIONS_INVALID');
    const option = key => Object.getOwnPropertyDescriptor(options, key)?.value;
    const snapshot = data(option('snapshot')), pins = data(option('pins')), authorization = data(option('authorization'));
    const store = option('store'), now = Object.hasOwn(options, 'now') ? option('now') : Date.now;
    requireThat(typeof store?.transaction === 'function' && typeof store.observe === 'function'
      && typeof now === 'function', 'HISTORY_TRANSACTION_REQUIRED');
    requireThat(equal(snapshot.historyAudits, []), 'HISTORY_ALREADY_RECORDED');
    let last = 0;
    function time() {
      const at = now();
      requireThat(Number.isSafeInteger(at) && at >= last, 'HISTORY_CLOCK_INVALID');
      checkAuthorization(authorization, snapshot, pins, at);
      requireThat(at < snapshot.observation.before.expiresAt && at < snapshot.observation.after.expiresAt,
        'HISTORY_PROOF_EXPIRED');
      return last = at;
    }
    confirmed(snapshot, pins, time());
    const journals = pins.map(({ commandId, journal }) => ({ commandId, journal }));
    let committed;
    const result = await store.transaction(async tx => {
      requireThat(typeof tx?.get === 'function' && typeof tx.readScope === 'function'
        && typeof tx.create === 'function', 'HISTORY_TRANSACTION_REQUIRED');
      const observe = async phase => {
        const start = time();
        const live = data(await store.observe(phase));
        requireThat(equal(live.journals, journals) && live.proof.observedAt > snapshot.observation.after.observedAt
          && live.proof.gatewayExit.observedAt >= start, 'HISTORY_RECHECK_INVALID');
        confirmed({ ...snapshot, observation: { ...snapshot.observation, after: live.proof } }, pins, time());
        return live.proof;
      };
      const first = await observe('BEGIN');
      await compareOriginals(tx, snapshot, pins);
      const recordedAt = time();
      const pair = makePair(snapshot, pins, authorization, recordedAt);
      for (const row of pair) {
        const ack = data(await tx.create(C.commands, row._id, data(row)));
        requireThat(equal(ack, { created: true, _id: row._id }), 'HISTORY_CREATE_UNCONFIRMED');
        time();
      }
      const final = await observe('BEFORE_COMMIT'), end = time();
      requireThat(final.gatewayExit.observedAt > first.observedAt && end < Math.min(first.expiresAt, final.expiresAt)
        && end - snapshot.observation.before.gatewayExit.observedAt <= 300000,
        'HISTORY_RECHECK_INVALID');
      committed = Object.freeze({ state: 'RECORDED', observedHistoryCount: 2, ...safety });
      return committed;
    });
    requireThat(committed && equal(data(result), committed), 'HISTORY_COMMIT_UNCONFIRMED');
    return committed;
  } catch (error) {
    if (errors.has(error)) throw error;
    requireThat(false, 'HISTORY_TRANSACTION_FAILED');
  }
}
