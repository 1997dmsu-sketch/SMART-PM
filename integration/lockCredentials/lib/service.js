'use strict';
const { createHash, randomUUID, randomInt } = require('node:crypto');
const { types } = require('node:util');
const { createSecretBox } = require('./secret');
const { deviceTarget, sameTarget, GRANT_FIELDS } = require('./access-policy');

const TTLOCK_ACCOUNT = 'secondary';
const GENERATED_BY = 'resident-generate-v1';
const C = Object.freeze({ commands: 'lock_credential_commands', credentials: 'lock_credentials',
  config: 'resident_access_config', users: 'users', devices: 'devices', identities: 'tenant_auth_identities',
  audit: 'lock_credential_audit', outbox: 'resident_access_outbox',
  cleanupReceipts: 'lock_credential_cleanup_receipts', leases: 'resident_leases', bindings: 'resident_device_bindings',
  generationSlots: 'lock_credential_generation_slots',
  cleanupJobs: 'lock_credential_cleanup_jobs' });
const TERMINAL = new Set(['COMMAND_ACCEPTED', 'DEVICE_REJECTED', 'UNKNOWN_NO_RETRY', 'INVALIDATED', 'EXPIRED']);
const TERMINAL_CLEANUP_JOB = new Set(['COMMAND_ACCEPTED', 'DEVICE_REJECTED', 'UNKNOWN_NO_RETRY', 'INVALIDATED', 'EXPIRED']);
const FIELDS = Object.freeze({ add: ['action', 'deviceId', 'requestId', 'pin'],
  change: ['action', 'deviceId', 'credentialId', 'revision', 'requestId', 'pin'],
  delete: ['action', 'deviceId', 'credentialId', 'revision', 'requestId'],
  // The resident generates a lease PIN; no client-supplied PIN or identity field
  // is accepted. Everything else (lease, room, lock, PIN) is server-derived.
  generate: ['action', 'deviceId', 'requestId'],
  getStatus: ['action', 'commandId'], list: ['action', 'deviceId'],
  revokeCredential: ['action', 'outboxId', 'credentialId', 'revision', 'requestId'] });
const SYSTEM_CLEANUP_USER_ID = 'system_outbox_cleanup';
function fail(code) { throw Object.assign(new Error(code), { code }); }
function id(value) { return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value); }
function hash(value) { return createHash('sha256').update(value).digest('hex'); }
function defaultRandomPin() { return String(randomInt(10000000, 100000000)); }
function parseInput(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event) || types.isProxy(event)) fail('INVALID_INPUT');
  const result = Object.create(null);
  for (const key of Reflect.ownKeys(event)) {
    const descriptor = Object.getOwnPropertyDescriptor(event, key);
    if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) fail('INVALID_INPUT');
    if (['tcbContext', 'userInfo'].includes(key)) continue;
    result[key] = descriptor.value;
  }
  if (typeof result.action !== 'string' || !Object.hasOwn(FIELDS, result.action)) fail('INVALID_INPUT');
  const fields = FIELDS[result.action];
  if (!fields || Object.keys(result).some(key => !fields.includes(key)) || fields.some(key => !Object.hasOwn(result, key))) fail('INVALID_INPUT');
  for (const key of ['deviceId', 'credentialId', 'requestId', 'commandId', 'outboxId']) if (Object.hasOwn(result, key) && !id(result[key])) fail('INVALID_INPUT');
  if (Object.hasOwn(result, 'revision') && (!Number.isSafeInteger(result.revision) || result.revision < 1)) fail('INVALID_INPUT');
  if (Object.hasOwn(result, 'pin') && (typeof result.pin !== 'string' || !/^\d{6,10}$/.test(result.pin))) fail('INVALID_PIN');
  return result;
}
function trustedContext(value) {
  if (!value || typeof value !== 'object' || types.isProxy(value)) fail('IDENTITY_REQUIRED');
  const own = key => { const descriptor = Object.getOwnPropertyDescriptor(value, key); return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : null; };
  const appId = own('APPID'), openid = own('OPENID');
  if (!id(appId) || !id(openid)) fail('IDENTITY_REQUIRED');
  return { appId, openid, identityId: `wx_${hash(`${appId}\0${openid}`)}` };
}
function publicCommand(command) {
  return { commandId: command.commandId, credentialId: command.credentialId,
    revision: command.resultCredentialRevision ?? command.credentialRevision ?? 0,
    commandRevision: command.revision, status: command.status, retryAllowed: false,
    physicalStateVerified: false, expiresAt: command.expiresAt,
    ...(command.cleanupReceiptId ? { cleanupReceiptId: command.cleanupReceiptId, cleanupStatus: 'PENDING_EXTERNAL' } : {}) };
}
function credentialView(row) { return { credentialId: row._id, revision: row.revision,
  status: row.status, validFrom: row.validFrom, validTo: row.validTo }; }
// Provider credential IDs belong to the issuing account. A legacy record
// without that marker must never be adopted by the newly selected account.
function matchesCredential(row, command) {
  return row && row.ttlockAccount === TTLOCK_ACCOUNT && row.provider === 'ttlock'
    && row.revision === command.credentialRevision && row.userId === command.userId
    && row.deviceDocId === command.deviceDocId && row.providerCredentialId === command.providerCredentialId
    && row.status === 'ACTIVE' && sameTarget(row.target, command.target);
}
function createLockCredentialService({ store, key, providers = {}, authorizeAccess,
  now = Date.now, randomId = randomUUID, randomPin = defaultRandomPin } = {}) {
  if (!store || !['get', 'find', 'transaction'].every(name => typeof store[name] === 'function')) throw Error('INVALID_CREDENTIAL_STORE');
  const authorize = authorizeAccess || require('./access-policy').authorizeAccess;
  let secretBox;
  const box = () => secretBox || (secretBox = createSecretBox(typeof key === 'function' ? key() : key));
  function time() { const result = now(); if (!Number.isSafeInteger(result) || result < 1) fail('CLOCK_UNAVAILABLE'); return result; }
  function freshId(prefix) { const value = `${prefix}_${randomId()}`; if (!id(value)) fail('IDENTIFIER_UNAVAILABLE'); return value; }
  async function unique(collection, filter, code) {
    const rows = await store.find(collection, filter, 2);
    if (!Array.isArray(rows) || rows.length !== 1 || !id(rows[0]._id)) fail(code);
    return rows[0];
  }
  async function caller(context) {
    const trusted = trustedContext(context);
    const user = await unique(C.users, { _openid: trusted.openid }, 'IDENTITY_UNVERIFIED');
    await verifyUser(store, user._id, trusted);
    return { ...trusted, userId: user._id };
  }
  async function verifyUser(tx, userId, identity) {
    const user = await tx.get(C.users, userId);
    const mapping = await tx.get(C.identities, identity.identityId);
    if (!mapping || mapping.appId !== identity.appId || mapping.openid !== identity.openid || mapping.userId !== userId
      || !user || user._openid !== identity.openid || user.wechatAppId !== identity.appId
      || user.disabled === true || user.enabled === false) fail('IDENTITY_UNVERIFIED');
    return user;
  }
  function gate(value, device, cleanup = false) {
    if (!value || value.enabled !== true || value[cleanup ? 'passwordCleanupDispatchEnabled' : 'passwordDispatchEnabled'] !== true) fail('PASSWORD_EXECUTION_DISABLED');
    if (!Number.isSafeInteger(value.revision) || value.revision < 1) fail('PASSWORD_CONFIGURATION_INVALID');
    if (device.platform !== 'ttlock' || device.type !== 'unit' || device.houseId === 'public') fail('UNIT_LOCK_REQUIRED');
    if (Object.hasOwn(device, 'ttlockAccount') && device.ttlockAccount !== TTLOCK_ACCOUNT) fail('DEVICE_BINDING_INVALID');
    const provider = providers.ttlock;
    if (!provider || typeof provider.execute !== 'function' || typeof provider.validatePin !== 'function'
      || typeof provider.contractVersion !== 'string' || value.passwordContracts?.ttlock !== provider.contractVersion) fail('PROVIDER_CONFIGURATION_REQUIRED');
    const ttl = value.passwordCommandTtlMs ?? 30000;
    if (!Number.isSafeInteger(ttl) || ttl < 1000 || ttl > 60000) fail('PASSWORD_CONFIGURATION_INVALID');
    // 撤权(cleanup)不依赖、也不校验限流字段；无效限流配置不得阻断独立撤权流程。
    if (cleanup) return { provider, ttl, revision: value.revision };
    // 住户改密频率限制：保守默认每 (住户,绑定门锁) 每 10 分钟最多 5 次，可在配置显式调整。
    const rateMax = value.passwordRateLimitMax ?? 5;
    const rateWindowMs = value.passwordRateLimitWindowMs ?? 600000;
    if (!Number.isSafeInteger(rateMax) || rateMax < 1 || rateMax > 60) fail('PASSWORD_CONFIGURATION_INVALID');
    if (!Number.isSafeInteger(rateWindowMs) || rateWindowMs < 60000 || rateWindowMs > 86400000) fail('PASSWORD_CONFIGURATION_INVALID');
    return { provider, ttl, revision: value.revision, rateLimit: { max: rateMax, windowMs: rateWindowMs } };
  }
  // A tenant-supplied change must still name the same active, owned
  // credential for the exact immutable lease/binding generation at every send
  // boundary. The validity window is part of the grant and may never widen.
  function matchesOwnedCredential(credential, command, grant) {
    return !!credential && credential._id === command.credentialId
      && credential.userId === command.userId && credential.deviceDocId === command.deviceDocId
      && credential.deviceId === command.deviceId && credential.ttlockAccount === TTLOCK_ACCOUNT
      && credential.provider === 'ttlock' && sameTarget(credential.target, command.target)
      && credential.leaseId === grant.leaseId
      && credential.leaseRevision === grant.leaseRevision && credential.bindingRevision === grant.bindingRevision
      && credential.status === 'ACTIVE' && credential.revision === command.credentialRevision
      && !!credential.grant && GRANT_FIELDS.every(field => credential.grant[field] === grant[field])
      && credential.validFrom === grant.validFrom && credential.validTo === grant.validTo
      && (credential.generatedBy === GENERATED_BY) === (command.generatedBy === GENERATED_BY);
  }
  function shortlistIncludes(value, field, deviceId) {
    const list = value && value[field];
    return Array.isArray(list) && list.length > 0 && list.length <= 500
      && list.every(id) && list.includes(deviceId);
  }
  function legacyMutationBlocked(value, deviceId) {
    const list = value && value.passwordGenerateDeviceIds;
    return !!value && value.passwordGenerateDispatchEnabled === true
      && Array.isArray(list) && list.includes(deviceId);
  }
  function timedWindow(validFrom, validTo) {
    const start = Math.ceil(validFrom / 60000) * 60000;
    const end = Math.floor(validTo / 60000) * 60000;
    return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start < end ? { start, end } : null;
  }
  // A generated lease PIN needs its own explicit switch, a working cleanup path
  // and an explicitly declared timed-add vendor capability. Missing/old config
  // never enables generation. readonly `gate()` checks still apply (including
  // revision, provider contract and rate-limit state).
  async function generateGate(value, device) {
    const base = gate(value, device);
    if (device.ttlockAccount !== TTLOCK_ACCOUNT) fail('DEVICE_BINDING_INVALID');
    if (value.passwordGenerateDispatchEnabled !== true) fail('PASSWORD_GENERATION_DISABLED');
    if (!shortlistIncludes(value, 'passwordGenerateDeviceIds', device.deviceId)) fail('PASSWORD_GENERATION_DISABLED');
    if (value.passwordCleanupDispatchEnabled !== true) fail('PASSWORD_CLEANUP_NOT_READY');
    if (!shortlistIncludes(value, 'passwordCleanupDeviceIds', device.deviceId)) fail('PASSWORD_CLEANUP_NOT_READY');
    const timed = base.provider.timedKeyboardPwd;
    if (!timed || typeof timed.contractVersion !== 'string' || timed.keyboardPwdType !== '3'
      || value.passwordContracts.ttlockTimed !== timed.contractVersion) fail('PROVIDER_CONFIGURATION_REQUIRED');
    if (typeof base.provider.writeReady === 'function') {
      let ready = false;
      try { ready = (await base.provider.writeReady()) === true; } catch { ready = false; }
      if (!ready) fail('PROVIDER_CONFIGURATION_REQUIRED');
    }
    return base;
  }
  function generationSlotId(userId, deviceDocId, leaseId) {
    return `gen_${hash(`${userId}\0${deviceDocId}\0${leaseId}`)}`;
  }
  // 固定窗口计数，键为 hash(userId\0deviceDocId)。事务内与命令创建同原子：
  // 幂等重放已在调用前返回不计数；新命令无论最终成功/被拒/未知都在准备期计一次。
  // 窗口起始按首笔锚定：时钟回退不会重置窗口（不会绕过限制），仅可能保守延长；
  // 真实时间越过 windowStart+windowMs 即自动恢复。并发跨实例由事务提交隔离保证。
  // 既有行必须与当前身份/绑定精确一致且 windowStart/count 为合法非负整数；
  // 任何异常行在重置/写入前 fail-closed 拒绝，防止计数被破坏。
  async function consumeRateBudget(tx, identity, device, cfg) {
    const { max, windowMs } = cfg.rateLimit;
    const nowMs = time();
    const rateId = `rate_${hash(`${identity.userId}\0${device._id}`)}`;
    const row = await tx.get(C.commands, rateId);
    if (row) {
      if (row._id !== rateId || row.userId !== identity.userId || row.deviceDocId !== device._id
        || row.deviceId !== device.deviceId || !Number.isSafeInteger(row.windowStart) || row.windowStart < 1
        || !Number.isSafeInteger(row.count) || row.count < 0) fail('RATE_STATE_INVALID');
    }
    const reset = !row || nowMs >= row.windowStart + windowMs;
    const next = reset ? { _id: rateId, userId: identity.userId, deviceDocId: device._id,
      deviceId: device.deviceId, windowStart: nowMs, count: 0, updatedAt: nowMs }
      : { ...row, updatedAt: nowMs };
    if (next.count >= max) fail('PASSWORD_RATE_LIMIT');
    next.count += 1;
    await tx.put(C.commands, rateId, next);
  }
  async function admin(tx, identity) {
    const value = await verifyUser(tx, identity.userId, identity);
    if (value.role !== 'admin') fail('ADMIN_REQUIRED');
    return value;
  }
  async function cleanupTarget(tx, outboxId, credentialId, expectedRevision, expectedProof) {
    const row = await tx.get(C.credentials, credentialId), outbox = await tx.get(C.outbox, outboxId);
    if (!row || row._id !== credentialId || row.revision !== expectedRevision || row.ttlockAccount !== TTLOCK_ACCOUNT
      || !['ACTIVE', 'REVOCATION_PENDING'].includes(row.status)
      || !id(row.userId) || !id(row.deviceDocId) || !id(row.deviceId) || !id(row.leaseId)
      || !id(row.providerCredentialId) || !row.grant || typeof row.grant !== 'object'
      || GRANT_FIELDS.some(field => !Object.hasOwn(row.grant, field))
      || row.grant.userId !== row.userId || row.grant.deviceDocId !== row.deviceDocId || row.grant.deviceId !== row.deviceId
      || row.grant.leaseId !== row.leaseId || row.grant.leaseRevision !== row.leaseRevision
      || row.grant.bindingRevision !== row.bindingRevision
      || row.grant.validFrom !== row.validFrom || row.grant.validTo !== row.validTo) fail('CLEANUP_GENERATION_MISMATCH');
    const device = { _id: row.deviceDocId, ...row.target };
    if (row.productId !== undefined) device.productId = row.productId;
    if (device.deviceId !== row.deviceId || device.platform !== row.provider || device.type !== 'unit'
      || device.houseId !== row.grant.houseId || !sameTarget(deviceTarget(device), row.target)) fail('CLEANUP_GENERATION_MISMATCH');
    if (!outbox || outbox._id !== outboxId || outbox.schemaVersion !== 1 || outbox.status !== 'PENDING_EXTERNAL'
      || !Array.isArray(outbox.actions) || !outbox.actions.includes('lock-password-revoke')
      || !Number.isSafeInteger(outbox.createdAt) || outbox.createdAt < 1) fail('CLEANUP_SOURCE_REQUIRED');
    let proof;
    if (outbox.kind === 'resident-access-revocation') {
      const lease = await tx.get(C.leases, row.leaseId);
      if (outbox.userId !== row.userId || outbox.leaseId !== row.leaseId
        || outbox.roomId !== row.grant.roomId || outbox.houseId !== row.grant.houseId || outbox.communityId !== row.grant.communityId
        || outbox.revokedGrantRevision !== row.leaseRevision || !Number.isSafeInteger(row.leaseRevision) || row.leaseRevision < 1
        || !lease || lease._id !== row.leaseId || lease.userId !== row.userId
        || !Number.isSafeInteger(lease.revision) || lease.revision <= row.leaseRevision) fail('CLEANUP_GENERATION_MISMATCH');
      proof = { kind: outbox.kind, outboxId, userId: row.userId, leaseId: row.leaseId, revokedGrantRevision: row.leaseRevision };
    } else if (outbox.kind === 'resident-device-revocation') {
      const binding = await tx.get(C.bindings, row.deviceDocId);
      if (outbox.deviceDocId !== row.deviceDocId || outbox.deviceId !== row.deviceId || outbox.platform !== row.provider
        || outbox.roomId !== row.grant.roomId || outbox.houseId !== row.grant.houseId || outbox.communityId !== row.grant.communityId
        || outbox.revokedBindingRevision !== row.bindingRevision || !Number.isSafeInteger(row.bindingRevision) || row.bindingRevision < 1
        || !binding || binding._id !== row.deviceDocId || !Number.isSafeInteger(binding.revision)
        || !Number.isSafeInteger(outbox.newBindingRevision) || outbox.newBindingRevision <= row.bindingRevision
        || binding.revision < outbox.newBindingRevision) fail('CLEANUP_GENERATION_MISMATCH');
      proof = { kind: outbox.kind, outboxId, deviceDocId: row.deviceDocId, revokedBindingRevision: row.bindingRevision };
    } else fail('CLEANUP_SOURCE_REQUIRED');
    const digest = hash(JSON.stringify(proof));
    if (expectedProof !== undefined && expectedProof !== digest) fail('CLEANUP_GENERATION_MISMATCH');
    return { credential: row, outbox, device, proof: digest };
  }
  async function authorizeCommand(tx, command, identity) {
    if (command.ttlockAccount !== TTLOCK_ACCOUNT) fail('DEVICE_BINDING_CHANGED');
    if (command.cleanup === true) {
      // Automatic outbox cleanup commands are created and executed by the
      // token-gated maintenance path, never by a client event. They still carry
      // the immutable proof checked by cleanupTarget() and are re-authorized on
      // every send. Manual admin cleanup keeps the admin check.
      if (command.system !== true) await admin(tx, identity);
      const target = await cleanupTarget(tx, command.outboxId, command.credentialId,
        command.credentialRevision, command.cleanupProof);
      if (command.credentialUserId !== target.credential.userId
        || command.providerCredentialId !== target.credential.providerCredentialId
        || !sameTarget(command.target, target.credential.target)) fail('CLEANUP_GENERATION_MISMATCH');
      const config = await tx.get(C.config, 'main');
      if (command.system === true) {
        if (target.credential.generatedBy !== GENERATED_BY) fail('CLEANUP_GENERATION_MISMATCH');
        if (!cleanupListed(config, target.credential.deviceId)) fail('PASSWORD_CLEANUP_NOT_READY');
      }
      const cfg = gate(config, target.device, true);
      if (cfg.revision !== command.configRevision) fail('PASSWORD_CONFIGURATION_CHANGED');
      const timestamp = time();
      if (timestamp < command.createdAt || timestamp >= command.expiresAt) fail('ACCESS_EXPIRED');
      return { device: target.device, grant: command.grant, provider: cfg.provider, cleanup: true };
    }
    const user = await verifyUser(tx, command.userId, identity);
    const device = await tx.get(C.devices, command.deviceDocId);
    if (!device || device.deviceId !== command.deviceId || !sameTarget(deviceTarget(device), command.target)) fail('DEVICE_BINDING_CHANGED');
    const config = await tx.get(C.config, 'main');
    const cfg = command.operation === 'generate' ? await generateGate(config, device) : gate(config, device);
    if (command.operation === 'change' && command.generatedBy === GENERATED_BY
      && device.ttlockAccount !== TTLOCK_ACCOUNT) fail('DEVICE_BINDING_INVALID');
    if (cfg.revision !== command.configRevision) fail('PASSWORD_CONFIGURATION_CHANGED');
    const grant = await authorize({ store: tx, user, device, now: time(), expected: command.grant });
    const timestamp = time();
    if (timestamp < command.createdAt || timestamp < grant.validFrom || timestamp >= grant.validTo || timestamp >= command.expiresAt) fail('ACCESS_EXPIRED');
    if (command.operation === 'generate') {
      const slot = await tx.get(C.generationSlots, generationSlotId(command.userId, command.deviceDocId, command.grant.leaseId));
      if (!slot || slot.commandId !== command.commandId || slot.credentialId !== command.credentialId
        || slot.userId !== command.userId || slot.leaseId !== command.grant.leaseId || slot.state !== 'PREPARED') fail('ACCESS_STATE_INVALID');
      if (!timedWindow(grant.validFrom, grant.validTo)) fail('ACCESS_EXPIRED');
    }
    if (command.operation === 'change') {
      const credential = await tx.get(C.credentials, command.credentialId);
      if (!matchesOwnedCredential(credential, command, grant)) fail('CREDENTIAL_REVISION_CONFLICT');
    } else if (command.operation === 'delete') {
      const credential = await tx.get(C.credentials, command.credentialId);
      if (!matchesCredential(credential, command)) fail('CREDENTIAL_REVISION_CONFLICT');
    }
    return { device, grant, provider: cfg.provider };
  }
  async function save(tx, command) {
    await tx.put(C.commands, command.commandId, command);
    await tx.put(C.audit, command.commandId, { _id: command.commandId, commandId: command.commandId,
      userId: command.userId, deviceId: command.deviceId, credentialId: command.credentialId,
      leaseId: command.grant.leaseId, action: command.operation, status: command.status,
      ...(command.cleanup ? { cleanup: true, outboxId: command.outboxId, subjectUserId: command.credentialUserId } : {}),
      retryAllowed: false, physicalStateVerified: false, updatedAt: command.updatedAt });
  }
  function terminal(command, status) {
    const { envelope, ...rest } = command;
    return { ...rest, status, revision: command.revision + 1, updatedAt: time() };
  }
  async function markGenerationSlot(tx, command, state) {
    if (command.operation !== 'generate') return;
    const slotId = generationSlotId(command.userId, command.deviceDocId, command.grant.leaseId);
    const slot = await tx.get(C.generationSlots, slotId);
    if (!slot || slot.commandId !== command.commandId || slot.credentialId !== command.credentialId
      || slot.userId !== command.userId || slot.leaseId !== command.grant.leaseId) fail('ACCESS_STATE_INVALID');
    await tx.put(C.generationSlots, slotId, { ...slot, state, updatedAt: time() });
  }
  async function expire(tx, command) {
    const timestamp = time();
    if (TERMINAL.has(command.status) || (timestamp >= command.createdAt && timestamp < command.expiresAt)) return command;
    const next = terminal(command, command.status === 'PREPARED' ? 'EXPIRED' : 'UNKNOWN_NO_RETRY');
    if (command.operation === 'generate') await markGenerationSlot(tx, command, next.status === 'EXPIRED' ? 'RELEASED' : 'UNKNOWN_NO_RETRY');
    await save(tx, next); return next;
  }
  async function prepare(event, identity) {
    const device = await unique(C.devices, { deviceId: event.deviceId }, 'DEVICE_NOT_UNIQUE');
    const config = await store.get(C.config, 'main');
    // On explicitly listed generation devices the tenant surface no longer
    // exposes arbitrary client-chosen permanent add/delete. Other devices keep
    // their exact previous behavior.
    if ((event.action === 'add' || event.action === 'delete')
      && legacyMutationBlocked(config, device.deviceId)) fail('PASSWORD_OPERATION_NOT_ALLOWED');
    const cfg = gate(config, device);
    if (event.action !== 'delete' && cfg.provider.validatePin(event.pin) !== true) fail('INVALID_PIN');
    const secrets = box(); // missing encryption key fails before any writes
    const digest = secrets.fingerprint(FIELDS[event.action].map(field => [field, event[field]]));
    const markerId = `request_${hash(`${identity.userId}\0${event.requestId}`)}`;
    const slotId = `device_${hash(event.deviceId)}`;
    return store.transaction(async tx => {
      const user = await verifyUser(tx, identity.userId, identity);
      const marker = await tx.get(C.commands, markerId);
      if (marker) {
        if (marker.userId !== identity.userId || marker.digest !== digest) fail('REQUEST_ID_CONFLICT');
        const previous = await tx.get(C.commands, marker.commandId);
        if (!previous) fail('COMMAND_STATE_INVALID');
        return { existing: publicCommand(await expire(tx, previous)) };
      }
      const currentDevice = await tx.get(C.devices, device._id);
      if (!currentDevice || currentDevice.deviceId !== event.deviceId) fail('DEVICE_BINDING_CHANGED');
      const currentConfig = await tx.get(C.config, 'main');
      if ((event.action === 'add' || event.action === 'delete')
        && legacyMutationBlocked(currentConfig, currentDevice.deviceId)) fail('PASSWORD_OPERATION_NOT_ALLOWED');
      const currentCfg = gate(currentConfig, currentDevice);
      if (currentCfg.revision !== cfg.revision) fail('PASSWORD_CONFIGURATION_CHANGED');
      const grant = await authorize({ store: tx, user, device: currentDevice, now: time() });
      const timestamp = time();
      if (timestamp < grant.validFrom || timestamp >= grant.validTo) fail('ACCESS_EXPIRED');
      const slot = await tx.get(C.commands, slotId);
      if (slot) {
        const row = await tx.get(C.commands, slot.commandId);
        const previous = row && await expire(tx, row);
        if (!previous || ['PREPARED', 'EXECUTING', 'UNKNOWN_NO_RETRY'].includes(previous.status)) return { denied: 'PASSWORD_OPERATION_UNRESOLVED' };
      }
      const credentialId = event.action === 'add' ? freshId('credential') : event.credentialId;
      const credential = await tx.get(C.credentials, credentialId);
      if (event.action === 'add') { if (credential) fail('IDENTIFIER_COLLISION'); }
      else if (!credential || credential.userId !== identity.userId || credential.deviceDocId !== currentDevice._id
        || credential.ttlockAccount !== TTLOCK_ACCOUNT || credential.provider !== 'ttlock'
        || !sameTarget(credential.target, deviceTarget(currentDevice))
        || credential.leaseId !== grant.leaseId || credential.leaseRevision !== grant.leaseRevision
        || credential.bindingRevision !== grant.bindingRevision || credential.status !== 'ACTIVE'
        || credential.revision !== event.revision
        || (event.action === 'change' && (!credential.grant || !GRANT_FIELDS.every(field => credential.grant[field] === grant[field])))) fail('CREDENTIAL_REVISION_CONFLICT');
      if (event.action === 'change' && credential.generatedBy === GENERATED_BY
        && currentDevice.ttlockAccount !== TTLOCK_ACCOUNT) fail('DEVICE_BINDING_INVALID');
      if (event.action === 'change') await consumeRateBudget(tx, identity, currentDevice, currentCfg);
      const commandId = freshId('pin');
      if (await tx.get(C.commands, commandId)) fail('IDENTIFIER_COLLISION');
      const command = { kind: 'command', commandId, userId: identity.userId, deviceId: event.deviceId,
        deviceDocId: currentDevice._id, credentialId, credentialRevision: credential?.revision ?? 0,
        providerCredentialId: credential?.providerCredentialId ?? null,
        operation: event.action, grant, provider: currentDevice.platform, ttlockAccount: TTLOCK_ACCOUNT,
        target: deviceTarget(currentDevice),
        ...(event.action === 'change' && credential.generatedBy === GENERATED_BY
          ? { generatedBy: GENERATED_BY } : {}),
        ...(currentDevice.productId === undefined ? {} : { productId: currentDevice.productId }),
        configRevision: currentCfg.revision, status: 'PREPARED', revision: 1,
        expiresAt: Math.min(timestamp + currentCfg.ttl, grant.validTo), createdAt: timestamp, updatedAt: timestamp,
        envelope: secrets.encrypt({ pin: event.pin ?? null }, commandId) };
      await save(tx, command);
      await tx.put(C.commands, markerId, { kind: 'request', userId: identity.userId, digest, commandId });
      await tx.put(C.commands, slotId, { kind: 'slot', commandId, deviceId: event.deviceId });
      return { commandId };
    });
  }
  async function prepareGenerate(event, identity) {
    const device = await unique(C.devices, { deviceId: event.deviceId }, 'DEVICE_NOT_UNIQUE');
    const config = await store.get(C.config, 'main');
    await generateGate(config, device);
    const secrets = box(); // missing encryption key fails before any writes
    const digest = secrets.fingerprint(FIELDS.generate.map(field => [field, event[field]]));
    const markerId = `request_${hash(`${identity.userId}\0${event.requestId}`)}`;
    const deviceSlotId = `device_${hash(event.deviceId)}`;
    // Candidates are re-read point-by-point inside the transaction. This also
    // covers pre-existing add/change credentials created before generate existed.
    const seen = await store.find(C.credentials, { userId: identity.userId, deviceDocId: device._id }, 51);
    if (!Array.isArray(seen) || seen.length > 50) fail('CREDENTIAL_LIST_LIMIT');
    return store.transaction(async tx => {
      const user = await verifyUser(tx, identity.userId, identity);
      const marker = await tx.get(C.commands, markerId);
      if (marker) {
        if (marker.userId !== identity.userId || marker.digest !== digest) fail('REQUEST_ID_CONFLICT');
        const previous = await tx.get(C.commands, marker.commandId);
        if (!previous) fail('COMMAND_STATE_INVALID');
        return { existing: publicCommand(await expire(tx, previous)) };
      }
      const currentDevice = await tx.get(C.devices, device._id);
      if (!currentDevice || currentDevice.deviceId !== event.deviceId) fail('DEVICE_BINDING_CHANGED');
      const currentCfg = await tx.get(C.config, 'main');
      const currentGate = await generateGate(currentCfg, currentDevice);
      if (currentGate.revision !== config.revision) fail('PASSWORD_CONFIGURATION_CHANGED');
      const grant = await authorize({ store: tx, user, device: currentDevice, now: time() });
      const timestamp = time();
      if (timestamp < grant.validFrom || timestamp >= grant.validTo) fail('ACCESS_EXPIRED');
      if (!timedWindow(grant.validFrom, grant.validTo)) fail('ACCESS_EXPIRED');
      const slot = await tx.get(C.commands, deviceSlotId);
      if (slot) {
        const row = await tx.get(C.commands, slot.commandId);
        const previous = row && await expire(tx, row);
        if (!previous || ['PREPARED', 'EXECUTING', 'UNKNOWN_NO_RETRY'].includes(previous.status)) return { denied: 'PASSWORD_OPERATION_UNRESOLVED' };
        // A previous add/generate accepted between the pre-read candidate scan
        // and this transaction must still block a second record for the same
        // user, door and lease generation.
        if (previous.status === 'COMMAND_ACCEPTED' && previous.operation !== 'delete'
          && id(previous.credentialId)) {
          const prior = await tx.get(C.credentials, previous.credentialId);
          if (prior && prior.userId === identity.userId && prior.deviceDocId === currentDevice._id
            && prior.leaseId === grant.leaseId && prior.status !== 'REVOKED') {
            fail(prior.status === 'REVOCATION_PENDING' ? 'PASSWORD_OPERATION_UNRESOLVED' : 'PASSWORD_ALREADY_ACTIVE');
          }
        }
      }
      const genSlotId = generationSlotId(identity.userId, currentDevice._id, grant.leaseId);
      const genSlot = await tx.get(C.generationSlots, genSlotId);
      if (genSlot) {
        if (genSlot.userId !== identity.userId || genSlot.deviceDocId !== currentDevice._id
          || genSlot.leaseId !== grant.leaseId) fail('ACCESS_STATE_INVALID');
        if (id(genSlot.credentialId)) {
          const prior = await tx.get(C.credentials, genSlot.credentialId);
          if (prior) {
            if (prior.status === 'REVOCATION_PENDING') fail('PASSWORD_OPERATION_UNRESOLVED');
            if (prior.status !== 'REVOKED') fail('PASSWORD_ALREADY_ACTIVE');
          } else if (['PREPARED', 'EXECUTING', 'UNKNOWN_NO_RETRY', 'ACTIVE'].includes(genSlot.state)) {
            fail(genSlot.state === 'ACTIVE' ? 'ACCESS_STATE_INVALID' : 'PASSWORD_OPERATION_UNRESOLVED');
          } else if (genSlot.state !== 'RELEASED') fail('ACCESS_STATE_INVALID');
        } else if (genSlot.state !== 'RELEASED') fail('PASSWORD_OPERATION_UNRESOLVED');
      }
      for (const candidate of seen) {
        if (!candidate || !id(candidate._id)) fail('ACCESS_STATE_INVALID');
        const row = await tx.get(C.credentials, candidate._id);
        if (row && row.userId === identity.userId && row.deviceDocId === currentDevice._id
          && row.leaseId === grant.leaseId && row.status !== 'REVOKED') {
          fail(row.status === 'REVOCATION_PENDING' ? 'PASSWORD_OPERATION_UNRESOLVED' : 'PASSWORD_ALREADY_ACTIVE');
        }
      }
      await consumeRateBudget(tx, identity, currentDevice, currentGate);
      const credentialId = freshId('credential');
      if (await tx.get(C.credentials, credentialId)) fail('IDENTIFIER_COLLISION');
      const commandId = freshId('pin');
      if (await tx.get(C.commands, commandId)) fail('IDENTIFIER_COLLISION');
      const pin = randomPin();
      if (typeof pin !== 'string' || !/^\d{8}$/.test(pin)) fail('PASSWORD_CONFIGURATION_INVALID');
      const command = { kind: 'command', commandId, userId: identity.userId, deviceId: event.deviceId,
        deviceDocId: currentDevice._id, credentialId, credentialRevision: 0, providerCredentialId: null,
        operation: 'generate', grant, provider: currentDevice.platform, ttlockAccount: TTLOCK_ACCOUNT,
        target: deviceTarget(currentDevice),
        ...(currentDevice.productId === undefined ? {} : { productId: currentDevice.productId }),
        configRevision: currentGate.revision, status: 'PREPARED', revision: 1,
        expiresAt: Math.min(timestamp + currentGate.ttl, grant.validTo), createdAt: timestamp, updatedAt: timestamp,
        envelope: secrets.encrypt({ pin }, commandId) };
      await save(tx, command);
      await tx.put(C.commands, markerId, { kind: 'request', userId: identity.userId, digest, commandId });
      await tx.put(C.commands, deviceSlotId, { kind: 'slot', commandId, deviceId: event.deviceId });
      await tx.put(C.generationSlots, genSlotId, { schemaVersion: 1, userId: identity.userId,
        deviceDocId: currentDevice._id, deviceId: event.deviceId, leaseId: grant.leaseId,
        credentialId, commandId, state: 'PREPARED', createdAt: timestamp, updatedAt: timestamp });
      return { commandId };
    });
  }
  async function prepareCleanup(event, identity, system = false) {
    const digest = hash(JSON.stringify(FIELDS[event.action].map(field => [field, event[field]])));
    const markerId = `request_${hash(`${identity.userId}\0${event.requestId}`)}`;
    return store.transaction(async tx => {
      if (!system) await admin(tx, identity);
      const marker = await tx.get(C.commands, markerId);
      if (marker) {
        if (marker.userId !== identity.userId || marker.digest !== digest) fail('REQUEST_ID_CONFLICT');
        const previous = await tx.get(C.commands, marker.commandId);
        if (!previous) fail('COMMAND_STATE_INVALID');
        return { existing: publicCommand(await expire(tx, previous)) };
      }
      const target = await cleanupTarget(tx, event.outboxId, event.credentialId, event.revision);
      const cleanupConfig = await tx.get(C.config, 'main');
      if (system) {
        if (target.credential.generatedBy !== GENERATED_BY) fail('CLEANUP_GENERATION_MISMATCH');
        if (!cleanupListed(cleanupConfig, target.credential.deviceId)) fail('PASSWORD_CLEANUP_NOT_READY');
      }
      const cfg = gate(cleanupConfig, target.device, true), timestamp = time();
      const slotId = `device_${hash(target.credential.deviceId)}`;
      const slot = await tx.get(C.commands, slotId);
      if (slot) {
        const old = await tx.get(C.commands, slot.commandId), previous = old && await expire(tx, old);
        if (!previous || ['PREPARED', 'EXECUTING', 'UNKNOWN_NO_RETRY'].includes(previous.status)) return { denied: 'PASSWORD_OPERATION_UNRESOLVED' };
      }
      const commandId = freshId('pin');
      if (await tx.get(C.commands, commandId)) fail('IDENTIFIER_COLLISION');
      const row = target.credential;
      const command = { kind: 'command', commandId, cleanup: true, ...(system ? { system: true } : {}), outboxId: event.outboxId,
        cleanupProof: target.proof, userId: identity.userId, credentialUserId: row.userId,
        deviceDocId: row.deviceDocId, deviceId: row.deviceId, credentialId: row._id,
        credentialRevision: row.revision, providerCredentialId: row.providerCredentialId,
        provider: row.provider, ttlockAccount: row.ttlockAccount, target: row.target,
        ...(row.productId === undefined ? {} : { productId: row.productId }),
        operation: 'delete', grant: row.grant, configRevision: cfg.revision, status: 'PREPARED', revision: 1,
        expiresAt: timestamp + cfg.ttl, createdAt: timestamp, updatedAt: timestamp };
      await save(tx, command);
      await tx.put(C.commands, markerId, { kind: 'request', userId: identity.userId, digest, commandId });
      await tx.put(C.commands, slotId, { kind: 'slot', commandId, deviceId: row.deviceId });
      return { commandId };
    });
  }
  async function execute(commandId, identity) {
    const started = await store.transaction(async tx => {
      const command = await tx.get(C.commands, commandId);
      if (!command || command.userId !== identity.userId || command.status !== 'PREPARED') fail('COMMAND_STATE_INVALID');
      try { await authorizeCommand(tx, command, identity); }
      catch {
        const next = terminal(command, 'INVALIDATED');
        if (command.operation === 'generate') await markGenerationSlot(tx, command, 'RELEASED');
        await save(tx, next); return { stopped: publicCommand(next) };
      }
      const next = { ...command, status: 'EXECUTING', revision: command.revision + 1, updatedAt: time() };
      await save(tx, next); return { command: next };
    });
    if (started.stopped) return started.stopped;
    const command = started.command;
    let gateEntered = false, outcome, proposedPin = null;
    try {
      const secret = command.cleanup ? { pin: null } : box().decrypt(command.envelope, commandId);
      proposedPin = secret.pin;
      const device = command.cleanup ? { _id: command.deviceDocId, ...command.target,
        ...(command.productId === undefined ? {} : { productId: command.productId }) } : await store.get(C.devices, command.deviceDocId);
      if (!sameTarget(deviceTarget(device), command.target)) fail('DEVICE_BINDING_CHANGED');
      const config = await store.get(C.config, 'main');
      let provider;
      if (command.cleanup === true) provider = gate(config, device, true).provider;
      else if (command.operation === 'generate') provider = (await generateGate(config, device)).provider;
      else provider = gate(config, device).provider;
      const timed = command.operation === 'generate'
        || (command.operation === 'change' && command.generatedBy === GENERATED_BY);
      outcome = await provider.execute({ operation: command.operation === 'generate' ? 'add' : command.operation,
        ...(timed ? { timed: true } : {}), device, pin: secret.pin,
        providerCredentialId: command.providerCredentialId,
        validFrom: command.grant.validFrom, validTo: command.grant.validTo,
        commandId }, { beforeSend: async () => {
        if (gateEntered) fail('DUPLICATE_PROVIDER_SEND');
        const authorization = await store.transaction(async tx => {
          const current = await tx.get(C.commands, commandId);
          if (!current || current.status !== 'EXECUTING' || current.revision !== command.revision
            || !sameTarget(current.target, command.target)
            || current.providerCredentialId !== command.providerCredentialId) fail('COMMAND_STATE_INVALID');
          return authorizeCommand(tx, current, identity);
        });
        const timestamp = time();
        if (timestamp < command.createdAt || timestamp >= command.expiresAt || (!command.cleanup
          && (timestamp < authorization.grant.validFrom || timestamp >= authorization.grant.validTo))) fail('ACCESS_EXPIRED');
        gateEntered = true;
      } });
      if (!gateEntered || !outcome || !['COMMAND_ACCEPTED', 'DEVICE_REJECTED', 'UNKNOWN_NO_RETRY'].includes(outcome.outcome)
        || (outcome.outcome === 'COMMAND_ACCEPTED' && (typeof outcome.providerCredentialId !== 'string'
          || !/^[A-Za-z0-9_-]{1,128}$/.test(outcome.providerCredentialId)))) outcome = { outcome: gateEntered ? 'UNKNOWN_NO_RETRY' : 'INVALIDATED' };
    } catch { outcome = { outcome: gateEntered ? 'UNKNOWN_NO_RETRY' : 'INVALIDATED' }; }
    let revealPin = null;
    try {
      const result = await store.transaction(async tx => {
        const current = await tx.get(C.commands, commandId);
        if (!current || current.status !== 'EXECUTING' || current.revision !== command.revision
          || current.ttlockAccount !== TTLOCK_ACCOUNT || !sameTarget(current.target, command.target)
          || current.providerCredentialId !== command.providerCredentialId) fail('COMMAND_STATE_INVALID');
        let resultRevision = current.credentialRevision;
        let cleanupReceiptId;
        if (outcome.outcome === 'COMMAND_ACCEPTED') {
          if (current.cleanup) {
            const proof = await cleanupTarget(tx, current.outboxId, current.credentialId, current.credentialRevision, current.cleanupProof);
            resultRevision += 1;
            await tx.put(C.credentials, current.credentialId, { ...proof.credential, status: 'REVOKED',
              revision: resultRevision, revokedByCommand: current.commandId, updatedAt: time() });
            cleanupReceiptId = `cleanup_${hash(`${current.outboxId}\0${current.credentialId}\0${current.credentialRevision}`)}`;
            if (await tx.get(C.cleanupReceipts, cleanupReceiptId)) fail('CREDENTIAL_REVISION_CONFLICT');
            await tx.put(C.cleanupReceipts, cleanupReceiptId, { schemaVersion: 1, outboxId: current.outboxId,
              commandId: current.commandId, credentialId: current.credentialId, credentialRevision: current.credentialRevision,
              userId: proof.credential.userId, leaseId: proof.credential.leaseId,
              revokedGrantRevision: proof.credential.leaseRevision, deviceDocId: current.deviceDocId,
              revokedBindingRevision: proof.credential.bindingRevision, outcome: 'COMMAND_ACCEPTED',
              providerReceiptConfirmed: true, physicalStateVerified: false, createdAt: time() });
            // One password receipt does not prove all password/face/unknown
            // effects for this lease/device have been reconciled. Never close it.
            await tx.put(C.outbox, current.outboxId, { ...proof.outbox, status: 'PENDING_EXTERNAL',
              lastLockPasswordReceiptId: cleanupReceiptId, updatedAt: time() });
          } else {
          let stillAuthorized = true;
          try { await authorizeCommand(tx, current, identity); } catch { stillAuthorized = false; }
          const old = await tx.get(C.credentials, current.credentialId);
          const createsCredential = current.operation === 'add' || current.operation === 'generate';
          if (createsCredential) {
            if (old) fail('CREDENTIAL_REVISION_CONFLICT');
          } else if (current.operation === 'change') {
            if (!matchesOwnedCredential(old, current, current.grant)) fail('CREDENTIAL_REVISION_CONFLICT');
          } else if (!matchesCredential(old, current)) fail('CREDENTIAL_REVISION_CONFLICT');
          resultRevision += 1;
          const validFrom = current.operation === 'change' ? old.validFrom : current.grant.validFrom;
          const validTo = current.operation === 'change' ? old.validTo : current.grant.validTo;
          const generatedBy = current.operation === 'generate' ? GENERATED_BY : old?.generatedBy;
          const record = { _id: current.credentialId, userId: current.userId, deviceDocId: current.deviceDocId,
            deviceId: current.deviceId, leaseId: current.grant.leaseId, leaseRevision: current.grant.leaseRevision,
            bindingRevision: current.grant.bindingRevision, provider: current.provider,
            ttlockAccount: current.ttlockAccount, target: current.target, grant: current.grant,
            ...(generatedBy ? { generatedBy } : {}),
            ...(current.productId === undefined ? {} : { productId: current.productId }),
            providerCredentialId: outcome.providerCredentialId,
            status: current.operation === 'delete' ? 'REVOKED' : stillAuthorized ? 'ACTIVE' : 'REVOCATION_PENDING',
            validFrom, validTo, revision: resultRevision, updatedAt: time() };
          await tx.put(C.credentials, current.credentialId, record);
          if (record.status === 'REVOCATION_PENDING') await tx.put(C.outbox, `pin_${commandId}`, {
            kind: 'lock-password-revoke', status: 'PENDING_EXTERNAL', credentialId: record._id,
            leaseId: record.leaseId, userId: record.userId, deviceDocId: record.deviceDocId, createdAt: time() });
          if (current.operation === 'generate') {
            await markGenerationSlot(tx, current, 'ACTIVE');
            if (stillAuthorized) revealPin = proposedPin;
          }
          }
        }
        if (outcome.outcome !== 'COMMAND_ACCEPTED' && current.operation === 'generate') {
          await markGenerationSlot(tx, current, outcome.outcome === 'UNKNOWN_NO_RETRY' ? 'UNKNOWN_NO_RETRY' : 'RELEASED');
        }
        if (outcome.outcome === 'UNKNOWN_NO_RETRY') await tx.put(C.outbox, `pin_unknown_${commandId}`, {
          kind: 'lock-password-reconcile', status: 'PENDING_EXTERNAL', commandId,
          credentialId: current.credentialId, leaseId: current.grant.leaseId,
          userId: current.credentialUserId || current.userId, deviceDocId: current.deviceDocId, createdAt: time() });
        const next = { ...terminal(current, outcome.outcome), resultCredentialRevision: resultRevision,
          ...(cleanupReceiptId ? { cleanupReceiptId } : {}) };
        await save(tx, next); return publicCommand(next);
      });
      return revealPin === null ? result : { ...result, pin: revealPin };
    } catch {
      // The provider may already have acted. A DB failure never triggers replay.
      return { ...publicCommand(command), status: 'UNKNOWN_NO_RETRY', persistenceVerified: false };
    }
  }
  async function handle(raw, context) {
    const event = parseInput(raw), identity = await caller(context);
    if (event.action === 'getStatus') return store.transaction(async tx => {
      await verifyUser(tx, identity.userId, identity);
      const row = await tx.get(C.commands, event.commandId);
      if (!row || row.kind !== 'command' || row.userId !== identity.userId) fail('COMMAND_NOT_FOUND');
      return publicCommand(await expire(tx, row));
    });
    if (event.action === 'list') {
      const device = await unique(C.devices, { deviceId: event.deviceId }, 'DEVICE_NOT_UNIQUE');
      if (device.type !== 'unit' || device.platform !== 'ttlock') fail('UNIT_LOCK_REQUIRED');
      const rows = await store.find(C.credentials, { userId: identity.userId, deviceId: event.deviceId }, 51);
      if (!Array.isArray(rows) || rows.length > 50) fail('CREDENTIAL_LIST_LIMIT');
      return store.transaction(async tx => {
        const user = await verifyUser(tx, identity.userId, identity);
        const currentDevice = await tx.get(C.devices, device._id);
        const grant = await authorize({ store: tx, user, device: currentDevice, now: time() });
        if (time() >= grant.validTo) fail('ACCESS_EXPIRED');
        const credentials = [];
        for (const row of rows) {
          const current = await tx.get(C.credentials, row._id);
          if (current && current.userId === identity.userId && current.deviceDocId === device._id && current.leaseId === grant.leaseId) {
            const sameGeneration = current.ttlockAccount === TTLOCK_ACCOUNT && current.provider === 'ttlock'
              && sameTarget(current.target, deviceTarget(currentDevice))
              && current.grant && GRANT_FIELDS.every(field => current.grant[field] === grant[field]);
            credentials.push(credentialView(!sameGeneration && current.status !== 'REVOKED' ? { ...current, status: 'REVOCATION_PENDING' } : current));
          }
        }
        // Old clients can still read records. Only advertise changes after checking the write provider.
        const config = await tx.get(C.config, 'main');
        let residentChangeReady = false;
        try { gate(config, currentDevice); box(); residentChangeReady = true; }
        catch (error) {
          if (!['PASSWORD_EXECUTION_DISABLED','PASSWORD_CONFIGURATION_INVALID','PROVIDER_CONFIGURATION_REQUIRED','SECRET_STORAGE_UNAVAILABLE'].includes(error.code)) throw error;
        }
        let residentGenerateReady = false;
        try { await generateGate(config, currentDevice); box(); residentGenerateReady = true; }
        catch (error) {
          if (!['PASSWORD_EXECUTION_DISABLED','PASSWORD_CONFIGURATION_INVALID','PROVIDER_CONFIGURATION_REQUIRED',
            'SECRET_STORAGE_UNAVAILABLE','PASSWORD_GENERATION_DISABLED','PASSWORD_CLEANUP_NOT_READY',
            'DEVICE_BINDING_INVALID'].includes(error.code)) throw error;
        }
        return { credentials, retryAllowed: false, residentChangeReady, residentGenerateReady };
      });
    }
    if (event.action === 'generate') {
      const prepared = await prepareGenerate(event, identity);
      if (prepared.denied) fail(prepared.denied);
      return prepared.existing || execute(prepared.commandId, identity);
    }
    const prepared = event.action === 'revokeCredential' ? await prepareCleanup(event, identity) : await prepare(event, identity);
    if (prepared.denied) fail(prepared.denied);
    return prepared.existing || execute(prepared.commandId, identity);
  }
  // ---- Trusted automatic consumption of resident_access_outbox -------------
  // No client event can reach these functions: only the token-gated maintenance
  // entry in index.js invokes consumeCleanupOutbox(). Each step reuses the same
  // immutable-generation proof and one-shot cleanup command as manual cleanup.
  function cleanupJobId(outboxId, credentialId, credentialRevision) {
    return `auto_${hash(`${outboxId}\0${credentialId}\0${credentialRevision}`)}`;
  }
  function safeErrorCode(error) {
    const code = error && typeof error.code === 'string' ? error.code : '';
    return /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : 'CLEANUP_FAILED';
  }
  async function saveCleanupJob(outbox, credential, requestId, fields) {
    const jobId = cleanupJobId(outbox._id, credential._id, credential.revision);
    const previous = await store.get(C.cleanupJobs, jobId);
    // Two trusted triggers may overlap; a terminal observation must not be
    // downgraded by the loser's later EXECUTING/DEFERRED write.
    if (previous && TERMINAL_CLEANUP_JOB.has(previous.state) && !TERMINAL_CLEANUP_JOB.has(fields.state)) return;
    const timestamp = time();
    await store.put(C.cleanupJobs, jobId, {
      schemaVersion: 1, outboxId: outbox._id, outboxKind: outbox.kind,
      credentialId: credential._id, credentialRevision: credential.revision,
      userId: credential.userId, leaseId: credential.leaseId ?? null,
      deviceDocId: credential.deviceDocId, requestId,
      state: fields.state, errorCode: fields.errorCode ?? null,
      commandId: fields.commandId ?? previous?.commandId ?? null,
      cleanupReceiptId: fields.cleanupReceiptId ?? previous?.cleanupReceiptId ?? null,
      physicalStateVerified: false,
      createdAt: previous?.createdAt ?? timestamp, updatedAt: timestamp,
    });
  }
  function cleanupListed(config, deviceId) {
    const list = config && config.passwordCleanupDeviceIds;
    return Array.isArray(list) && list.length > 0 && list.length <= 500
      && list.every(id) && list.includes(deviceId);
  }
  async function cleanupTargetsFor(outbox, config) {
    if (!outbox || typeof outbox !== 'object' || Array.isArray(outbox)) return [];
    if (!Array.isArray(outbox.actions) || !outbox.actions.includes('lock-password-revoke')) return [];
    let filter;
    if (outbox.kind === 'resident-access-revocation') {
      if (!id(outbox.userId) || !id(outbox.leaseId)
        || !Number.isSafeInteger(outbox.revokedGrantRevision) || outbox.revokedGrantRevision < 1) return [];
      filter = { userId: outbox.userId, leaseId: outbox.leaseId, leaseRevision: outbox.revokedGrantRevision };
    } else if (outbox.kind === 'resident-device-revocation') {
      if (!id(outbox.deviceDocId)
        || !Number.isSafeInteger(outbox.revokedBindingRevision) || outbox.revokedBindingRevision < 1) return [];
      filter = { deviceDocId: outbox.deviceDocId, bindingRevision: outbox.revokedBindingRevision };
    } else return [];
    let rows;
    try { rows = await store.find(C.credentials, filter, 51); } catch { return []; }
    if (!Array.isArray(rows) || rows.length > 50) return [];
    return rows.filter(row => row && id(row._id) && ['ACTIVE', 'REVOCATION_PENDING'].includes(row.status)
      && row.generatedBy === GENERATED_BY && row.ttlockAccount === TTLOCK_ACCOUNT && row.provider === 'ttlock'
      && cleanupListed(config, row.deviceId)
      && Number.isSafeInteger(row.revision) && row.revision >= 1);
  }
  async function autoCleanupCredential(outbox, credential) {
    const requestId = cleanupJobId(outbox._id, credential._id, credential.revision);
    const jobId = cleanupJobId(outbox._id, credential._id, credential.revision);
    const prior = await store.get(C.cleanupJobs, jobId);
    if (prior && prior.outboxId === outbox._id && prior.credentialId === credential._id
      && prior.credentialRevision === credential.revision && prior.state !== 'DEFERRED') {
      let state = prior.state, errorCode = prior.errorCode ?? null;
      const commandId = prior.commandId ?? null;
      if (commandId && !TERMINAL_CLEANUP_JOB.has(state)) {
        const command = await store.get(C.commands, commandId);
        if (command && TERMINAL.has(command.status)) {
          state = command.status; errorCode = state === 'COMMAND_ACCEPTED' ? null : state;
          await saveCleanupJob(outbox, credential, requestId, { state, errorCode,
            commandId, cleanupReceiptId: command.cleanupReceiptId ?? prior.cleanupReceiptId ?? null });
        }
      }
      return { commandId, state, errorCode };
    }
    let prepared;
    try {
      prepared = await prepareCleanup({ action: 'revokeCredential', outboxId: outbox._id,
        credentialId: credential._id, revision: credential.revision, requestId },
      { userId: SYSTEM_CLEANUP_USER_ID }, true);
    } catch (error) {
      const code = safeErrorCode(error);
      await saveCleanupJob(outbox, credential, requestId, { state: 'DEFERRED', errorCode: code });
      return { commandId: null, state: 'DEFERRED', errorCode: code };
    }
    if (prepared.denied) {
      await saveCleanupJob(outbox, credential, requestId, { state: 'DEFERRED', errorCode: prepared.denied });
      return { commandId: null, state: 'DEFERRED', errorCode: prepared.denied };
    }
    let result;
    try {
      if (prepared.existing) {
        result = prepared.existing.status === 'PREPARED'
          ? await execute(prepared.commandId, { userId: SYSTEM_CLEANUP_USER_ID }) : prepared.existing;
      } else result = await execute(prepared.commandId, { userId: SYSTEM_CLEANUP_USER_ID });
    } catch (error) {
      const code = safeErrorCode(error);
      await saveCleanupJob(outbox, credential, requestId, { state: 'EXECUTING', errorCode: code,
        commandId: prepared.commandId });
      return { commandId: prepared.commandId, state: 'EXECUTING', errorCode: code };
    }
    const state = result.persistenceVerified === false ? 'UNKNOWN_NO_RETRY' : result.status;
    const errorCode = ['COMMAND_ACCEPTED'].includes(state) ? null : safeErrorCode({ code: state });
    await saveCleanupJob(outbox, credential, requestId, { state, errorCode,
      commandId: result.commandId ?? prepared.commandId, cleanupReceiptId: result.cleanupReceiptId ?? null });
    return { commandId: result.commandId ?? prepared.commandId, state, errorCode };
  }
  async function consumeCleanupOutbox(options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) fail('INVALID_INPUT');
    const limit = options.limit === undefined ? 20 : options.limit;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) fail('INVALID_INPUT');
    let outboxes = [];
    if (options.outboxId !== undefined) {
      if (!id(options.outboxId)) fail('INVALID_INPUT');
      const one = await store.get(C.outbox, options.outboxId);
      if (one) outboxes.push(one);
    } else {
      // Accepted outbox rows remain PENDING_EXTERNAL for other consumers, so an
      // unpaged first-50 scan could starve newer revocations forever. Page
      // deterministically through at most 1000 pending rows per kind per run.
      const pageSize = 50;
      for (const kind of ['resident-access-revocation', 'resident-device-revocation']) {
        for (let page = 0; page < 20; page += 1) {
          const rows = await store.find(C.outbox, { kind, status: 'PENDING_EXTERNAL' }, pageSize,
            { skip: page * pageSize, orderBy: { field: 'createdAt', direction: 'asc' } });
          if (!Array.isArray(rows)) fail('ACCESS_UNAVAILABLE');
          outboxes.push(...rows);
          if (rows.length < pageSize) break;
        }
      }
    }
    const seen = new Set(), results = [];
    let processed = 0;
    for (const outbox of outboxes) {
      if (!outbox || !id(outbox._id) || seen.has(outbox._id)) continue;
      seen.add(outbox._id);
      if (outbox.status !== 'PENDING_EXTERNAL') continue;
      if (!Array.isArray(outbox.actions) || !outbox.actions.includes('lock-password-revoke')) continue;
      const config = await store.get(C.config, 'main');
      const targets = await cleanupTargetsFor(outbox, config);
      for (const credential of targets) {
        if (processed >= limit) break;
        const outcome = await autoCleanupCredential(outbox, credential);
        results.push({ outboxId: outbox._id, credentialId: credential._id,
          commandId: outcome.commandId ?? null, state: outcome.state,
          errorCode: outcome.errorCode ?? null, physicalStateVerified: false });
        processed += 1;
      }
      if (processed >= limit) break;
    }
    return { scanned: seen.size, attempted: processed, results, physicalStateVerified: false };
  }
  return Object.freeze({ handle, consumeCleanupOutbox });
}
module.exports = { createLockCredentialService, parseInput, trustedContext, publicCommand, COLLECTIONS: C };
