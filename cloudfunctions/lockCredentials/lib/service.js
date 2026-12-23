'use strict';
const { createHash, randomUUID } = require('node:crypto');
const { types } = require('node:util');
const { createSecretBox } = require('./secret');
const { deviceTarget, sameTarget, GRANT_FIELDS } = require('./access-policy');

const C = Object.freeze({ commands: 'lock_credential_commands', credentials: 'lock_credentials',
  config: 'resident_access_config', users: 'users', devices: 'devices', identities: 'tenant_auth_identities',
  audit: 'lock_credential_audit', outbox: 'resident_access_outbox',
  cleanupReceipts: 'lock_credential_cleanup_receipts', leases: 'resident_leases', bindings: 'resident_device_bindings',
  rate: 'lock_credential_rate' });
const TERMINAL = new Set(['COMMAND_ACCEPTED', 'DEVICE_REJECTED', 'UNKNOWN_NO_RETRY', 'INVALIDATED', 'EXPIRED']);
const FIELDS = Object.freeze({ add: ['action', 'deviceId', 'requestId', 'pin'],
  change: ['action', 'deviceId', 'credentialId', 'revision', 'requestId', 'pin'],
  delete: ['action', 'deviceId', 'credentialId', 'revision', 'requestId'],
  getStatus: ['action', 'commandId'], list: ['action', 'deviceId'],
  revokeCredential: ['action', 'outboxId', 'credentialId', 'revision', 'requestId'] });
function fail(code) { throw Object.assign(new Error(code), { code }); }
function id(value) { return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value); }
function hash(value) { return createHash('sha256').update(value).digest('hex'); }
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
function createLockCredentialService({ store, key, providers = {}, authorizeAccess,
  now = Date.now, randomId = randomUUID } = {}) {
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
    const row = await tx.get(C.rate, rateId);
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
    await tx.put(C.rate, rateId, next);
  }
  async function admin(tx, identity) {
    const value = await verifyUser(tx, identity.userId, identity);
    if (value.role !== 'admin') fail('ADMIN_REQUIRED');
    return value;
  }
  async function cleanupTarget(tx, outboxId, credentialId, expectedRevision, expectedProof) {
    const row = await tx.get(C.credentials, credentialId), outbox = await tx.get(C.outbox, outboxId);
    if (!row || row._id !== credentialId || row.revision !== expectedRevision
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
    if (command.cleanup === true) {
      await admin(tx, identity);
      const target = await cleanupTarget(tx, command.outboxId, command.credentialId,
        command.credentialRevision, command.cleanupProof);
      if (command.credentialUserId !== target.credential.userId
        || command.providerCredentialId !== target.credential.providerCredentialId
        || !sameTarget(command.target, target.credential.target)) fail('CLEANUP_GENERATION_MISMATCH');
      const cfg = gate(await tx.get(C.config, 'main'), target.device, true);
      if (cfg.revision !== command.configRevision) fail('PASSWORD_CONFIGURATION_CHANGED');
      const timestamp = time();
      if (timestamp < command.createdAt || timestamp >= command.expiresAt) fail('ACCESS_EXPIRED');
      return { device: target.device, grant: command.grant, provider: cfg.provider, cleanup: true };
    }
    const user = await verifyUser(tx, command.userId, identity);
    const device = await tx.get(C.devices, command.deviceDocId);
    if (!device || device.deviceId !== command.deviceId) fail('DEVICE_BINDING_CHANGED');
    const cfg = gate(await tx.get(C.config, 'main'), device);
    if (cfg.revision !== command.configRevision) fail('PASSWORD_CONFIGURATION_CHANGED');
    const grant = await authorize({ store: tx, user, device, now: time(), expected: command.grant });
    const timestamp = time();
    if (timestamp < command.createdAt || timestamp < grant.validFrom || timestamp >= grant.validTo || timestamp >= command.expiresAt) fail('ACCESS_EXPIRED');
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
  async function expire(tx, command) {
    const timestamp = time();
    if (TERMINAL.has(command.status) || (timestamp >= command.createdAt && timestamp < command.expiresAt)) return command;
    const next = terminal(command, command.status === 'PREPARED' ? 'EXPIRED' : 'UNKNOWN_NO_RETRY');
    await save(tx, next); return next;
  }
  async function prepare(event, identity) {
    const device = await unique(C.devices, { deviceId: event.deviceId }, 'DEVICE_NOT_UNIQUE');
    const cfg = gate(await store.get(C.config, 'main'), device);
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
      const currentCfg = gate(await tx.get(C.config, 'main'), currentDevice);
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
        || credential.leaseId !== grant.leaseId || credential.leaseRevision !== grant.leaseRevision
        || credential.bindingRevision !== grant.bindingRevision || credential.status !== 'ACTIVE'
        || credential.revision !== event.revision
        || (event.action === 'change' && (!credential.grant || !GRANT_FIELDS.every(field => credential.grant[field] === grant[field])))) fail('CREDENTIAL_REVISION_CONFLICT');
      await consumeRateBudget(tx, identity, currentDevice, currentCfg);
      const commandId = freshId('pin');
      if (await tx.get(C.commands, commandId)) fail('IDENTIFIER_COLLISION');
      const command = { kind: 'command', commandId, userId: identity.userId, deviceId: event.deviceId,
        deviceDocId: currentDevice._id, credentialId, credentialRevision: credential?.revision ?? 0,
        providerCredentialId: credential?.providerCredentialId ?? null,
        operation: event.action, grant, provider: currentDevice.platform, target: deviceTarget(currentDevice),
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
  async function prepareCleanup(event, identity) {
    const digest = hash(JSON.stringify(FIELDS[event.action].map(field => [field, event[field]])));
    const markerId = `request_${hash(`${identity.userId}\0${event.requestId}`)}`;
    return store.transaction(async tx => {
      await admin(tx, identity);
      const marker = await tx.get(C.commands, markerId);
      if (marker) {
        if (marker.userId !== identity.userId || marker.digest !== digest) fail('REQUEST_ID_CONFLICT');
        const previous = await tx.get(C.commands, marker.commandId);
        if (!previous) fail('COMMAND_STATE_INVALID');
        return { existing: publicCommand(await expire(tx, previous)) };
      }
      const target = await cleanupTarget(tx, event.outboxId, event.credentialId, event.revision);
      const cfg = gate(await tx.get(C.config, 'main'), target.device, true), timestamp = time();
      const slotId = `device_${hash(target.credential.deviceId)}`;
      const slot = await tx.get(C.commands, slotId);
      if (slot) {
        const old = await tx.get(C.commands, slot.commandId), previous = old && await expire(tx, old);
        if (!previous || ['PREPARED', 'EXECUTING', 'UNKNOWN_NO_RETRY'].includes(previous.status)) return { denied: 'PASSWORD_OPERATION_UNRESOLVED' };
      }
      const commandId = freshId('pin');
      if (await tx.get(C.commands, commandId)) fail('IDENTIFIER_COLLISION');
      const row = target.credential;
      const command = { kind: 'command', commandId, cleanup: true, outboxId: event.outboxId,
        cleanupProof: target.proof, userId: identity.userId, credentialUserId: row.userId,
        deviceDocId: row.deviceDocId, deviceId: row.deviceId, credentialId: row._id,
        credentialRevision: row.revision, providerCredentialId: row.providerCredentialId,
        provider: row.provider, target: row.target, ...(row.productId === undefined ? {} : { productId: row.productId }),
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
      catch { const next = terminal(command, 'INVALIDATED'); await save(tx, next); return { stopped: publicCommand(next) }; }
      const next = { ...command, status: 'EXECUTING', revision: command.revision + 1, updatedAt: time() };
      await save(tx, next); return { command: next };
    });
    if (started.stopped) return started.stopped;
    const command = started.command;
    let gateEntered = false, outcome;
    try {
      const secret = command.cleanup ? { pin: null } : box().decrypt(command.envelope, commandId);
      const device = command.cleanup ? { _id: command.deviceDocId, ...command.target,
        ...(command.productId === undefined ? {} : { productId: command.productId }) } : await store.get(C.devices, command.deviceDocId);
      const provider = gate(await store.get(C.config, 'main'), device, command.cleanup === true).provider;
      outcome = await provider.execute({ operation: command.operation, device, pin: secret.pin,
        providerCredentialId: command.providerCredentialId,
        validFrom: command.grant.validFrom, validTo: command.grant.validTo,
        commandId }, { beforeSend: async () => {
        if (gateEntered) fail('DUPLICATE_PROVIDER_SEND');
        const authorization = await store.transaction(async tx => {
          const current = await tx.get(C.commands, commandId);
          if (!current || current.status !== 'EXECUTING' || current.revision !== command.revision) fail('COMMAND_STATE_INVALID');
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
    try {
      return await store.transaction(async tx => {
        const current = await tx.get(C.commands, commandId);
        if (!current || current.status !== 'EXECUTING' || current.revision !== command.revision) fail('COMMAND_STATE_INVALID');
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
          if ((current.operation === 'add' && old) || (current.operation !== 'add'
            && (!old || old.revision !== current.credentialRevision || old.userId !== current.userId))) fail('CREDENTIAL_REVISION_CONFLICT');
          resultRevision += 1;
          const record = { _id: current.credentialId, userId: current.userId, deviceDocId: current.deviceDocId,
            deviceId: current.deviceId, leaseId: current.grant.leaseId, leaseRevision: current.grant.leaseRevision,
            bindingRevision: current.grant.bindingRevision, provider: current.provider, target: current.target, grant: current.grant,
            ...(current.productId === undefined ? {} : { productId: current.productId }),
            providerCredentialId: outcome.providerCredentialId,
            status: current.operation === 'delete' ? 'REVOKED' : stillAuthorized ? 'ACTIVE' : 'REVOCATION_PENDING',
            validFrom: current.grant.validFrom, validTo: current.grant.validTo, revision: resultRevision, updatedAt: time() };
          await tx.put(C.credentials, current.credentialId, record);
          if (record.status === 'REVOCATION_PENDING') await tx.put(C.outbox, `pin_${commandId}`, {
            kind: 'lock-password-revoke', status: 'PENDING_EXTERNAL', credentialId: record._id,
            leaseId: record.leaseId, userId: record.userId, deviceDocId: record.deviceDocId, createdAt: time() });
          }
        }
        if (outcome.outcome === 'UNKNOWN_NO_RETRY') await tx.put(C.outbox, `pin_unknown_${commandId}`, {
          kind: 'lock-password-reconcile', status: 'PENDING_EXTERNAL', commandId,
          credentialId: current.credentialId, leaseId: current.grant.leaseId,
          userId: current.credentialUserId || current.userId, deviceDocId: current.deviceDocId, createdAt: time() });
        const next = { ...terminal(current, outcome.outcome), resultCredentialRevision: resultRevision,
          ...(cleanupReceiptId ? { cleanupReceiptId } : {}) };
        await save(tx, next); return publicCommand(next);
      });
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
            const sameGeneration = current.grant && GRANT_FIELDS.every(field => current.grant[field] === grant[field]);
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
        return { credentials, retryAllowed: false, residentChangeReady };
      });
    }
    const prepared = event.action === 'revokeCredential' ? await prepareCleanup(event, identity) : await prepare(event, identity);
    if (prepared.denied) fail(prepared.denied);
    return prepared.existing || execute(prepared.commandId, identity);
  }
  return Object.freeze({ handle });
}
module.exports = { createLockCredentialService, parseInput, trustedContext, publicCommand, COLLECTIONS: C };
