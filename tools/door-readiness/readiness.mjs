import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { auditedReleaseIds, validateAuditedRelease } from '../door-reconciliation/reconciliation.mjs';

const bindingFields = ['deviceId', 'relayKey', 'doorNo', 'expectedModel', 'bindingRevision'];
const pendingStates = ['QUEUED', 'CLAIMED', 'EXECUTING', 'UNKNOWN_NO_RETRY'];
const terminalStates = ['COMMAND_ACCEPTED', 'DEVICE_REJECTED', 'REPLAY_REJECTED', 'INVALID_COMMAND', 'EXPIRED', 'INVALIDATED'];
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const gatewayIndex = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const revision = value => (Number.isSafeInteger(value) && value >= 0) || identifier(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sameBinding = (left, right) => bindingFields.every(field => left[field] === right[field]);

export function safeData(value, seen = new Set(), depth = 0) {
  if (depth > 32) return false;
  if (value === null || ['undefined', 'string', 'boolean', 'number'].includes(typeof value)) return true;
  if (typeof value !== 'object' || types.isProxy(value) || seen.has(value)) return false;
  const array = Array.isArray(value);
  if (![array ? Array.prototype : Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  seen.add(value);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  if (keys.some(key => typeof key !== 'string' || !Object.hasOwn(descriptors[key], 'value'))) return false;
  if (array && (keys.length !== value.length + 1
    || keys.some(key => key !== 'length' && !/^(0|[1-9]\d*)$/.test(key)))) return false;
  const valid = keys.every(key => safeData(descriptors[key].value, seen, depth + 1));
  seen.delete(value);
  return valid;
}

function validTarget(target) {
  return safeData(target) && object(target) && identifier(target.deviceId) && identifier(target.relayKey)
    && Number.isSafeInteger(target.doorNo) && target.doorNo >= 1 && target.doorNo <= 65535
    && typeof target.expectedModel === 'string' && /^[A-Za-z0-9_.()-]{1,64}$/.test(target.expectedModel)
    && revision(target.bindingRevision) && gatewayIndex(target.devIndex)
    && (target.registrationId === undefined || identifier(target.registrationId));
}

function result(reasons, target, gatewayChecked = false) {
  if (!safeData(target)) target = undefined;
  return Object.freeze({ status: reasons.length ? 'BLOCKED' : 'READY',
    scope: 'READ_ONLY_PRECHECK', dispatchAuthorized: false, physicalStateVerified: false,
    retryAllowed: false, reasons: Object.freeze([...new Set(reasons)]),
    registrationIdCheck: target?.registrationId === undefined ? 'NOT_CHECKED' : gatewayChecked ? 'MATCHED' : 'UNCONFIRMED',
    gatewayModelCheck: gatewayChecked ? 'MATCHED' : 'UNCONFIRMED',
    ...(identifier(target?.deviceId) ? { deviceId: target.deviceId } : {}) });
}

function businessConfirmed(value) {
  return !['errorCode', 'errorMsg', 'errorMessage', 'error'].some(field => Object.hasOwn(value, field))
    && (!Object.hasOwn(value, 'statusCode') || [1, '1'].includes(value.statusCode))
    && (!Object.hasOwn(value, 'subStatusCode') || value.subStatusCode === 'ok')
    && (!Object.hasOwn(value, 'statusString') || value.statusString === 'OK')
    && (!Object.hasOwn(value, 'responseStatusStrg') || value.responseStatusStrg === 'OK')
    && (!Object.hasOwn(value, 'responseStatus') || value.responseStatus === true)
    && (!Object.hasOwn(value, 'progress') || value.progress === 100);
}

function gatewayEvidence(value, target) {
  const search = value?.SearchResult;
  if (!object(value) || !businessConfirmed(value) || !object(search) || !businessConfirmed(search)
    || !Array.isArray(search.MatchList) || !search.MatchList.length) return false;
  const count = value => typeof value === 'number' ? value
    : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  const total = count(search.totalMatches), returned = count(search.numOfMatches);
  if (!Number.isSafeInteger(total) || total > 20 || total !== search.MatchList.length || returned !== total) return false;
  const devices = search.MatchList.map(row => row?.Device);
  if (devices.some(device => !object(device) || !businessConfirmed(device) || !gatewayIndex(device.devIndex))) return false;
  const matches = devices.filter(device => device.devIndex === target.devIndex);
  if (matches.length !== 1 || matches[0].devStatus !== 'online' || matches[0].activeStatus !== true
    || matches[0].devMode !== target.expectedModel || matches[0].protocolType !== 'ehomeV5') return false;
  if (target.registrationId !== undefined) {
    const registered = devices.filter(device => device.EhomeParams?.EhomeID === target.registrationId);
    if (registered.length !== 1 || registered[0].devIndex !== target.devIndex) return false;
  }
  return true;
}

function auditedUnknowns(snapshot, reasons) {
  const released = new Set();
  const { reconciliations, releases, bindings, activeMarkers, commands } = snapshot;
  if (reconciliations === undefined && releases === undefined) return released;
  if (!Array.isArray(reconciliations) || !Array.isArray(releases)) {
    reasons.push('AUDITED_RELEASE_UNCONFIRMED');
    return released;
  }
  const usedReconciliations = new Set(), usedReleases = new Set();
  for (const command of Array.isArray(commands) ? commands : []) {
    if (!object(command) || command.status !== 'UNKNOWN_NO_RETRY') continue;
    let ids;
    try { ids = auditedReleaseIds(command.commandId, command.revision, command.executionRevision); }
    catch { continue; }
    const reconciled = reconciliations.filter(record => record?._id === ids.reconciliationId);
    const removed = releases.filter(record => record?._id === ids.releaseId);
    if (!reconciled.length && !removed.length) continue;
    if (reconciled.length !== 1 || removed.length !== 1 || !Array.isArray(bindings) || bindings.length !== 1
      || !Array.isArray(activeMarkers) || activeMarkers.length !== 0
      || commands.filter(row => row?.commandId === command.commandId).length !== 1
      || !validateAuditedRelease({ command, binding: bindings[0], reconciliation: reconciled[0], release: removed[0] }).ok) {
      reasons.push('AUDITED_RELEASE_UNCONFIRMED');
      continue;
    }
    usedReconciliations.add(reconciled[0]);
    usedReleases.add(removed[0]);
    released.add(command.commandId);
  }
  // Readers must return the complete, unique incident records. An extra,
  // duplicate or unrelated record cannot be silently ignored as an exemption.
  if (usedReconciliations.size !== reconciliations.length || usedReleases.size !== releases.length) {
    reasons.push('AUDITED_RELEASE_UNCONFIRMED');
    released.clear();
  }
  return released;
}

/** Evaluate normalized snapshots. A READY snapshot never authorizes a door command. */
export function assessDoorReadiness(snapshot) {
  if (!safeData(snapshot)) return result(['SNAPSHOT_INVALID']);
  const reasons = [];
  const target = snapshot?.target;
  if (!validTarget(target)) return result(['TARGET_INVALID'], target);
  const { bindings, gatewaySearch, activeMarkers, commands, journalPending } = snapshot;
  if (!Array.isArray(bindings) || bindings.length !== 1 || !object(bindings[0])
    || !sameBinding(bindings[0], target) || bindings[0].devIndex !== target.devIndex
    || bindings[0].enabled === false || bindings[0].disabled === true) reasons.push('BINDING_UNCONFIRMED');
  const gatewayConfirmed = gatewayEvidence(gatewaySearch, target);
  if (!gatewayConfirmed) reasons.push('GATEWAY_UNCONFIRMED');
  const releasedUnknowns = auditedUnknowns(snapshot, reasons);

  const markerId = `active_${createHash('sha256').update(target.deviceId).digest('hex')}`;
  let marker;
  if (!Array.isArray(activeMarkers) || activeMarkers.length > 1) reasons.push('ACTIVE_MARKER_UNCONFIRMED');
  else if (activeMarkers.length === 1) {
    marker = activeMarkers[0];
    if (!object(marker) || marker._id !== markerId || marker.kind !== 'active'
      || marker.deviceId !== target.deviceId || !identifier(marker.commandId)) reasons.push('ACTIVE_MARKER_MISMATCH');
  }
  if (!Array.isArray(commands)) reasons.push('COMMAND_READ_UNCONFIRMED');
  else {
    const ids = new Set();
    for (const command of commands) {
      if (!object(command) || command.kind !== 'command' || !identifier(command.commandId)
        || !sameBinding(command, target) || (command.devIndex !== undefined && command.devIndex !== target.devIndex)
        || !Number.isSafeInteger(command.revision) || command.revision < 1) {
        reasons.push('COMMAND_MISMATCH');
        continue;
      }
      if (ids.has(command.commandId)) reasons.push('COMMAND_DUPLICATE');
      ids.add(command.commandId);
      if (pendingStates.includes(command.status)) {
        if (!(command.status === 'UNKNOWN_NO_RETRY' && releasedUnknowns.has(command.commandId))) reasons.push('DEVICE_COMMAND_UNRESOLVED');
      } else if (!terminalStates.includes(command.status)) reasons.push('COMMAND_STATUS_UNCONFIRMED');
    }
    if (marker && commands.filter(command => command?.commandId === marker.commandId).length !== 1) reasons.push('ACTIVE_COMMAND_UNCONFIRMED');
  }
  if (!Array.isArray(journalPending)) reasons.push('JOURNAL_READ_UNCONFIRMED');
  else if (journalPending.length) reasons.push('JOURNAL_PENDING');
  return result(reasons, target, gatewayConfirmed);
}

/**
 * The reader adapter owns authentication and normalized projections. It exposes
 * only the five baseline reads below and an optional pair of audit reads.
 * readCommands must include the referenced marker
 * command, plus every unresolved command for this device, even without a marker.
 * This module imports no SDK and creates no executable or network connection.
 */
export async function readDoorReadiness(options = {}) {
  if (!object(options) || types.isProxy(options)) return result(['READERS_INVALID']);
  const suppliedTarget = Object.getOwnPropertyDescriptor(options, 'target')?.value;
  if (!validTarget(suppliedTarget)) return result(['TARGET_INVALID'], suppliedTarget);
  const target = Object.freeze({ ...suppliedTarget });
  const readers = Object.getOwnPropertyDescriptor(options, 'readers')?.value;
  const expectedReaders = ['readBindings', 'readGatewayDevices', 'readActiveMarkers', 'readCommands', 'readJournalPending'];
  if (!object(readers) || types.isProxy(readers)) return result(['READERS_INVALID'], target);
  const methods = expectedReaders.map(name => Object.getOwnPropertyDescriptor(readers, name)?.value);
  if (methods.some(method => typeof method !== 'function')) {
    return result(['READERS_INVALID'], target);
  }
  const auditNames = ['readReconciliations', 'readReleases'];
  const auditDescriptors = auditNames.map(name => Object.getOwnPropertyDescriptor(readers, name));
  const auditEnabled = auditDescriptors.some(descriptor => descriptor !== undefined);
  if (auditEnabled && auditDescriptors.some(descriptor => typeof descriptor?.value !== 'function')) {
    return result(['AUDIT_READERS_INVALID'], target);
  }
  const read = (name, query) => Reflect.apply(methods[expectedReaders.indexOf(name)], readers, [query]);
  const deviceId = target.deviceId;
  const markerId = `active_${createHash('sha256').update(deviceId).digest('hex')}`;
  let stage = 'BINDING';
  try {
    const bindings = await read('readBindings', { deviceId });
    stage = 'GATEWAY';
    const gatewaySearch = await read('readGatewayDevices', { devIndex: target.devIndex,
      ...(target.registrationId === undefined ? {} : { registrationId: target.registrationId }) });
    stage = 'ACTIVE_MARKER';
    const activeMarkers = await read('readActiveMarkers', { deviceId, markerId });
    if (!safeData(activeMarkers) || !Array.isArray(activeMarkers) || activeMarkers.length > 1) return result(['ACTIVE_MARKER_UNCONFIRMED'], target);
    stage = 'COMMAND';
    const commands = await read('readCommands', { deviceId,
      markerCommandId: activeMarkers[0]?.commandId ?? null, unresolvedStatuses: [...pendingStates] });
    stage = 'JOURNAL';
    const journalPending = await read('readJournalPending', { relayKey: target.relayKey });
    let reconciliations, releases;
    if (auditEnabled) {
      stage = 'RECONCILIATION';
      reconciliations = await Reflect.apply(auditDescriptors[0].value, readers, [{ deviceId }]);
      stage = 'RELEASE';
      releases = await Reflect.apply(auditDescriptors[1].value, readers, [{ deviceId }]);
    }
    return assessDoorReadiness({ target, bindings, gatewaySearch, activeMarkers, commands, journalPending,
      ...(auditEnabled ? { reconciliations, releases } : {}) });
  } catch {
    return result([`${stage}_READ_FAILED`], target);
  }
}
