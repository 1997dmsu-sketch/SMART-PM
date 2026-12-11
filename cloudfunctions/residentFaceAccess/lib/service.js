'use strict';
// No network/SDK/media access. Actual enrollment remains a separately authorized worker action.
const { createHash, timingSafeEqual, randomUUID } = require('node:crypto');
const { types } = require('node:util');
const { authorizeAccess } = require('./access-policy');
const C = Object.freeze({ config: 'resident_face_config', tasks: 'resident_face_tasks', profiles: 'resident_face_profiles',
  workers: 'resident_face_workers', audit: 'resident_face_audit', cleanup: 'resident_face_cleanup', outbox: 'resident_access_outbox',
  users: 'users', devices: 'devices', rooms: 'rooms' });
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
const FIELDS = Object.freeze({ prepare: [], create: ['profileId', 'fileId', 'consent'], get: ['profileId'],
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
  for (const key of ['deviceId', 'taskId', 'profileId', 'workerId', 'claimId', 'outboxId', 'executionPermitId', 'cleanupId']) if (Object.hasOwn(result, key) && !id(result[key])) fail('INVALID_INPUT');
  if (Object.hasOwn(result, 'revision') && (!revision(result.revision) || result.revision < 1)) fail('INVALID_INPUT');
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
    || !Number.isSafeInteger(device.timeZoneOffsetMinutes) || device.timeZoneOffsetMinutes < -720 || device.timeZoneOffsetMinutes > 840
    || typeof device.devIndex !== 'string' || !/^[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/.test(device.devIndex)) fail('PLAN_BINDING_INVALID');
  return Object.fromEntries(['deviceId', 'relayKey', 'bindingRevision', 'doorNo', 'expectedModel', 'planTemplateNo', 'accessPlanFingerprint', 'timeZoneOffsetMinutes', 'devIndex'].map(k => [k, device[k]]));
}
function view(task) {
  return { taskId: task._id, deviceId: task.device && task.device.deviceId, status: task.status,
    validFrom: task.grant.validFrom, validTo: task.grant.validTo, expiresAt: task.expiresAt,
    dailyHours: '24x7', siteVerification: 'PENDING', biometricIdentityVerified: false, retryAllowed: false,
    deviceRegistrationConfirmed: task.status === 'DEVICE_ENROLLMENT_CONFIRMED', revocationRequested: task.revocationRequested === true };
}
function job(task) {
  return { taskId: task._id, status: task.status, grant: task.grant, device: task.device, employeeNo: task.employeeNo,
    name: task.personName, room: task.roomNote, fileId: task.fileId, claimId: task.claimId, revision: task.revision,
    claimExpiresAt: task.claimExpiresAt, expiresAt: task.expiresAt, validityMode: 'fixed', dailyHours: '24x7', siteVerification: 'PENDING',
    ...(task.executionPermitId ? { executionPermitId: task.executionPermitId } : {}) };
}
// One photo source per resident, one stable employee number across every gate.
const profileIdFor = userId => `pf_${userId}`;
// 房号 + 3位序号顺延：同一房号住户依次 001/002/...，房号清洗为设备可接受的纯字母数字。
function sanitizeRoomNo(value) {
  const cleaned = String(value || '').replace(/[^A-Za-z0-9]/g, '');
  return cleaned || 'R';
}
function employeeNoFor(roomNo, seq) {
  return `${roomNo}${String(seq).padStart(3, '0')}`;
}
const taskIdFor = (userId, grant, deviceId) => `f_${hash(`${userId}\0${grant.leaseId}\0${grant.leaseRevision}\0${grant.headRevision}\0${grant.contractRevision}\0${grant.bindingRevision}\0${deviceId}`)}`;
// Candidate main gates are enumerated outside the transaction (CloudBase
// transactions expose point reads only); each is re-read and re-authorized
// inside it below.
async function candidateGates(store) {
  const devices = await store.find(C.devices, {}, 501);
  return devices.filter(device => device && device.platform === 'hikvision' && device.type === 'main' && device.houseId === 'public');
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
    const candidates = await candidateGates(store);
    const existingProfiles = await store.find(C.profiles, {}, 501);
    return store.transaction(async tx => {
      const config = cfg(await tx.get(C.config, 'main'));
      const user = boundUser(await tx.get(C.users, identity.user._id), identity);
      if (typeof user.name !== 'string' || !user.name.trim() || Buffer.byteLength(user.name) > 128 || /[\x00-\x1f\x7f]/.test(user.name)) fail('PROFILE_NAME_REQUIRED');
      const t = time();
      const gates = [];
      for (const candidate of candidates) {
        const device = await tx.get(C.devices, candidate._id);
        if (!device) continue;
        // Plan validity is a fail-closed config check before authorization: a
        // broken face plan must surface as PLAN_BINDING_INVALID, not be skipped.
        const target = plan(device);
        let grant; try { grant = await authorizeAccess({ store: tx, user, device, now: t }); } catch { continue; }
        if (t < grant.validFrom || t >= grant.validTo) continue;
        gates.push({ device, target, grant });
      }
      if (!gates.length) fail('LEASE_REQUIRED');
      const profileId = profileIdFor(user._id);
      const firstGrant = gates[0].grant;
      const room = await tx.get(C.rooms, firstGrant.roomId);
      const roomNo = sanitizeRoomNo(room && typeof room.roomNo === 'string' ? room.roomNo : firstGrant.houseId);
      let seq = 1;
      for (const p of existingProfiles) {
        if (!p || p.userId === user._id || typeof p.employeeNo !== 'string') continue;
        const m = new RegExp(`^${roomNo}(\\d{3})$`).exec(p.employeeNo);
        if (m) seq = Math.max(seq, Number(m[1]) + 1);
      }
      const employeeNo = employeeNoFor(roomNo, seq);
      const cloudPath = `resident-face/${hash(user._id)}/portrait.jpg`;
      const profileExpiresAt = Math.min(t + config.taskTtlMs, ...gates.map(g => g.grant.validTo));
      let profile = await tx.get(C.profiles, profileId);
      if (!profile || profile.userId !== user._id) {
        profile = { _id: profileId, schemaVersion: 1, userId: user._id, openid: identity.openid, appid: identity.appid,
          employeeNo, cloudPath, storageNamespace: config.storageNamespace, configRevision: config.revision,
          status: 'AWAITING_UPLOAD', revision: 1, taskIds: [], expiresAt: profileExpiresAt, createdAt: t, updatedAt: t };
        await tx.put(C.profiles, profileId, profile);
      } else {
        const reopen = profile.status === 'AWAITING_UPLOAD' && profile.expiresAt <= t;
        const renumber = profile.employeeNo !== employeeNo;
        if (reopen || renumber) {
          profile = { ...profile, employeeNo, expiresAt: reopen ? profileExpiresAt : profile.expiresAt, updatedAt: t };
          await tx.put(C.profiles, profileId, profile);
        }
      }
      const taskIds = [];
      const tasks = [];
      let reprepared = false;
      for (const { device, target, grant } of gates) {
        const taskId = taskIdFor(user._id, grant, device.deviceId);
        let task = await tx.get(C.tasks, taskId);
        if (task) {
          if (task.userId !== user._id) fail('TASK_CONFLICT');
          task = await expire(tx, task);
          if (['EXPIRED', 'INVALIDATED', 'UNKNOWN_NO_RETRY', 'FAILED'].includes(task.status)) {
            task = { ...task, status: 'AWAITING_UPLOAD', revision: task.revision + 1,
              grant, device: target, employeeNo, configRevision: config.revision,
              storageNamespace: config.storageNamespace,
              expiresAt: Math.min(t + config.taskTtlMs, grant.validTo), updatedAt: t, createdAt: t,
              fileId: undefined, consentRecordedAt: undefined,
              claimId: undefined, claimExpiresAt: undefined, workerId: undefined, workerRevision: undefined,
              executionRevision: undefined, executionConsumedAt: undefined, executionPermitId: undefined,
              executionBlocked: undefined, expiryRecorded: undefined, receipt: undefined };
            await save(tx, task, 'reprepare');
            reprepared = true;
          }
        } else {
          task = { _id: taskId, schemaVersion: 1, profileId, userId: user._id, openid: identity.openid, appid: identity.appid,
            deviceDocId: device._id, device: target, grant, employeeNo, configRevision: config.revision,
            storageNamespace: config.storageNamespace, personName: user.name, roomNote: grant.houseId,
            status: 'AWAITING_UPLOAD', revision: 1,
            expiresAt: Math.min(t + config.taskTtlMs, grant.validTo), createdAt: t, updatedAt: t };
          await save(tx, task, 'prepare');
        }
        taskIds.push(taskId);
        tasks.push(view(task));
      }
      // If the profile claims uploaded but no task is actually in flight or
      // confirmed, reset it so the owner can upload again.
      const anyActive = tasks.some(task => ['QUEUED', 'CLAIMED', 'EXECUTING', 'DEVICE_ENROLLMENT_CONFIRMED'].includes(task.status));
      if (profile.status === 'QUEUED' && !anyActive) {
        profile = { ...profile, status: 'AWAITING_UPLOAD', fileId: undefined, consentRecordedAt: undefined,
          expiresAt: profileExpiresAt, updatedAt: t };
      }
      const nextProfile = { ...profile, taskIds, updatedAt: t };
      await tx.put(C.profiles, profileId, nextProfile);
      const first = gates[0].grant;
      return { profileId, status: nextProfile.status, cloudPath, storageNamespace: config.storageNamespace,
        validFrom: first.validFrom, validTo: first.validTo, expiresAt: nextProfile.expiresAt,
        tasks, dailyHours: '24x7', siteVerification: 'PENDING', biometricIdentityVerified: false, retryAllowed: false };
    });
  }
  async function create(event, identity) {
    return store.transaction(async tx => {
      const profile = await tx.get(C.profiles, event.profileId);
      if (!profile || profile.userId !== identity.user._id) fail('PROFILE_FORBIDDEN');
      const user = boundUser(await tx.get(C.users, profile.userId), identity);
      const config = cfg(await tx.get(C.config, 'main'));
      if (config.revision !== profile.configRevision || config.storageNamespace !== profile.storageNamespace) fail('FACE_CONFIGURATION_CHANGED');
      if (event.fileId !== `cloud://${profile.storageNamespace}/${profile.cloudPath}`) fail('FILE_OWNERSHIP_INVALID');
      const t = time();
      if (profile.fileId && profile.status === 'QUEUED') return await profileState(tx, profile);
      for (const taskId of (Array.isArray(profile.taskIds) ? profile.taskIds : [])) {
        let current = await tx.get(C.tasks, taskId);
        if (!current) continue;
        current = await expire(tx, current);
        if (current.status !== 'AWAITING_UPLOAD') continue;
        current = { ...current, fileId: event.fileId, consentRecordedAt: t, status: 'QUEUED', revision: current.revision + 1, updatedAt: t };
        await save(tx, current, 'queue');
      }
      const next = { ...profile, fileId: event.fileId, consentRecordedAt: t, status: 'QUEUED', revision: profile.revision + 1, updatedAt: t };
      await tx.put(C.profiles, profile._id, next);
      return await profileState(tx, next);
    });
  }
  async function profileState(tx, profile) {
    const states = [];
    for (const taskId of (Array.isArray(profile.taskIds) ? profile.taskIds : [])) {
      let task = await tx.get(C.tasks, taskId);
      if (!task) continue;
      task = await expire(tx, task);
      if (ACTIVE.has(task.status) && task.status !== 'EXECUTING') {
        try { await current(tx, task); }
        catch { task = { ...task, status: 'INVALIDATED', revision: task.revision + 1, updatedAt: time() }; await save(tx, task, 'invalidate'); }
      }
      states.push(view(task));
    }
    return { profileId: profile._id, status: profile.status, fileIdUploaded: Boolean(profile.fileId),
      cloudPath: profile.cloudPath, storageNamespace: profile.storageNamespace,
      tasks: states, dailyHours: '24x7', siteVerification: 'PENDING', biometricIdentityVerified: false, retryAllowed: false };
  }
  async function get(event, identity) {
    return store.transaction(async tx => {
      const profile = await tx.get(C.profiles, event.profileId);
      if (!profile || profile.userId !== identity.user._id) fail('PROFILE_FORBIDDEN');
      boundUser(await tx.get(C.users, profile.userId), identity);
      return await profileState(tx, profile);
    });
  }
  async function claim(event) {
    cfg(await store.get(C.config, 'main'), true);
    const w = await worker(event);
    const candidates = await store.find(C.tasks, { status: 'QUEUED' }, 20);
    for (const candidate of candidates) {
      if (!w.deviceIds.includes(candidate.device.deviceId)) continue;
      const result = await store.transaction(async tx => {
        let task = await tx.get(C.tasks, candidate._id);
        if (!task || task.status !== 'QUEUED' || task.revision !== candidate.revision) return null;
        const actor = await worker(event, tx);
        if (!actor.deviceIds.includes(task.device.deviceId)) fail('WORKER_UNAUTHORIZED');
        task = await expire(tx, task); if (task.status !== 'QUEUED') return null;
        let config;
        try { config = await current(tx, task, true); }
        catch { await save(tx, { ...task, status: 'INVALIDATED', revision: task.revision + 1, updatedAt: time() }, 'invalidate'); return null; }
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
      if (task.receipt) { if (task.receipt !== event.outcome) fail('REPORT_CONFLICT'); return view(task); }
      if (task.status !== 'EXECUTING' && !(task.status === 'UNKNOWN_NO_RETRY' && (task.expiryRecorded === true || task.executionBlocked === true))) fail('TASK_NOT_EXECUTING');
      // A worker receipt records an API fact only. It never establishes onsite/biometric success.
      task = { ...task, status: event.outcome, receipt: event.outcome, revision: task.revision + 1, updatedAt: time() };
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
      if (consume && task.executionConsumedAt) fail('EXECUTION_ALREADY_CONSUMED');
      if (!consume && (!task.executionConsumedAt || task.executionPermitId !== event.executionPermitId)) fail('EXECUTION_PERMIT_INVALID');
      task = await expire(tx, task);
      if (task.status !== 'EXECUTING') return { denied: 'TASK_EXPIRED', task: view(task) };
      try { await current(tx, task, true); }
      catch { task = { ...task, status: 'UNKNOWN_NO_RETRY', executionBlocked: true, revision: task.revision + 1, updatedAt: time() }; await save(tx, task, 'execution-blocked'); return { denied: 'AUTHORIZATION_CHANGED', task: view(task) }; }
      task = await expire(tx, task);
      if (task.status !== 'EXECUTING') return { denied: 'TASK_EXPIRED', task: view(task) };
      if (consume) {
        task = { ...task, executionConsumedAt: time(), executionPermitId: nextId() };
        await save(tx, task, 'consume-execution');
      }
      return { job: job(task) };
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
      if (!task || !actor.deviceIds.includes(task.device.deviceId) || !outbox || (!leaseSource && !deviceSource)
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
    if (accepted.action === 'claim') return claim(accepted);
    if (accepted.action === 'begin') return begin(accepted);
    if (accepted.action === 'consumeExecution') return executionGate(accepted, true);
    if (accepted.action === 'verifyExecution') return executionGate(accepted, false);
    if (accepted.action === 'report') return report(accepted);
    if (accepted.action === 'reportCleanup') return reportCleanup(accepted);
    return prepareCleanup(accepted);
  } });
}
module.exports = { createService, FaceAccessError, COLLECTIONS: C, OUTCOMES };
