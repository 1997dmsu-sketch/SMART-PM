'use strict';
const { randomUUID } = require('node:crypto');
const { fail, id, input, wxIdentity, relayIdentity, validRelay, safeDoorCode, sha256 } = require('./context');
const { authorizeAccess } = require('./access-policy');
const COLLECTIONS = Object.freeze({ commands: 'door_commands', relays: 'door_relays', config: 'door_command_config', devices: 'devices', users: 'users', audit: 'unlockRecords' });
const OUTCOMES = Object.freeze(['COMMAND_ACCEPTED', 'DEVICE_REJECTED', 'UNKNOWN_NO_RETRY', 'REPLAY_REJECTED', 'INVALID_COMMAND']);
const ACTIVE = new Set(['QUEUED', 'CLAIMED', 'EXECUTING']);
const JOB_FIELDS = Object.freeze(['commandId', 'deviceId', 'relayKey', 'doorNo', 'expectedModel', 'bindingRevision', 'action', 'expiresAt']);
const BINDING = ['deviceId', 'relayKey', 'doorNo', 'expectedModel', 'bindingRevision'];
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
function sameReceipt(left, right) { return left && ['outcome', 'httpStatus', 'deviceStatusCode'].every(key => left[key] === right[key]); }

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
  async function save(tx, command) { await tx.put(COLLECTIONS.commands, command.commandId, command); await audit(tx, command); }
  async function expire(tx, command, timestamp) {
    if (!ACTIVE.has(command.status)) return command;
    if (timestamp < command.createdAt || timestamp >= command.expiresAt || (command.status !== 'QUEUED' && timestamp >= command.claimExpiresAt)) {
      command = { ...command, status: command.status === 'QUEUED' ? 'EXPIRED' : 'UNKNOWN_NO_RETRY', revision: command.revision + 1,
        expiryRecorded: true, updatedAt: timestamp };
      await save(tx, command);
    }
    return command;
  }
  async function verifyCurrent(tx, command, observed, event) {
    const cfg = config(await tx.get(COLLECTIONS.config, 'main'));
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
    const cfg = config(await store.get(COLLECTIONS.config, 'main'));
    const observed = await observe(event.deviceId, identity.openid, identity.appId);
    const target = binding(observed.device);
    const relay = await store.get(COLLECTIONS.relays, target.relayKey);
    if (!validRelay(relay, target.relayKey) || !relay.deviceIds.includes(target.deviceId)) fail('RELAY_UNAVAILABLE');
    const timestamp = time(); const commandId = newId();
    const markerId = `request_${sha256(`${identity.openid}\0${event.requestId}`)}`;
    const slotId = `active_${sha256(target.deviceId)}`;
    const answer = await store.transaction(async tx => {
      const marker = await tx.get(COLLECTIONS.commands, markerId);
      if (marker) {
        if (marker.openid !== identity.openid || marker.deviceId !== event.deviceId) fail('REQUEST_ID_CONFLICT');
        const previous = await tx.get(COLLECTIONS.commands, marker.commandId);
        if (!previous) fail('COMMAND_STATE_INVALID');
        return safe(await expire(tx, previous, timestamp));
      }
      const command = { kind: 'command', commandId, ...target, action: 'ordinary-open',
        accessGrant: observed.accessGrant, expiresAt: Math.min(timestamp + cfg.ttlMs, observed.accessGrant.validTo),
        deviceName: displayName(observed.device),
        openid: identity.openid, appId: identity.appId, userDocId: observed.user._id, deviceDocId: observed.device._id, relayCredentialRevision: relay.credentialRevision,
        configRevision: cfg.revision, status: 'QUEUED', revision: 1, createdAt: timestamp, updatedAt: timestamp };
      await verifyCurrent(tx, command, observed);
      if (await tx.get(COLLECTIONS.commands, commandId)) fail('COMMAND_ID_COLLISION');
      const slot = await tx.get(COLLECTIONS.commands, slotId);
      if (slot) {
        let active = await tx.get(COLLECTIONS.commands, slot.commandId);
        if (active) active = await expire(tx, active, timestamp);
        if (active && (ACTIVE.has(active.status) || active.status === 'UNKNOWN_NO_RETRY')) return { denied: 'DEVICE_COMMAND_UNRESOLVED' };
      }
      await save(tx, command);
      await tx.put(COLLECTIONS.commands, markerId, { kind: 'request', openid: identity.openid, deviceId: target.deviceId, commandId });
      await tx.put(COLLECTIONS.commands, slotId, { kind: 'active', deviceId: target.deviceId, commandId });
      return safe(command);
    });
    if (answer.denied) fail(answer.denied);
    return answer;
  }
  async function claim(event, identity) {
    const cfg = config(await store.get(COLLECTIONS.config, 'main'));
    const timestamp = time();
    // Timeouts are terminal/unknown. They are never changed back to QUEUED.
    for (const status of ['CLAIMED', 'EXECUTING']) {
      const stale = await store.find(COLLECTIONS.commands, { kind: 'command', relayKey: identity.relayKey, status }, 50);
      for (const candidate of stale) await store.transaction(async tx => {
        const current = await tx.get(COLLECTIONS.commands, candidate.commandId);
        if (current) await expire(tx, current, timestamp);
      });
    }
    const candidates = await store.find(COLLECTIONS.commands, { kind: 'command', relayKey: identity.relayKey, status: 'QUEUED' }, 20);
    candidates.sort((a, b) => a.createdAt - b.createdAt);
    for (const candidate of candidates) {
      let observed;
      try { observed = await observe(candidate.deviceId, candidate.openid, candidate.appId); } catch { observed = null; }
      const answer = await store.transaction(async tx => {
        let currentTime = time();
        let current = await tx.get(COLLECTIONS.commands, candidate.commandId);
        if (!current || current.status !== 'QUEUED' || current.revision !== candidate.revision) return null;
        current = await expire(tx, current, currentTime);
        if (current.status !== 'QUEUED') return null;
        try { await verifyCurrent(tx, current, observed, event); }
        catch { await save(tx, { ...current, status: 'INVALIDATED', revision: current.revision + 1, updatedAt: timestamp }); return null; }
        currentTime = time(); current = await expire(tx, current, currentTime);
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
      current = await expire(tx, current, timestamp);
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
    const incoming = receipt(event); const timestamp = time();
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
