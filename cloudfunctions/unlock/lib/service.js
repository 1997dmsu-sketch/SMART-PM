'use strict';
const { createHash, randomUUID } = require('node:crypto');
const { authorizeAccess } = require('./access-policy');
const { fail, identifier, closedInput, identity, uniqueUser, currentUser } = require('./identity');
const TABLE = 'resident_unlock_commands';
const unresolved = new Set(['PREPARED', 'EXECUTING', 'UNKNOWN_NO_RETRY']);
const sha = value => createHash('sha256').update(value).digest('hex');
function configuration(value) {
  if (!value || value.enabled !== true || value.remoteUnlockEnabled !== true) fail('EXECUTION_DISABLED');
  if (!Number.isSafeInteger(value.revision) || value.revision < 1) fail('CONFIGURATION_INVALID');
  const ttlMs = value.unlockTtlMs === undefined ? 15000 : value.unlockTtlMs;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > 60000) fail('CONFIGURATION_INVALID');
  return { revision: value.revision, ttlMs };
}
function publicResult(command) {
  const accepted = command.status === 'COMMAND_ACCEPTED';
  const unknown = unresolved.has(command.status);
  return { code: accepted ? 0 : unknown ? 'PLATFORM_RESULT_UNKNOWN' : (command.errorCode || command.status),
    data: { commandId: command.commandId, requestId: command.requestId, deviceId: command.deviceId,
      platform: command.platform, status: command.status, physicalStateVerified: false, retryAllowed: false,
      auditRecorded: true, lastUnlockSaved: false },
    msg: accepted ? '设备接口已接受开门指令，请现场确认门锁响应'
      : unknown ? '指令结果尚未确认，请现场核实，勿重复开门' : '本次开门指令未执行或被拒绝' };
}
function createUnlockService({ store, provider, now = Date.now, randomId = randomUUID } = {}) {
  if (!store || !provider || typeof provider.prepare !== 'function') throw Error('INVALID_UNLOCK_SERVICE');
  function time() { const value = now(); if (!Number.isSafeInteger(value) || value <= 0) fail('ACCESS_UNAVAILABLE'); return value; }
  async function save(tx, command) {
    await tx.put(TABLE, command.commandId, command);
    await tx.put('unlockRecords', command.commandId, { _openid: command.openid, deviceId: command.deviceId,
      platform: command.platform, method: 'remote', source: 'miniprogram', requestId: command.requestId,
      commandId: command.commandId, status: command.status.toLowerCase(),
      success: command.status === 'COMMAND_ACCEPTED' ? true : unresolved.has(command.status) ? null : false,
      physicalStateVerified: false, leaseId: command.grant.leaseId, leaseRevision: command.grant.leaseRevision,
      createdAt: command.createdAt, updatedAt: command.updatedAt });
  }
  async function finish(command, status, errorCode) {
    return store.transaction(async tx => {
      const current = await tx.get(TABLE, command.commandId);
      if (!current || !['PREPARED','EXECUTING'].includes(current.status)) fail('COMMAND_STATE_INVALID');
      const next = { ...current, status, updatedAt: time(), ...(errorCode ? { errorCode } : {}) };
      await save(tx, next); return next;
    });
  }
  async function handle(event, context) {
    const input = closedInput(event, ['deviceId','requestId']);
    if (!identifier(input.deviceId) || !identifier(input.requestId)) fail('INVALID_INPUT');
    const who = identity(context);
    const observedUser = await uniqueUser(store, who);
    const candidates = await store.find('devices', { deviceId: input.deviceId }, 2);
    if (candidates.length !== 1) fail('DEVICE_NOT_UNIQUE');
    const device = structuredClone(candidates[0]);
    if (device.type !== 'unit' || device.platform !== 'ttlock') fail('DEVICE_BINDING_INVALID');
    const markerId = `request_${sha(`${who.appId}\0${who.openid}\0${input.requestId}`)}`;
    const slotId = `slot_${sha(input.deviceId)}`;
    const reserved = await store.transaction(async tx => {
      const user = await currentUser(tx, observedUser, who);
      const existing = await tx.get(TABLE, markerId);
      if (existing) {
        if (existing.userId !== user._id || existing.deviceId !== input.deviceId) fail('REQUEST_ID_CONFLICT');
        const previous = await tx.get(TABLE, existing.commandId);
        if (!previous) fail('COMMAND_STATE_INVALID');
        return { command: previous, replay: true };
      }
      const cfg = configuration(await tx.get('resident_access_config', 'main'));
      const grant = await authorizeAccess({ store: tx, user, device, now: time() });
      const timestamp = time();
      if (timestamp >= grant.validTo || timestamp < grant.validFrom) fail('ACCESS_CHANGED');
      const slot = await tx.get(TABLE, slotId);
      if (slot) {
        const pending = await tx.get(TABLE, slot.commandId);
        if (!pending) fail('COMMAND_STATE_INVALID');
        if (unresolved.has(pending.status)) fail('DEVICE_COMMAND_UNRESOLVED');
      }
      const commandId = randomId();
      if (!identifier(commandId) || await tx.get(TABLE, commandId)) fail('COMMAND_STATE_INVALID');
      const command = { kind: 'command', commandId, deviceId: input.deviceId, deviceDocId: device._id,
        userId: user._id, openid: who.openid, appId: who.appId, platform: device.platform,
        requestId: input.requestId, status: 'PREPARED', grant, configRevision: cfg.revision,
        expiresAt: Math.min(timestamp + cfg.ttlMs, grant.validTo), createdAt: timestamp, updatedAt: timestamp };
      await save(tx, command);
      await tx.put(TABLE, markerId, { kind: 'request', userId: user._id, deviceId: input.deviceId, commandId });
      await tx.put(TABLE, slotId, { kind: 'slot', deviceId: input.deviceId, commandId });
      return { command, replay: false };
    });
    if (reserved.replay) return publicResult(reserved.command);
    const command = reserved.command;
    let prepared;
    try { prepared = await provider.prepare(device); }
    catch (error) {
      return publicResult(await finish(command, 'INVALIDATED', error.code === 'CREDENTIALS_UNAVAILABLE' ? error.code : 'PROVIDER_NOT_CONFIGURED'));
    }
    let begun = false;
    const beforeSend = async () => {
      if (begun) fail('COMMAND_STATE_INVALID');
      await store.transaction(async tx => {
        const current = await tx.get(TABLE, command.commandId);
        if (!current || current.status !== 'PREPARED') fail('COMMAND_STATE_INVALID');
        const cfg = configuration(await tx.get('resident_access_config', 'main'));
        if (cfg.revision !== command.configRevision) fail('ACCESS_CHANGED');
        const user = await currentUser(tx, observedUser, who);
        const grant = await authorizeAccess({ store: tx, user, device, now: time(), expected: command.grant });
        const timestamp = time();
        if (timestamp >= current.expiresAt || timestamp < current.createdAt || timestamp >= grant.validTo || timestamp < grant.validFrom) fail('COMMAND_EXPIRED');
        await save(tx, { ...current, status: 'EXECUTING', updatedAt: timestamp });
      });
      // Commit/audit latency is outside the transactional clock observation.
      // The provider has not sent its mutation yet; fail definitively before
      // returning its send capability if the lease or command expired meanwhile.
      const committedAt = time();
      if (committedAt < command.createdAt || committedAt >= command.expiresAt
        || committedAt < command.grant.validFrom || committedAt >= command.grant.validTo) fail('COMMAND_EXPIRED');
      begun = true;
    };
    let result;
    try {
      if (!prepared || typeof prepared.execute !== 'function') fail('PROVIDER_NOT_CONFIGURED');
      result = await prepared.execute(beforeSend);
      if (!begun) fail('COMMAND_STATE_INVALID');
    } catch (error) {
      return publicResult(await finish(command, begun ? 'UNKNOWN_NO_RETRY' : 'INVALIDATED', begun ? undefined
        : ['COMMAND_EXPIRED','ACCESS_CHANGED','ACCESS_DENIED','LEASE_REQUIRED','EXECUTION_DISABLED'].includes(error.code) ? error.code : 'PROVIDER_NOT_CONFIGURED'));
    }
    const outcome = result && ['COMMAND_ACCEPTED','DEVICE_REJECTED','UNKNOWN_NO_RETRY'].includes(result.outcome)
      ? result.outcome : 'UNKNOWN_NO_RETRY';
    try { return publicResult(await finish(command, outcome)); }
    catch { return { ...publicResult({ ...command, status: outcome }),
      data: { ...publicResult({ ...command, status: outcome }).data, auditRecorded: false } }; }
  }
  return { handle };
}
module.exports = { createUnlockService, TABLE, configuration, publicResult };
