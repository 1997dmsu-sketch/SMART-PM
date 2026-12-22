'use strict';
// No network/SDK/media access. Actual enrollment remains a separately authorized worker action.
const { createHash, timingSafeEqual, randomUUID } = require('node:crypto');
const { types } = require('node:util');
const { authorizeAccess, AccessError } = require('./access-policy');
const C = Object.freeze({ config: 'resident_face_config', tasks: 'resident_face_tasks', workers: 'resident_face_workers',
  audit: 'resident_face_audit', cleanup: 'resident_face_cleanup', outbox: 'resident_access_outbox', users: 'users', devices: 'devices' });
const ACTIVE = new Set(['AWAITING_UPLOAD', 'QUEUED', 'CLAIMED', 'EXECUTING']);
const OUTCOMES = ['DEVICE_ENROLLMENT_CONFIRMED', 'FAILED', 'UNKNOWN_NO_RETRY'];
const hash = value => createHash('sha256').update(value).digest('hex');
class FaceAccessError extends Error { constructor(code) { super(code); this.code = code; this.name = 'FaceAccessError'; } }
const fail = code => { throw new FaceAccessError(code); };
const id = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const revision = value => Number.isSafeInteger(value) && value >= 0;
function closed(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)) fail('INVALID_INPUT');
  const result = {};
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) fail('INVALID_INPUT');
    if (['userInfo', 'tcbContext'].includes(key)) continue;
    if (!fields.includes(key)) fail('INVALID_INPUT');
    result[key] = descriptor.value;
  }
  return result;
}
const FIELDS = Object.freeze({ prepare: ['deviceId'], create: ['taskId', 'fileId', 'consent'], get: ['taskId'],
  gatewayClaim: ['workerId','token','devIndex','bindingHash'],
  gatewayIntent: ['workerId','token','taskId','claimId','revision','executionPermitId'],
  gatewayCreated: ['workerId','token','taskId','claimId','revision','executionPermitId'],
  gatewaySweep: ['workerId','token','devIndex','bindingHash','cursor'],
  verifyRemoval: ['workerId','token','taskId','claimId'],
  finishRemoval: ['workerId','token','taskId','claimId','removed'],
  claim: ['workerId', 'token'], begin: ['workerId', 'token', 'taskId', 'claimId', 'revision'],
  consumeExecution: ['workerId', 'token', 'taskId', 'claimId', 'revision'],
  verifyExecution: ['workerId', 'token', 'taskId', 'claimId', 'revision', 'executionPermitId'],
  report: ['workerId', 'token', 'taskId', 'claimId', 'revision', 'executionPermitId', 'outcome', 'FDID', 'faceLibType'],
  prepareCleanup: ['workerId', 'token', 'outboxId', 'taskId'],
  reportCleanup: ['workerId', 'token', 'outboxId', 'taskId', 'cleanupId', 'removed'] });
function parse(event) {
  const base = closed(event, ['action', ...new Set(Object.values(FIELDS).flat())]);
  if (!Object.hasOwn(FIELDS, base.action)) fail('INVALID_INPUT');
  const result = closed(event, ['action', ...FIELDS[base.action]]);
  for (const key of FIELDS[result.action]) {
    if (!Object.hasOwn(result, key) && !(result.action === 'report' && (key === 'FDID' || key === 'faceLibType'))) fail('INVALID_INPUT');
  }
  for (const key of ['deviceId', 'taskId', 'workerId', 'claimId', 'outboxId', 'executionPermitId', 'cleanupId']) if (Object.hasOwn(result, key) && !id(result[key])) fail('INVALID_INPUT');
  if (Object.hasOwn(result, 'revision') && (!revision(result.revision) || result.revision < 1)) fail('INVALID_INPUT');
  if (['gatewayClaim','gatewaySweep'].includes(result.action)
      && (typeof result.bindingHash !== 'string' || !/^[0-9a-f]{64}$/.test(result.bindingHash) || typeof result.devIndex !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(result.devIndex))) fail('INVALID_INPUT');
  if (result.action === 'gatewaySweep' && result.cursor !== '' && !id(result.cursor)) fail('INVALID_INPUT');
  if (result.action === 'finishRemoval' && ![true,'unknown'].includes(result.removed)) fail('INVALID_INPUT');
  if (result.action === 'create' && (result.consent !== true || typeof result.fileId !== 'string' || result.fileId.length > 1024)) fail('CONSENT_OR_FILE_REQUIRED');
  if (result.action === 'reportCleanup' && result.removed !== true && result.removed !== false && result.removed !== 'unknown') fail('INVALID_INPUT');
  if (result.action === 'report') {
    const hasFdid = Object.hasOwn(result, 'FDID'), hasLib = Object.hasOwn(result, 'faceLibType');
    if (hasFdid !== hasLib) fail('INVALID_INPUT');
    if (hasFdid && (typeof result.FDID !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(result.FDID))) fail('INVALID_INPUT');
    if (hasLib && (typeof result.faceLibType !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(result.faceLibType))) fail('INVALID_INPUT');
  }
  return result;
}
function cfg(value, dispatch = false) {
  if (!value || value.enabled !== true) fail('FACE_DISABLED');
  if (dispatch && value.dispatchEnabled !== true) fail('FACE_DISPATCH_DISABLED');
  if (!revision(value.revision) || typeof value.storageNamespace !== 'string' || !/^[A-Za-z0-9._-]{1,200}$/.test(value.storageNamespace)
    || !Number.isSafeInteger(value.taskTtlMs) || value.taskTtlMs < 1000 || value.taskTtlMs > 3600000
    || !Number.isSafeInteger(value.claimTtlMs) || value.claimTtlMs < 1000 || value.claimTtlMs > 60000) fail('FACE_CONFIGURATION_INVALID');
  return value;
}
function plan(device) {
  if (!device || device.platform !== 'hikvision' || device.type !== 'main' || device.houseId !== 'public'
    || !id(device.relayKey) || !revision(device.bindingRevision)
    || !Number.isSafeInteger(device.doorNo) || device.doorNo < 1 || device.doorNo > 65535
    || typeof device.expectedModel !== 'string' || !/^[A-Za-z0-9_.()-]{1,64}$/.test(device.expectedModel)
    || typeof device.planTemplateNo !== 'string' || !/^[1-9]\d{0,9}$/.test(device.planTemplateNo)
    || typeof device.accessPlanFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(device.accessPlanFingerprint)
    || !Number.isSafeInteger(device.timeZoneOffsetMinutes) || device.timeZoneOffsetMinutes < -720 || device.timeZoneOffsetMinutes > 840) fail('PLAN_BINDING_INVALID');
  return Object.fromEntries(['deviceId', 'relayKey', 'bindingRevision', 'doorNo', 'expectedModel', 'planTemplateNo', 'accessPlanFingerprint', 'timeZoneOffsetMinutes'].map(k => [k, device[k]]));
}
function view(task) {
  return { taskId: task._id, status: task.status, validFrom: task.grant.validFrom, validTo: task.grant.validTo, expiresAt: task.expiresAt,
    dailyHours: '24x7', siteVerification: 'PENDING', biometricIdentityVerified: false, retryAllowed: false,
    ...(task.removal ? { removalStatus:task.removal.status } : {}),
    deviceRegistrationConfirmed: task.status === 'DEVICE_ENROLLMENT_CONFIRMED', revocationRequested: task.revocationRequested === true };
}
function job(task) {
  return { taskId: task._id, status: task.status, grant: task.grant, device: task.device, employeeNo: task.employeeNo,
    name: task.personName, room: task.roomNote, fileId: task.fileId, claimId: task.claimId, revision: task.revision,
    claimExpiresAt: task.claimExpiresAt, expiresAt: task.expiresAt, validityMode: 'fixed', dailyHours: '24x7', siteVerification: 'PENDING',
    ...(task.gatewayIndex ? { gatewayIndex: task.gatewayIndex, gatewayRegistration: task.gatewayRegistration, gatewayLibrary:task.gatewayLibrary } : {}),
    ...(task.executionPermitId ? { executionPermitId: task.executionPermitId } : {}) };
}
function createService({ store, now = Date.now, randomId = randomUUID } = {}) {
  if (!store || !['get', 'find', 'transaction'].every(k => typeof store[k] === 'function')) throw Error('INVALID_FACE_STORE');
  const time = () => { const t = now(); if (!Number.isSafeInteger(t) || t < 0) fail('CLOCK_UNAVAILABLE'); return t; };
  const nextId = () => { const value = randomId(); if (!id(value)) fail('ID_UNAVAILABLE'); return value; };
  async function unique(collection, filter, code) {
    const rows = await store.find(collection, filter, 2);
    if (!Array.isArray(rows) || rows.length !== 1 || !id(rows[0]._id)) fail(code);
    return rows[0];
  }
  async function tenant(context) {
    if (!context || typeof context !== 'object' || Array.isArray(context) || types.isProxy(context)) fail('WX_IDENTITY_REQUIRED');
    const data = {};
    for (const key of ['OPENID', 'APPID']) {
      const descriptor = Object.getOwnPropertyDescriptor(context, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) fail('WX_IDENTITY_REQUIRED');
      data[key] = descriptor.value;
    }
    if (!id(data.OPENID) || !id(data.APPID)) fail('WX_IDENTITY_REQUIRED');
    const user = await unique(C.users, { _openid: data.OPENID }, 'IDENTITY_UNVERIFIED');
    if (user.wechatAppId !== data.APPID || user.disabled === true || user.enabled === false) fail('IDENTITY_UNVERIFIED');
    return { user, openid: data.OPENID, appid: data.APPID };
  }
  function boundUser(user, identity) {
    if (!user || user._id !== identity.user._id || user._openid !== identity.openid || user.wechatAppId !== identity.appid
      || user.disabled === true || user.enabled === false) fail('IDENTITY_UNVERIFIED');
    return user;
  }
  async function worker(event, context = store) {
    const w = await context.get(C.workers, event.workerId);
    if (!w || w._id !== event.workerId || w.enabled !== true || !revision(w.revision)
      || !Array.isArray(w.deviceIds) || w.deviceIds.length < 1 || w.deviceIds.length > 64 || !w.deviceIds.every(id)
      || new Set(w.deviceIds).size !== w.deviceIds.length || !/^[a-f0-9]{64}$/.test(w.tokenHash || '')
      || typeof event.token !== 'string' || event.token.length < 32 || event.token.length > 256 || /[\x00-\x20\x7f]/.test(event.token)
      || !timingSafeEqual(Buffer.from(hash(event.token), 'hex'), Buffer.from(w.tokenHash, 'hex'))) fail('WORKER_UNAUTHORIZED');
    return w;
  }
  async function save(tx, task, action) {
    await tx.put(C.tasks, task._id, task);
    const auditId = `a_${hash(`${task._id}\0${task.revision}\0${action}`)}`;
    await tx.put(C.audit, auditId, { taskId: task._id, userId: task.userId, leaseId: task.grant.leaseId,
      action, status: task.status, revision: task.revision, createdAt: time(), siteVerification: 'PENDING' });
  }
  async function current(tx, task, dispatch = false) {
    const config = cfg(await tx.get(C.config, 'main'), dispatch);
    if (config.revision !== task.configRevision || config.storageNamespace !== task.storageNamespace) fail('FACE_CONFIGURATION_CHANGED');
    const user = await tx.get(C.users, task.userId), device = await tx.get(C.devices, task.deviceDocId);
    if (!user || user._openid !== task.openid || user.wechatAppId !== task.appid) fail('IDENTITY_UNVERIFIED');
    if (device?.devIndex !== task.gatewayIndex || (task.gatewayIndex && (device?.registrationId !== task.gatewayRegistration || device?.gatewayFaceLibType !== task.gatewayLibrary))) fail('GATEWAY_CHANGED');
    const target = plan(device);
    if (Object.keys(target).some(k => target[k] !== task.device[k])) fail('PLAN_BINDING_CHANGED');
    await authorizeAccess({ store: tx, user, device, now: time(), expected: task.grant });
    return config;
  }
  async function expire(tx, task) {
    if (!ACTIVE.has(task.status)) return task;
    const t = time();
    if (t < task.createdAt || t >= task.expiresAt || (task.claimExpiresAt && t >= task.claimExpiresAt)) {
      task = { ...task, status: ['CLAIMED', 'EXECUTING'].includes(task.status) ? 'UNKNOWN_NO_RETRY' : 'EXPIRED', expiryRecorded: true, revision: task.revision + 1, updatedAt: t };
      await save(tx, task, 'expiry');
    }
    return task;
  }
  async function prepare(event, identity) {
    const observed = await unique(C.devices, { deviceId: event.deviceId }, 'DEVICE_NOT_UNIQUE');
    return store.transaction(async tx => {
      const config = cfg(await tx.get(C.config, 'main'));
      const user = boundUser(await tx.get(C.users, identity.user._id), identity);
      const device = await tx.get(C.devices, observed._id), target = plan(device);
      const grant = await authorizeAccess({ store: tx, user, device, now: time() });
      if (device.devIndex !== undefined && (typeof device.devIndex !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(device.devIndex)
        || !['staticFD','blackFD','infraredFD'].includes(device.gatewayFaceLibType)
        || typeof device.registrationId !== 'string' || !/^[A-Za-z0-9]{1,31}$/.test(device.registrationId))) fail('GATEWAY_CHANGED');
      const route = device.devIndex ? { gatewayIndex:device.devIndex, gatewayRegistration:device.registrationId, gatewayLibrary:device.gatewayFaceLibType } : {};
      const taskId = `f_${hash(`${user._id}\0${grant.leaseId}\0${grant.leaseRevision}\0${grant.headRevision}\0${grant.contractRevision}\0${grant.bindingRevision}\0${device._id}`)}`;
      let existing = await tx.get(C.tasks, taskId);
      if (existing) {
        if (existing.userId !== user._id) fail('TASK_CONFLICT');
        existing = await expire(tx, existing);
        await current(tx, existing);
        // 仅在上传窗口确已过期（有可信过期证据）且任务从未涉及撤权/执行/认领/消费时，才获准重开。
        // 重开必须轮换上传路径首段（服务端随机量摘要，64 位小写 hex），使旧窗口迟到的 fileId/提交
        // 无法命中新路径；同一新窗口内重复/并发 prepare 读取同一任务、返回同一路径，保持幂等。
        if (existing.status === 'EXPIRED' && existing.expiryRecorded === true
            && existing.revocationRequested !== true
            && existing.executionConsumedAt === undefined && existing.claimId === undefined
            && existing.executionPermitId === undefined && existing.receipt === undefined
            && existing.workerId === undefined) {
          const t = time();
          if (t < existing.createdAt) return view(existing); // 时间倒退：无可信时间基准，不重开。
          if (t < grant.validFrom || t >= grant.validTo) fail('LEASE_REQUIRED');
          const cloudPath = `resident-face/${hash(nextId())}/${taskId}/portrait.jpg`;
          // 明确字段重建（不写 undefined、不清除执行/认领/消费标记——它们经上面守卫已确认为缺省）。
          existing = {
            ...route, _id: existing._id, schemaVersion: existing.schemaVersion,
            userId: existing.userId, openid: existing.openid, appid: existing.appid,
            deviceDocId: existing.deviceDocId, device: target, grant,
            configRevision: config.revision, storageNamespace: config.storageNamespace,
            cloudPath, employeeNo: existing.employeeNo, personName: existing.personName, roomNote: existing.roomNote,
            status: 'AWAITING_UPLOAD', revision: existing.revision + 1,
            expiresAt: Math.min(t + config.taskTtlMs, grant.validTo), createdAt: t, updatedAt: t,
          };
          await save(tx, existing, 'reprepare');
          return { ...view(existing), cloudPath, storageNamespace: existing.storageNamespace };
        }
        const result = view(existing);
        return existing.status === 'AWAITING_UPLOAD' ? { ...result, cloudPath: existing.cloudPath, storageNamespace: existing.storageNamespace } : result;
      }
      if (typeof user.name !== 'string' || !user.name.trim() || Buffer.byteLength(user.name) > 128 || /[\x00-\x1f\x7f]/.test(user.name)) fail('PROFILE_NAME_REQUIRED');
      const t = time(), cloudPath = `resident-face/${hash(user._id)}/${taskId}/portrait.jpg`;
      if (t < grant.validFrom || t >= grant.validTo) fail('LEASE_REQUIRED');
      const task = { _id: taskId, schemaVersion: 1, userId: user._id, openid: identity.openid, appid: identity.appid,
        ...route, deviceDocId: device._id, device: target, grant, configRevision: config.revision, storageNamespace: config.storageNamespace,
        cloudPath, employeeNo: `R${hash(taskId).slice(0, 31)}`,
        personName: user.name, roomNote: grant.houseId, status: 'AWAITING_UPLOAD', revision: 1,
        expiresAt: Math.min(t + config.taskTtlMs, grant.validTo), createdAt: t, updatedAt: t };
      await save(tx, task, 'prepare');
      return { ...view(task), cloudPath, storageNamespace: config.storageNamespace };
    });
  }
  async function create(event, identity) {
    return store.transaction(async tx => {
      let task = await tx.get(C.tasks, event.taskId);
      if (!task || task.userId !== identity.user._id) fail('TASK_FORBIDDEN');
      boundUser(await tx.get(C.users, task.userId), identity);
      task = await expire(tx, task);
      await current(tx, task);
      task = await expire(tx, task);
      if (event.fileId !== `cloud://${task.storageNamespace}/${task.cloudPath}`) fail('FILE_OWNERSHIP_INVALID');
      if (task.status === 'EXPIRED') return view(task);
      if (task.status !== 'AWAITING_UPLOAD') {
        if (task.fileId === event.fileId) return view(task);
        fail('TASK_NOT_UPLOADABLE');
      }
      const t = time();
      task = { ...task, fileId: event.fileId, consentRecordedAt: t, status: 'QUEUED', revision: task.revision + 1, updatedAt: t };
      await save(tx, task, 'queue'); return view(task);
    });
  }
  async function get(event, identity) {
    return store.transaction(async tx => {
      let task = await tx.get(C.tasks, event.taskId);
      if (!task || task.userId !== identity.user._id) fail('TASK_FORBIDDEN');
      boundUser(await tx.get(C.users, task.userId), identity);
      task = await expire(tx, task);
      if (ACTIVE.has(task.status) && task.status !== 'EXECUTING') {
        try { await current(tx, task); }
        catch { task = { ...task, status: 'INVALIDATED', revision: task.revision + 1, updatedAt: time() }; await save(tx, task, 'invalidate'); }
      }
      return view(task);
    });
  }
  function matchesGateway(task,event) {
    const d = task.device;
    return hash(JSON.stringify([task.gatewayIndex, task.gatewayRegistration, task.gatewayLibrary,
      d.deviceId,d.relayKey,d.bindingRevision,d.doorNo,d.expectedModel,d.planTemplateNo,d.timeZoneOffsetMinutes,
      d.accessPlanFingerprint])) === event.bindingHash;
  }
  async function claim(event) {
    cfg(await store.get(C.config, 'main'), true);
    const w = await worker(event);
    const gateway = event.action === 'gatewayClaim';
    if (gateway) gatewayWorker(w, event.devIndex);
    else if (w.gatewayIndex) fail('WORKER_UNAUTHORIZED');
    const filter = gateway ? { status:'QUEUED', gatewayIndex:event.devIndex, 'device.deviceId': w.deviceIds[0] } : { status:'QUEUED' };
    const candidates = await store.find(C.tasks, filter, 20);
    for (const candidate of candidates) {
      if (!w.deviceIds.includes(candidate.device.deviceId)) continue;
      const result = await store.transaction(async tx => {
        let task = await tx.get(C.tasks, candidate._id);
        if (!task || task.status !== 'QUEUED' || task.revision !== candidate.revision) return null;
        const actor = await worker(event, tx);
        if (!actor.deviceIds.includes(task.device.deviceId)) fail('WORKER_UNAUTHORIZED');
        const target = await tx.get(C.devices, task.deviceDocId);
        if (gateway) {
          gatewayWorker(actor, event.devIndex);
          if (actor.revision !== w.revision || target?.devIndex !== event.devIndex) fail('GATEWAY_CHANGED');
          if (!task.consentRecordedAt || task.fileId !== 'cloud://' + task.storageNamespace + '/' + task.cloudPath) {
            await save(tx,{ ...task,status:'INVALIDATED',revision:task.revision+1,updatedAt:time() },'invalid-file');
            return null;
          }
        } else if (target?.devIndex || task.gatewayIndex) return null;
        task = await expire(tx, task); if (task.status !== 'QUEUED') return null;
        let config;
        try { config = await current(tx, task, true); }
        catch (error) {
          if (!(error instanceof AccessError || error instanceof FaceAccessError)) throw error;
          if (['FACE_DISABLED','FACE_DISPATCH_DISABLED','FACE_CONFIGURATION_INVALID'].includes(error.code)) throw error;
          await save(tx, { ...task, status: 'INVALIDATED', revision: task.revision + 1, updatedAt: time() }, 'invalidate'); return null; }
        if (gateway && !matchesGateway(task,event)) fail('GATEWAY_LOCAL_MISMATCH');
        const t = time();
        task = { ...task, status: 'CLAIMED', workerId: actor._id, workerRevision: actor.revision, claimId: nextId(),
          claimExpiresAt: Math.min(t + config.claimTtlMs, task.expiresAt, task.grant.validTo), revision: task.revision + 1, updatedAt: t };
        if (t >= task.claimExpiresAt) return null;
        await save(tx, task, 'claim'); return job(task);
      });
      if (result) return { job: result };
    }
    return { job: null };
  }
  function claimed(task, event, actor, state) {
    if (task?.gatewayIndex) gatewayWorker(actor, task.gatewayIndex);
    if (!task || task.workerId !== actor._id || task.workerRevision !== actor.revision || task.claimId !== event.claimId
      || task.revision !== event.revision || task.status !== state || !actor.deviceIds.includes(task.device.deviceId)) fail('CLAIM_MISMATCH');
  }
  async function begin(event) {
    return store.transaction(async tx => {
      const actor = await worker(event, tx);
      let task = await tx.get(C.tasks, event.taskId); claimed(task, event, actor, 'CLAIMED');
      task = await expire(tx, task); if (task.status !== 'CLAIMED') return { denied: 'TASK_EXPIRED', task: view(task) };
      try { await current(tx, task, true); }
      catch { task = { ...task, status: 'INVALIDATED', revision: task.revision + 1, updatedAt: time() }; await save(tx, task, 'invalidate'); return { denied: 'AUTHORIZATION_CHANGED', task: view(task) }; }
      task = await expire(tx, task); if (task.status !== 'CLAIMED') return { denied: 'TASK_EXPIRED', task: view(task) };
      task = { ...task, status: 'EXECUTING', revision: task.revision + 1, executionRevision: task.revision + 1, updatedAt: time() };
      await save(tx, task, 'begin'); return { job: job(task) };
    });
  }
  async function report(event) {
    if (!OUTCOMES.includes(event.outcome)) fail('INVALID_OUTCOME');
    return store.transaction(async tx => {
      const actor = await worker(event, tx);
      let task = await tx.get(C.tasks, event.taskId);
      if (!task || task.workerId !== actor._id || task.workerRevision !== actor.revision || task.claimId !== event.claimId
        || task.executionRevision !== event.revision || !task.executionConsumedAt || task.executionPermitId !== event.executionPermitId
        || !actor.deviceIds.includes(task.device.deviceId)) fail('CLAIM_MISMATCH');
      if (task.gatewayIndex) gatewayWorker(actor,task.gatewayIndex);
      if (task.gatewayIndex && event.outcome === 'DEVICE_ENROLLMENT_CONFIRMED' && !task.gatewayCreatedAt) fail('GATEWAY_PERSON_UNVERIFIED');
      if (task.receipt) { if (task.receipt !== event.outcome) fail('REPORT_CONFLICT'); return view(task); }
      if (task.status !== 'EXECUTING' && !(task.status === 'UNKNOWN_NO_RETRY' && (task.expiryRecorded === true || task.executionBlocked === true))) fail('TASK_NOT_EXECUTING');
      // A worker receipt records an API fact only. It never establishes onsite/biometric success.
      task = { ...task, status: event.outcome, receipt: event.outcome, revision: task.revision + 1, updatedAt: time() };
      if (task.gatewayIntentAt) task.gatewayReconciliation = event.outcome === 'DEVICE_ENROLLMENT_CONFIRMED' ? 'CONFIRMED' : 'REVIEW_REQUIRED';
      if (event.outcome === 'DEVICE_ENROLLMENT_CONFIRMED') {
        // Persist the enrollment-selected face library so a later cleanup can delete
        // the exact old generation (FDID/faceLibType), never inferred from the live device.
        if (event.FDID !== undefined) task = { ...task, device: { ...task.device, FDID: event.FDID, faceLibType: event.faceLibType } };
        try { await current(tx, task, false); }
        catch {
          task.revocationRequested = true;
          const cleanupId = `c_${hash(`${task._id}\0post-dispatch-revocation`)}`;
          await tx.put(C.cleanup, cleanupId, { taskId: task._id, deviceId: task.device.deviceId, employeeNo: task.employeeNo,
            leaseId: task.grant.leaseId, status: 'PENDING_EXTERNAL', reason: 'AUTHORIZATION_CHANGED_AFTER_BEGIN', createdAt: time() });
        }
      }
      await save(tx, task, 'receipt'); return view(task);
    });
  }
  async function executionGate(event, consume) {
    return store.transaction(async tx => {
      const actor = await worker(event, tx);
      let task = await tx.get(C.tasks, event.taskId);
      claimed(task, event, actor, 'EXECUTING');
      if (task.revocationRequested) fail('AUTHORIZATION_CHANGED');
      if (consume && task.executionConsumedAt) fail('EXECUTION_ALREADY_CONSUMED');
      if (!consume && (!task.executionConsumedAt || task.executionPermitId !== event.executionPermitId)) fail('EXECUTION_PERMIT_INVALID');
      task = await expire(tx, task);
      if (task.status !== 'EXECUTING') return { denied: 'TASK_EXPIRED', task: view(task) };
      try { await current(tx, task, true); }
      catch { task = { ...task, status: 'UNKNOWN_NO_RETRY', executionBlocked: true, revision: task.revision + 1, updatedAt: time() }; await save(tx, task, 'execution-blocked'); return { denied: 'AUTHORIZATION_CHANGED', task: view(task) }; }
      task = await expire(tx, task);
      if (task.status !== 'EXECUTING') return { denied: 'TASK_EXPIRED', task: view(task) };
      if (event.action === 'gatewayIntent') {
        if (!task.gatewayIndex || task.gatewayIntentAt) fail('INTENT_CONFLICT');
        task = { ...task, gatewayIntentAt:time(), gatewayReconciliation:'PENDING' };
        await save(tx, task, 'gateway-intent');
      }
      if (consume) {
        task = { ...task, executionConsumedAt: time(), executionPermitId: nextId() };
        await save(tx, task, 'consume-execution');
      }
      return { job: job(task) };
    });
  }
  // Recording a write receipt must survive expiry/revocation. It confers no permit.
  async function recordCreated(event) {
    return store.transaction(async tx => {
      const task = await tx.get(C.tasks,event.taskId), actor = await worker(event,tx);
      gatewayWorker(actor,task?.gatewayIndex);
      if (!task.gatewayIntentAt || task.gatewayCreatedAt || task.workerId !== actor._id
        || task.workerRevision !== actor.revision || !actor.deviceIds.includes(task.device.deviceId)
        || task.claimId !== event.claimId || task.executionRevision !== event.revision
        || task.executionPermitId !== event.executionPermitId) fail('CLAIM_MISMATCH');
      await save(tx,{ ...task,gatewayPerson:true,gatewayCreatedAt:time(),gatewayReconciliation:'PERSON_ACK' },'gateway-person');
      return { recorded:true };
    });
  }
  function gatewayWorker(actor, index) {
    if (!index || actor.gatewayIndex !== index || actor.deviceIds.length !== 1) fail('WORKER_UNAUTHORIZED');
  }
  async function removalGate(tx, event, task) {
    const actor = await worker(event, tx);
    const config = await tx.get(C.config, 'main');
    if (config?.gatewayRemovalEnabled !== true || !task?.gatewayPerson
        || task.employeeNo !== 'R' + hash(task._id).slice(0,31)
        || !actor.deviceIds.includes(task.device.deviceId)) fail('REMOVAL_DISABLED');
    gatewayWorker(actor, task.gatewayIndex);
    return actor;
  }
  async function sweep(event) {
    const actor = await worker(event);
    gatewayWorker(actor, event.devIndex);
    if ((await store.get(C.config,'main'))?.gatewayRemovalEnabled !== true) fail('REMOVAL_DISABLED');
    const rows = await store.pageGateway(event.devIndex,event.cursor);
    let blocked = false;
    for (const row of rows) {
      if (row.removal || row.device.deviceId !== actor.deviceIds[0]) continue;
      const result = await store.transaction(async tx => {
        const task = await tx.get(C.tasks,row._id);
        if (!task?.gatewayPerson || task.removal || task.gatewayIndex !== event.devIndex) return;
        const owner = await removalGate(tx,event,task);
        const g = task.grant, at = time();
        // Only explicit server facts trigger cleanup. Lookup failures never imply termination.
        const lease = await tx.get('resident_leases',g.leaseId);
        const contract = await tx.get('tenancy_contracts',g.contractId);
        const binding = await tx.get('resident_device_bindings',task.deviceDocId);
        const terminated = lease && lease.userId === task.userId
          && revision(lease.revision) && lease.revision > g.leaseRevision && ['revoked','ended','expired','active'].includes(lease.status);
        const cancelled = contract && contract.userId === task.userId && contract.leaseId === g.leaseId
          && revision(contract.revision) && contract.revision >= g.contractRevision && ['revoked','cancelled','terminated','ended'].includes(contract.status);
        const unbound = binding && binding.deviceId === task.device.deviceId
          && revision(binding.revision) && binding.revision > g.bindingRevision && typeof binding.enabled === 'boolean';
        if (at < g.validTo && !terminated && !cancelled && !unbound) return;
        // Never race an in-flight biometric write. Expired, lost receipts require reconciliation.
        if (task.status === 'EXECUTING' && at < task.claimExpiresAt) return;
        if (!matchesGateway(task,event)) return { blocked:true };
        const removal = { claimId:nextId(), workerId:actor._id, workerRevision:owner.revision,
          status:'REMOVING', expiresAt:at + 60000 };
        const next = { ...task, revocationRequested:true, removal, revision:task.revision+1, updatedAt:at };
        await save(tx,next,'gateway-removing');
        return { taskId:task._id, claimId:removal.claimId, employeeNo:task.employeeNo,
          name:task.personName, device:task.device, gatewayIndex:task.gatewayIndex, gatewayRegistration:task.gatewayRegistration, gatewayLibrary:task.gatewayLibrary, grant:g };
      });
      if (result?.blocked) { blocked = true; continue; }
      if (result) return { cursor:row._id, removal:result, blocked };
    }
    return { cursor:rows.length === 10 ? rows.at(-1)._id : '', removal:null, blocked };
  }
  async function removal(event) {
    return store.transaction(async tx => {
      const task = await tx.get(C.tasks,event.taskId);
      const actor = await removalGate(tx,event,task);
      const r = task.removal;
      if (!r || r.status !== 'REMOVING' || r.claimId !== event.claimId || r.workerId !== actor._id
        || r.workerRevision !== actor.revision || !task.revocationRequested) fail('REMOVAL_CONFLICT');
      if (event.action === 'verifyRemoval') {
        if (time() >= r.expiresAt) fail('REMOVAL_EXPIRED');
        return { authorized:true };
      }
      const status = event.removed === true ? 'DEVICE_REMOVAL_CONFIRMED' : 'DEVICE_REMOVAL_UNKNOWN';
      await save(tx,{ ...task, gatewayPerson:event.removed !== true, removal:{ ...r, status },
        updatedAt:time(), revision:task.revision+1 },'gateway-removal-receipt');
      return { status };
    });
  }
  async function prepareCleanup(event) {
    return store.transaction(async tx => {
      const actor = await worker(event, tx), outbox = await tx.get(C.outbox, event.outboxId);
      let task = await tx.get(C.tasks, event.taskId);
      const leaseSource = outbox && outbox.kind === 'resident-access-revocation'
        && outbox.userId === task?.userId && outbox.leaseId === task?.grant?.leaseId
        && outbox.revokedGrantRevision === task?.grant?.leaseRevision;
      const deviceSource = outbox && outbox.kind === 'resident-device-revocation'
        && outbox.deviceDocId === task?.deviceDocId && outbox.deviceId === task?.device?.deviceId
        && outbox.revokedBindingRevision === task?.grant?.bindingRevision;
      if (!task || task.gatewayIndex || !actor.deviceIds.includes(task.device.deviceId) || !outbox || (!leaseSource && !deviceSource)
        || outbox.status !== 'PENDING_EXTERNAL'
        || !Array.isArray(outbox.actions) || !outbox.actions.includes('face-revoke')) fail('CLEANUP_SOURCE_INVALID');
      const cleanupId = `c_${hash(`${event.outboxId}\0${task._id}`)}`;
      const existing = await tx.get(C.cleanup, cleanupId);
      if (existing) return { cleanupId, status: existing.status, externalRemovalVerified: false };
      await tx.put(C.cleanup, cleanupId, { sourceOutboxId: event.outboxId, taskId: task._id, userId: task.userId,
        leaseId: task.grant.leaseId, deviceId: task.device.deviceId, deviceSnapshot: task.device,
        revokedGrantRevision: task.grant.leaseRevision, revokedBindingRevision: task.grant.bindingRevision, employeeNo: task.employeeNo,
        status: 'PENDING_EXTERNAL', createdAt: time() });
      if (['AWAITING_UPLOAD', 'QUEUED', 'CLAIMED'].includes(task.status)) task = { ...task, status: 'INVALIDATED' };
      task = { ...task, revocationRequested: true, revision: task.revision + 1, updatedAt: time() };
      await save(tx, task, 'revocation-pending');
      return { cleanupId, status: 'PENDING_EXTERNAL', externalRemovalVerified: false };
    });
  }
  async function reportCleanup(event) {
    return store.transaction(async tx => {
      const actor = await worker(event, tx);
      const cleanup = await tx.get(C.cleanup, event.cleanupId);
      // A receipt is scoped to the exact cleanup record created for this
      // task/outbox. The worker must still own the target device. Only an
      // explicit removed:true receipt may ever flip externalRemovalVerified.
      if (!cleanup || cleanup.sourceOutboxId !== event.outboxId || cleanup.taskId !== event.taskId
        || !actor.deviceIds.includes(cleanup.deviceId) || cleanup.status !== 'PENDING_EXTERNAL') fail('CLEANUP_STATE_INVALID');
      if (event.removed === true) {
        const updated = { ...cleanup, status: 'DEVICE_REMOVAL_CONFIRMED', externalRemovalVerified: true, removalConfirmedAt: time() };
        await tx.put(C.cleanup, event.cleanupId, updated);
        // Do NOT flip the whole resident_access_outbox: it may also carry
        // lock-password-revoke. Face-removal proof stays scoped to this record.
        return { cleanupId: event.cleanupId, status: updated.status, externalRemovalVerified: true };
      }
      if (event.removed === 'unknown') {
        const updated = { ...cleanup, status: 'DEVICE_REMOVAL_UNKNOWN', externalRemovalVerified: false };
        await tx.put(C.cleanup, event.cleanupId, updated);
        return { cleanupId: event.cleanupId, status: updated.status, externalRemovalVerified: false };
      }
      // removed === false: device reported it did not remove the record; keep
      // PENDING_EXTERNAL so a later attempt can still complete it.
      return { cleanupId: event.cleanupId, status: cleanup.status, externalRemovalVerified: false };
    });
  }
  return Object.freeze({ async handle(event, context) {
    const accepted = parse(event);
    if (['prepare', 'create', 'get'].includes(accepted.action)) {
      const identity = await tenant(context);
      return accepted.action === 'prepare' ? prepare(accepted, identity) : accepted.action === 'create' ? create(accepted, identity) : get(accepted, identity);
    }
    if (accepted.action === 'gatewaySweep') return sweep(accepted);
    if (['verifyRemoval','finishRemoval'].includes(accepted.action)) return removal(accepted);
    if (accepted.action === 'gatewayCreated') return recordCreated(accepted);
    if (accepted.action === 'gatewayIntent') return executionGate(accepted, false);
    if (accepted.action === 'gatewayClaim' || accepted.action === 'claim') return claim(accepted);
    if (accepted.action === 'begin') return begin(accepted);
    if (accepted.action === 'consumeExecution') return executionGate(accepted, true);
    if (accepted.action === 'verifyExecution') return executionGate(accepted, false);
    if (accepted.action === 'report') return report(accepted);
    if (accepted.action === 'reportCleanup') return reportCleanup(accepted);
    return prepareCleanup(accepted);
  } });
}
module.exports = { createService, FaceAccessError, COLLECTIONS: C, OUTCOMES };
