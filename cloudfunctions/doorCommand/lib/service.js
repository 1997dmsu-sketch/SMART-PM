'use strict';
const { randomUUID } = require('node:crypto');
const { types } = require('node:util');
const { fail, id, input, wxIdentity, relayIdentity, validRelay, safeDoorCode, sha256 } = require('./context');
const { authorizeAccess } = require('./access-policy');
const COLLECTIONS = Object.freeze({ commands: 'door_commands', relays: 'door_relays', config: 'door_command_config', devices: 'devices', users: 'users', audit: 'unlockRecords' });
const OUTCOMES = Object.freeze(['COMMAND_ACCEPTED', 'DEVICE_REJECTED', 'UNKNOWN_NO_RETRY', 'REPLAY_REJECTED', 'INVALID_COMMAND']);
const ACTIVE = new Set(['QUEUED', 'CLAIMED', 'EXECUTING']);
const JOB_FIELDS = Object.freeze(['commandId', 'deviceId', 'relayKey', 'doorNo', 'expectedModel', 'bindingRevision', 'action', 'expiresAt']);
const BINDING = ['deviceId', 'relayKey', 'doorNo', 'expectedModel', 'bindingRevision'];
const PILOT_FIELDS = ['deviceId', 'relayKey', 'doorNo', 'bindingRevision', 'userDocId', 'openid', 'appId', 'startsAt', 'endsAt'];
function plain(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && !types.isProxy(value)
    && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).every(key => typeof key === 'string' && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'));
}
function primaryPilot(value, scope, timestamp) {
  if (!value || !Object.hasOwn(value, 'primaryPilot')) return null;
  const descriptor = Object.getOwnPropertyDescriptor(value, 'primaryPilot');
  if (!Object.hasOwn(descriptor, 'value')) fail('CONFIGURATION_INVALID');
  const pilot = descriptor.value;
  if (!plain(pilot)) fail('CONFIGURATION_INVALID');
  // A valid distinct relay/device remains outside the narrowed trial scope,
  // including when that other relay is observed after this window expires.
  if (id(pilot.relayKey) && scope.relayKey !== pilot.relayKey
    && (scope.deviceId === undefined || id(pilot.deviceId) && scope.deviceId !== pilot.deviceId)) return null;
  if (Reflect.ownKeys(pilot).length !== PILOT_FIELDS.length || !PILOT_FIELDS.every(key => Object.hasOwn(pilot, key))
    || !['deviceId', 'relayKey', 'userDocId', 'openid', 'appId'].every(key => id(pilot[key]))
    || !Number.isSafeInteger(pilot.doorNo) || pilot.doorNo < 1 || pilot.doorNo > 65535 || !revision(pilot.bindingRevision)
    || !Number.isSafeInteger(pilot.startsAt) || pilot.startsAt < 0 || !Number.isSafeInteger(pilot.endsAt)
    || pilot.endsAt <= pilot.startsAt || pilot.endsAt - pilot.startsAt > 1800000) fail('CONFIGURATION_INVALID');
  if (timestamp < pilot.startsAt || timestamp >= pilot.endsAt) fail('EXECUTION_DISABLED');
  const fields = Object.fromEntries(PILOT_FIELDS.map(key => [key, pilot[key]]));
  const pilotId = `primary_pilot_${sha256(JSON.stringify(fields))}`;
  return Object.freeze({ ...fields, pilotId });
}
function pilotIdentity(command, pilot) {
  return command.primaryPilotId === pilot.pilotId && command.deviceId === pilot.deviceId && command.relayKey === pilot.relayKey
    && command.doorNo === pilot.doorNo && command.bindingRevision === pilot.bindingRevision
    && command.userDocId === pilot.userDocId && command.openid === pilot.openid && command.appId === pilot.appId
    && Number.isSafeInteger(command.createdAt) && command.createdAt >= pilot.startsAt && command.createdAt < pilot.endsAt;
}
const pilotCommand = (command, pilot) => pilotIdentity(command, pilot)
  && Number.isSafeInteger(command.expiresAt) && command.expiresAt <= pilot.endsAt;
function pilotMarker(pilot, commandId) {
  return { kind: 'primary-pilot', pilotId: pilot.pilotId, deviceId: pilot.deviceId, relayKey: pilot.relayKey, commandId };
}
function exactRecord(value, expected, documentId) {
  if (!plain(value) || Object.hasOwn(value, '_id') && value._id !== documentId) return false;
  const keys = Reflect.ownKeys(value).filter(key => key !== '_id');
  return keys.length === Object.keys(expected).length && keys.every(key => Object.hasOwn(expected, key) && value[key] === expected[key]);
}
function revision(value) { return (Number.isSafeInteger(value) && value >= 0) || id(value); }
function binding(device) {
  if (!device || !id(device._id) || !id(device.deviceId) || device.platform !== 'hikvision' || device.type !== 'main' || device.houseId !== 'public'
    || !id(device.relayKey) || !Number.isSafeInteger(device.doorNo) || device.doorNo < 1 || device.doorNo > 65535
    || typeof device.expectedModel !== 'string' || !/^[A-Za-z0-9_.()-]{1,64}$/.test(device.expectedModel) || !revision(device.bindingRevision)) fail('DEVICE_BINDING_INVALID');
  return Object.fromEntries(BINDING.map(key => [key, device[key]]));
}
function sameBinding(left, right) { return BINDING.every(key => left[key] === right[key]); }
function displayName(device) {
  const value = device && device.deviceName;
  return typeof value === 'string' && value.length > 0 && value.length <= 80 && value.trim()
    && !/[\x00-\x1f\x7f]/.test(value) ? value : '门禁';
}
function config(value) {
  if (!value || value.enabled !== true || value.dispatchEnabled !== true) fail('EXECUTION_DISABLED');
  if (!Number.isSafeInteger(value.revision) || value.revision < 0) fail('CONFIGURATION_INVALID');
  const ttlMs = value.ttlMs === undefined ? 15000 : value.ttlMs;
  const claimTtlMs = value.claimTtlMs === undefined ? Math.min(15000, ttlMs) : value.claimTtlMs;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > 60000 || !Number.isSafeInteger(claimTtlMs) || claimTtlMs < 1000 || claimTtlMs > ttlMs) fail('CONFIGURATION_INVALID');
  return { revision: value.revision, ttlMs, claimTtlMs };
}
function allowed(user, openid, device) {
  return Boolean(user && id(user._id) && user._openid === openid && user.disabled !== true && user.enabled !== false
    && device && device.disabled !== true && device.enabled !== false);
}
function jobView(command) { return Object.freeze(Object.fromEntries(JOB_FIELDS.map(key => [key, command[key]]))); }
function safe(command) {
  return { commandId: command.commandId, status: command.status, expiresAt: command.expiresAt,
    physicalStateVerified: false, retryAllowed: false };
}
function receipt(event) {
  if (!OUTCOMES.includes(event.outcome)) fail('INVALID_OUTCOME');
  const result = { outcome: event.outcome };
  if (Object.hasOwn(event, 'httpStatus')) {
    if (!Number.isSafeInteger(event.httpStatus) || event.httpStatus < 100 || event.httpStatus > 599) fail('INVALID_OUTCOME');
    result.httpStatus = event.httpStatus;
  }
  if (Object.hasOwn(event, 'deviceStatusCode')) {
    if (!Number.isSafeInteger(event.deviceStatusCode) || event.deviceStatusCode < 0 || event.deviceStatusCode > 9999) fail('INVALID_OUTCOME');
    result.deviceStatusCode = event.deviceStatusCode;
  }
  if (Object.hasOwn(event, 'subStatusCode')) {
    if (typeof event.subStatusCode !== 'string' || event.subStatusCode.length > 128 || /[\x00-\x1f\x7f]/.test(event.subStatusCode)) fail('INVALID_OUTCOME');
    result.subStatusCode = event.subStatusCode;
  }
  if (event.outcome === 'COMMAND_ACCEPTED' && (!(result.httpStatus >= 200 && result.httpStatus < 300)
    || result.deviceStatusCode !== 1 || result.subStatusCode !== 'ok')) fail('INVALID_OUTCOME');
  return result;
}
function sameReceipt(left, right) {
  return plain(left) && Reflect.ownKeys(left).length === Reflect.ownKeys(right).length
    && Object.keys(right).every(key => Object.hasOwn(left, key) && left[key] === right[key]);
}
const activeId = deviceId => 'active_' + sha256(deviceId);
function ownsSlot(slot, command) {
  return id(command.commandId) && id(command.deviceId) && command.kind === 'command'
    && command._id === command.commandId && command.action === 'ordinary-open'
    && exactRecord(slot, { kind: 'active', deviceId: command.deviceId, commandId: command.commandId }, activeId(command.deviceId));
}
function assertActivePhase(command) {
  const queued = command.status === 'QUEUED';
  const executing = command.status === 'EXECUTING';
  if (command.kind !== 'command' || command.action !== 'ordinary-open' || command._id !== command.commandId
    || !id(command.commandId) || !id(command.deviceId) || !ACTIVE.has(command.status)
    || command.revision !== (queued ? 1 : executing ? 3 : 2)
    || !Number.isSafeInteger(command.createdAt) || command.createdAt < 0
    || !Number.isSafeInteger(command.updatedAt) || command.updatedAt < command.createdAt
    || !Number.isSafeInteger(command.expiresAt) || command.expiresAt <= command.updatedAt
    || ['receipt', 'lateReceipt', 'expiryRecorded'].some(key => Object.hasOwn(command, key))
    || (queued ? Object.hasOwn(command, 'claimId') || Object.hasOwn(command, 'claimExpiresAt')
      : !id(command.claimId) || !Number.isSafeInteger(command.claimExpiresAt)
        || command.claimExpiresAt <= command.updatedAt || command.claimExpiresAt > command.expiresAt)
    || (executing ? command.executionRevision !== command.revision : Object.hasOwn(command, 'executionRevision'))) fail('COMMAND_STATE_INVALID');
}
// Only a completed, internally consistent result or a command terminated
// before begin can give up its slot. Unknown outcomes retain the interlock.
function closed(command) {
  if (!Number.isSafeInteger(command.createdAt) || command.createdAt < 0
    || !Number.isSafeInteger(command.expiresAt) || command.expiresAt <= command.createdAt
    || !Number.isSafeInteger(command.updatedAt) || command.updatedAt < command.createdAt) return false;
  const unclaimed = !Object.hasOwn(command, 'claimId') && !Object.hasOwn(command, 'claimExpiresAt');
  const claimed = id(command.claimId) && Number.isSafeInteger(command.claimExpiresAt)
    && command.claimExpiresAt > command.createdAt && command.claimExpiresAt <= command.expiresAt;
  if (command.status === 'EXPIRED' || command.status === 'INVALIDATED') {
    return !['receipt', 'executionRevision', 'lateReceipt'].some(k => Object.hasOwn(command, k))
      && (command.status === 'EXPIRED' ? command.expiryRecorded === true && command.revision === 2 && unclaimed
        && command.updatedAt >= command.expiresAt
        : !Object.hasOwn(command, 'expiryRecorded') && (command.revision === 2 && unclaimed || command.revision === 3 && claimed));
  }
  const r = command.receipt;
  if (!claimed || !plain(r) || r.outcome !== command.status || command.executionRevision !== 3
    || command.lateReceipt !== (command.updatedAt >= command.claimExpiresAt)
    || (Object.hasOwn(command, 'expiryRecorded')
      ? command.expiryRecorded !== true || !command.lateReceipt || command.revision !== 5
      : command.revision !== 4)) return false;
  if (r.outcome === 'INVALID_COMMAND') return sameReceipt(r, { outcome: 'INVALID_COMMAND' });
  if (!sameReceipt(r, { outcome: command.status, httpStatus: r.httpStatus, deviceStatusCode: r.deviceStatusCode, subStatusCode: r.subStatusCode })) return false;
  if (r.outcome === 'COMMAND_ACCEPTED') return Number.isSafeInteger(r.httpStatus) && r.httpStatus >= 200 && r.httpStatus < 300
    && r.deviceStatusCode === 1 && r.subStatusCode === 'ok';
  if (r.outcome !== 'DEVICE_REJECTED') return false;
  if (r.httpStatus === 403) return r.deviceStatusCode === 3 && r.subStatusCode === 'theDeviceIsOffline';
  return Number.isSafeInteger(r.httpStatus) && r.httpStatus >= 200 && r.httpStatus < 300
    && Number.isSafeInteger(r.deviceStatusCode) && r.deviceStatusCode > 0 && r.deviceStatusCode <= 7
    && typeof r.subStatusCode === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(r.subStatusCode) && r.subStatusCode !== 'ok'
    && (r.deviceStatusCode !== 1 || r.subStatusCode === 'riskPassword');
}

function createDoorService({ store, now = Date.now, randomId = randomUUID } = {}) {
  if (!store || !['get', 'find', 'transaction'].every(key => typeof store[key] === 'function')) throw Error('INVALID_DOOR_STORE');
  function time() { const value = now(); if (!Number.isSafeInteger(value) || value < 0) fail('CLOCK_UNAVAILABLE'); return value; }
  function newId() { const value = randomId(); if (!id(value)) fail('COMMAND_ID_UNAVAILABLE'); return value; }
  async function unique(collection, filter, code) {
    const rows = await store.find(collection, filter, 2);
    if (rows.length !== 1 || !id(rows[0]._id)) fail(code);
    return rows[0];
  }
  async function observe(deviceId, openid, appId) {
    const device = await unique(COLLECTIONS.devices, { deviceId }, 'DEVICE_NOT_UNIQUE');
    const user = await unique(COLLECTIONS.users, { _openid: openid }, 'USER_NOT_UNIQUE');
    binding(device);
    if (!id(appId) || user.wechatAppId !== appId || !allowed(user, openid, device)) fail('PERMISSION_DENIED');
    let accessGrant;
    try { accessGrant = await authorizeAccess({ store, user, device, now: time() }); }
    catch { fail('PERMISSION_DENIED'); }
    return { device, user, accessGrant };
  }
  async function audit(tx, command) {
    const statuses = { QUEUED: 'queued', CLAIMED: 'claimed', EXECUTING: 'executing', COMMAND_ACCEPTED: 'command_accepted', DEVICE_REJECTED: 'device_rejected',
      UNKNOWN_NO_RETRY: 'unknown_no_retry', EXPIRED: 'expired', INVALIDATED: 'invalidated', REPLAY_REJECTED: 'replay_rejected', INVALID_COMMAND: 'invalid_command' };
    await tx.put(COLLECTIONS.audit, command.commandId, { _openid: command.openid, deviceId: command.deviceId, deviceName: command.deviceName, platform: 'hikvision', method: 'remote', source: 'miniprogram',
      requestId: command.commandId, commandId: command.commandId, status: statuses[command.status],
      success: command.status === 'COMMAND_ACCEPTED' ? true : (ACTIVE.has(command.status) || command.status === 'UNKNOWN_NO_RETRY') ? null : false,
      physicalStateVerified: false, createdAt: command.createdAt, updatedAt: time() });
  }
  async function requireSlot(tx, command) {
    if (!ownsSlot(await tx.get(COLLECTIONS.commands, activeId(command.deviceId)), command)) fail('COMMAND_STATE_INVALID');
  }
  async function save(tx, command, replacing = false) {
    const release = !replacing && closed(command);
    const slotId = release && activeId(command.deviceId);
    const slot = release && await tx.get(COLLECTIONS.commands, slotId);
    // A valid late receipt may still update its own history. It must never
    // remove a newer marker, a request id, or the single-use pilot marker.
    if (slot && slot.commandId === command.commandId && !ownsSlot(slot, command)) fail('COMMAND_STATE_INVALID');
    await tx.put(COLLECTIONS.commands, command.commandId, command);
    await audit(tx, command);
    if (slot && ownsSlot(slot, command)) await tx.removeActive(slotId);
  }
  async function expire(tx, command, timestamp, replacing = false) {
    if (!ACTIVE.has(command.status)) return command;
    assertActivePhase(command);
    if (timestamp < command.updatedAt) fail('COMMAND_EXPIRED');
    if (timestamp >= command.expiresAt || (command.status !== 'QUEUED' && timestamp >= command.claimExpiresAt)) {
      command = { ...command, status: command.status === 'QUEUED' ? 'EXPIRED' : 'UNKNOWN_NO_RETRY', revision: command.revision + 1,
        expiryRecorded: true, updatedAt: timestamp };
      await save(tx, command, replacing);
    }
    return command;
  }
  function commandPilot(document, command, timestamp, unissued = false) {
    const pilot = primaryPilot(document, command, timestamp);
    if (pilot ? !(unissued ? pilotIdentity(command, pilot) : pilotCommand(command, pilot))
      : Object.hasOwn(command, 'primaryPilotId')) fail('CONFIGURATION_CHANGED');
    return pilot;
  }
  async function trialAndActive(tx, command, pilot) {
    const trial = await tx.get(COLLECTIONS.commands, pilot.pilotId);
    if (!exactRecord(trial, pilotMarker(pilot, command.commandId), pilot.pilotId)) fail('COMMAND_STATE_INVALID');
    await requireSlot(tx, command);
  }
  async function genericClaimScope(tx, command, relayKey) {
    const document = await tx.get(COLLECTIONS.config, 'main'); config(document);
    if (primaryPilot(document, { relayKey, ...(command ? { deviceId: command.deviceId } : {}) }, time())
      || command && Object.hasOwn(command, 'primaryPilotId')) fail('CONFIGURATION_CHANGED');
  }
  async function verifyCurrent(tx, command, observed, event, unissued = false) {
    const document = await tx.get(COLLECTIONS.config, 'main');
    const cfg = config(document);
    commandPilot(document, command, time(), unissued);
    if (cfg.revision !== command.configRevision) fail('CONFIGURATION_CHANGED');
    const device = await tx.get(COLLECTIONS.devices, command.deviceDocId);
    if (!observed) fail('AUTHORIZATION_UNVERIFIED');
    if (observed.device._id !== command.deviceDocId || observed.user._id !== command.userDocId
      || !sameBinding(binding(device), command)) fail('BINDING_CHANGED');
    const user = await tx.get(COLLECTIONS.users, command.userDocId);
    if (!id(command.appId) || user?.wechatAppId !== command.appId || !allowed(user, command.openid, device)) fail('PERMISSION_DENIED');
    // No grandfathered public/admin/legacy-house grant: queued commands must
    // bind the same current lease, contract, room and target at every phase.
    if (!command.accessGrant) fail('PERMISSION_DENIED');
    try { await authorizeAccess({ store: tx, user, device, now: time(), expected: command.accessGrant }); }
    catch { fail('PERMISSION_DENIED'); }
    if (time() < command.accessGrant.validFrom || time() >= command.accessGrant.validTo) fail('PERMISSION_DENIED');
    const registry = await tx.get(COLLECTIONS.relays, command.relayKey);
    if (event) relayIdentity(event, registry);
    if (!validRelay(registry, command.relayKey) || registry.credentialRevision !== command.relayCredentialRevision
      || !registry.deviceIds.includes(command.deviceId)) fail('RELAY_REVOKED');
    return cfg;
  }
  async function request(event, identity) {
    const document = await store.get(COLLECTIONS.config, 'main');
    const cfg = config(document);
    const observed = await observe(event.deviceId, identity.openid, identity.appId);
    const target = binding(observed.device);
    const relay = await store.get(COLLECTIONS.relays, target.relayKey);
    if (!validRelay(relay, target.relayKey) || !relay.deviceIds.includes(target.deviceId)) fail('RELAY_UNAVAILABLE');
    const timestamp = time(); const commandId = newId();
    const pilot = primaryPilot(document, target, timestamp);
    const proposed = { kind: 'command', commandId, ...target, action: 'ordinary-open',
      accessGrant: observed.accessGrant, expiresAt: Math.min(timestamp + cfg.ttlMs, observed.accessGrant.validTo),
      deviceName: displayName(observed.device),
      openid: identity.openid, appId: identity.appId, userDocId: observed.user._id, deviceDocId: observed.device._id, relayCredentialRevision: relay.credentialRevision,
      configRevision: cfg.revision, status: 'QUEUED', revision: 1, createdAt: timestamp, updatedAt: timestamp,
      ...(pilot ? { primaryPilotId: pilot.pilotId } : {}) };
    if (pilot && !pilotIdentity(proposed, pilot)) fail('PERMISSION_DENIED');
    const markerId = `request_${sha256(`${identity.openid}\0${event.requestId}`)}`;
    const slotId = activeId(target.deviceId);
    const answer = await store.transaction(async tx => {
      // Snapshot and current configuration must agree even for an idempotent
      // trial request; the current user/lease/contract are rechecked in the tx.
      if (pilot) await verifyCurrent(tx, proposed, observed, undefined, true);
      else {
        const current = await tx.get(COLLECTIONS.config, 'main'); config(current);
        if (primaryPilot(current, target, time())) fail('CONFIGURATION_CHANGED');
      }
      const marker = await tx.get(COLLECTIONS.commands, markerId);
      if (marker) {
        if (marker.openid !== identity.openid || marker.deviceId !== event.deviceId) fail('REQUEST_ID_CONFLICT');
        const previous = await tx.get(COLLECTIONS.commands, marker.commandId);
        if (!previous || previous.kind !== 'command' || previous.commandId !== marker.commandId
          || previous.deviceId !== event.deviceId) fail('COMMAND_STATE_INVALID');
        return safe(pilot ? previous : await expire(tx, previous, time()));
      }
      const command = proposed;
      if (pilot && !pilotCommand(command, pilot)) fail('COMMAND_EXPIRED');
      if (!pilot) await verifyCurrent(tx, command, observed);
      if (await tx.get(COLLECTIONS.commands, commandId)) fail('COMMAND_ID_COLLISION');
      if (pilot && await tx.get(COLLECTIONS.commands, pilot.pilotId)) fail('DEVICE_COMMAND_UNRESOLVED');
      const slot = await tx.get(COLLECTIONS.commands, slotId);
      if (slot) {
        if (pilot) fail('DEVICE_COMMAND_UNRESOLVED');
        if (!id(slot.commandId)) fail('COMMAND_STATE_INVALID');
        let active = await tx.get(COLLECTIONS.commands, slot.commandId);
        if (!active || !ownsSlot(slot, active) || !sameBinding(active, target)
          || active.deviceDocId !== command.deviceDocId) fail('COMMAND_STATE_INVALID');
        // Use transaction time even on a retry. The previous command can be
        // newer than this request's first, pre-transaction clock sample.
        active = await expire(tx, active, time(), true);
        if (!closed(active)) return { denied: 'DEVICE_COMMAND_UNRESOLVED' };
      }
      const enqueueAt = time();
      if (enqueueAt < timestamp || enqueueAt >= command.expiresAt) fail('COMMAND_EXPIRED');
      await save(tx, command);
      await tx.put(COLLECTIONS.commands, markerId, { kind: 'request', openid: identity.openid, deviceId: target.deviceId, commandId });
      await tx.put(COLLECTIONS.commands, slotId, { kind: 'active', deviceId: target.deviceId, commandId });
      if (pilot) await tx.put(COLLECTIONS.commands, pilot.pilotId, pilotMarker(pilot, commandId));
      return safe(command);
    });
    if (answer.denied) fail(answer.denied);
    return answer;
  }
  async function claim(event, identity) {
    const document = await store.get(COLLECTIONS.config, 'main');
    const cfg = config(document);
    const pilot = primaryPilot(document, { relayKey: identity.relayKey }, time());
    if (pilot) {
      const observed = await observe(pilot.deviceId, pilot.openid, pilot.appId);
      if (observed.user._id !== pilot.userDocId || ['deviceId', 'relayKey', 'doorNo', 'bindingRevision']
        .some(key => observed.device[key] !== pilot[key])) fail('PERMISSION_DENIED');
      // No stale-command scan in this relay: old/other users' records are never
      // expired, invalidated or claimed as a side effect of the pilot.
      const queued = await store.find(COLLECTIONS.commands, { kind: 'command', relayKey: identity.relayKey, status: 'QUEUED' }, 2);
      return store.transaction(async tx => {
        const currentDocument = await tx.get(COLLECTIONS.config, 'main'); config(currentDocument);
        const currentPilot = primaryPilot(currentDocument, { relayKey: identity.relayKey }, time());
        if (!currentPilot || currentPilot.pilotId !== pilot.pilotId) fail('CONFIGURATION_CHANGED');
        const trial = await tx.get(COLLECTIONS.commands, pilot.pilotId);
        if (!trial) return { job: null };
        if (!id(trial.commandId) || !exactRecord(trial, pilotMarker(pilot, trial.commandId), pilot.pilotId)) fail('COMMAND_STATE_INVALID');
        const current = await tx.get(COLLECTIONS.commands, trial.commandId);
        if (!current || current.kind !== 'command' || !pilotCommand(current, pilot)) fail('COMMAND_STATE_INVALID');
        if (current.status !== 'QUEUED') return { job: null };
        await trialAndActive(tx, current, pilot);
        if (queued.length !== 1 || queued[0].commandId !== current.commandId) fail('COMMAND_STATE_INVALID');
        if ((await expire(tx, current, time())).status === 'EXPIRED') return { job: null };
        const cfg = await verifyCurrent(tx, current, observed, event);
        const currentTime = time();
        if ((await expire(tx, current, currentTime)).status === 'EXPIRED') return { job: null };
        if (currentTime >= pilot.endsAt) fail('COMMAND_EXPIRED');
        const next = { ...current, status: 'CLAIMED', claimId: newId(), claimExpiresAt: Math.min(current.expiresAt, currentTime + cfg.claimTtlMs),
          revision: current.revision + 1, updatedAt: currentTime };
        await save(tx, next);
        return { job: jobView(next), claimId: next.claimId, revision: next.revision, claimExpiresAt: next.claimExpiresAt };
      });
    }
    // Timeouts are terminal/unknown. They are never changed back to QUEUED.
    for (const status of ['CLAIMED', 'EXECUTING']) {
      const stale = await store.find(COLLECTIONS.commands, { kind: 'command', relayKey: identity.relayKey, status }, 50);
      for (const candidate of stale) await store.transaction(async tx => {
        const current = await tx.get(COLLECTIONS.commands, candidate.commandId);
        await genericClaimScope(tx, current, identity.relayKey);
        if (current && current.status === status && current.revision === candidate.revision) {
          await requireSlot(tx, current);
          await expire(tx, current, time());
        }
      });
    }
    const candidates = await store.find(COLLECTIONS.commands, { kind: 'command', relayKey: identity.relayKey, status: 'QUEUED' }, 20);
    candidates.sort((a, b) => a.createdAt - b.createdAt);
    for (const candidate of candidates) {
      let observed;
      try { observed = await observe(candidate.deviceId, candidate.openid, candidate.appId); } catch { observed = null; }
      const answer = await store.transaction(async tx => {
        let current = await tx.get(COLLECTIONS.commands, candidate.commandId);
        await genericClaimScope(tx, current, identity.relayKey);
        if (!current || current.status !== 'QUEUED' || current.revision !== candidate.revision) return null;
        await requireSlot(tx, current);
        current = await expire(tx, current, time());
        if (current.status !== 'QUEUED') return null;
        try { await verifyCurrent(tx, current, observed, event); }
        catch { await save(tx, { ...current, status: 'INVALIDATED', revision: current.revision + 1, updatedAt: time() }); return null; }
        const currentTime = time(); current = await expire(tx, current, currentTime);
        if (current.status !== 'QUEUED') return null;
        const next = { ...current, status: 'CLAIMED', claimId: newId(), claimExpiresAt: Math.min(current.expiresAt, currentTime + cfg.claimTtlMs),
          revision: current.revision + 1, updatedAt: currentTime };
        await save(tx, next);
        return { job: jobView(next), claimId: next.claimId, revision: next.revision, claimExpiresAt: next.claimExpiresAt };
      });
      if (answer) return answer;
    }
    return { job: null };
  }
  function sameClaim(command, event, expectedRevision) {
    if (!command || command.kind !== 'command' || command.relayKey !== event.relayKey || command.claimId !== event.claimId || expectedRevision !== event.revision) fail('CLAIM_MISMATCH');
  }
  async function begin(event) {
    const snapshot = await store.get(COLLECTIONS.commands, event.commandId);
    if (!snapshot) fail('COMMAND_NOT_FOUND');
    let observed;
    try { observed = await observe(snapshot.deviceId, snapshot.openid, snapshot.appId); } catch { observed = null; }
    const answer = await store.transaction(async tx => {
      let timestamp = time();
      let current = await tx.get(COLLECTIONS.commands, event.commandId);
      sameClaim(current, event, current && current.revision);
      if (current.status !== 'CLAIMED') fail('COMMAND_NOT_CLAIMED');
      assertActivePhase(current);
      await requireSlot(tx, current);
      let currentDocument;
      try { currentDocument = await tx.get(COLLECTIONS.config, 'main'); }
      catch (error) {
        if (Object.hasOwn(current, 'primaryPilotId')) throw error;
        await save(tx, { ...current, status: 'INVALIDATED', revision: current.revision + 1, updatedAt: timestamp });
        return { denied: safeDoorCode(error) || 'AUTHORIZATION_CHANGED' };
      }
      const pilot = commandPilot(currentDocument, current, timestamp);
      if (pilot) {
        const trial = await tx.get(COLLECTIONS.commands, pilot.pilotId);
        if (!exactRecord(trial, pilotMarker(pilot, current.commandId), pilot.pilotId)) fail('COMMAND_STATE_INVALID');
      }
      current = await expire(tx, current, time());
      if (current.status !== 'CLAIMED') return { denied: 'COMMAND_EXPIRED' };
      try { await verifyCurrent(tx, current, observed, event); }
      catch (error) {
        await save(tx, { ...current, status: 'INVALIDATED', revision: current.revision + 1, updatedAt: timestamp });
        return { denied: safeDoorCode(error) || 'AUTHORIZATION_CHANGED' };
      }
      timestamp = time(); current = await expire(tx, current, timestamp);
      if (current.status !== 'CLAIMED') return { denied: 'COMMAND_EXPIRED' };
      const next = { ...current, status: 'EXECUTING', revision: current.revision + 1, executionRevision: current.revision + 1, updatedAt: timestamp };
      await save(tx, next);
      return { job: jobView(next), claimId: next.claimId, revision: next.revision };
    });
    if (answer.denied) fail(answer.denied);
    return answer;
  }
  async function report(event) {
    const incoming = receipt(event);
    return store.transaction(async tx => {
      const current = await tx.get(COLLECTIONS.commands, event.commandId);
      sameClaim(current, event, current && current.executionRevision);
      const registry = await tx.get(COLLECTIONS.relays, event.relayKey);
      relayIdentity(event, registry);
      if (!registry.deviceIds.includes(current.deviceId)) fail('RELAY_UNAUTHORIZED');
      if (current.receipt) {
        if (!sameReceipt(current.receipt, incoming)) fail('REPORT_CONFLICT');
        return { ...safe(current), revision: current.revision };
      }
      if (current.status !== 'EXECUTING' && !(current.status === 'UNKNOWN_NO_RETRY' && current.expiryRecorded === true)) fail('COMMAND_NOT_EXECUTING');
      if (current.status === 'EXECUTING') assertActivePhase(current);
      const timestamp = time();
      if (timestamp < current.updatedAt || current.commandId !== event.commandId || current._id !== event.commandId) fail('COMMAND_STATE_INVALID');
      const next = { ...current, status: incoming.outcome, receipt: incoming, revision: current.revision + 1, updatedAt: timestamp,
        lateReceipt: timestamp >= current.expiresAt || timestamp >= current.claimExpiresAt };
      await save(tx, next);
      return { ...safe(next), revision: next.revision };
    });
  }
  async function getStatus(event, identity) {
    const existing = await store.get(COLLECTIONS.commands, event.commandId);
    if (!existing || existing.kind !== 'command') fail('COMMAND_NOT_FOUND');
    const viewer = await unique(COLLECTIONS.users, { _openid: identity.openid }, 'PERMISSION_DENIED');
    if (viewer.wechatAppId !== identity.appId || viewer.disabled === true || viewer.enabled === false || (existing.openid !== identity.openid && viewer.role !== 'admin')) fail('PERMISSION_DENIED');
    return store.transaction(async tx => {
      const currentViewer = await tx.get(COLLECTIONS.users, viewer._id);
      const current = await tx.get(COLLECTIONS.commands, event.commandId);
      if (!current || current.kind !== 'command') fail('COMMAND_NOT_FOUND');
      if (!currentViewer || currentViewer._openid !== identity.openid || currentViewer.wechatAppId !== identity.appId || currentViewer.disabled === true || currentViewer.enabled === false
        || (current.openid !== identity.openid && currentViewer.role !== 'admin')) fail('PERMISSION_DENIED');
      return safe(await expire(tx, current, time()));
    });
  }
  async function handle(event, trustedWxContext) {
    const accepted = input(event);
    if (accepted.action === 'request' || accepted.action === 'getStatus') {
      const identity = wxIdentity(trustedWxContext);
      return accepted.action === 'request' ? request(accepted, identity) : getStatus(accepted, identity);
    }
    const identity = relayIdentity(accepted, await store.get(COLLECTIONS.relays, accepted.relayKey));
    if (accepted.action === 'claim') return claim(accepted, identity);
    if (accepted.action === 'begin') return begin(accepted);
    return report(accepted);
  }
  return Object.freeze({ handle });
}
module.exports = { createDoorService, COLLECTIONS, JOB_FIELDS, OUTCOMES };
