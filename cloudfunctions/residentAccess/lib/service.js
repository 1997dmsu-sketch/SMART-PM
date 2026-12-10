'use strict';
const { createHash } = require('node:crypto');
const { types } = require('node:util');
const { COLLECTIONS: C, AccessError, id, revision, timestamp, dataObject, trustedUser,
  deviceTarget, sameTarget, validHead, activeLease } = require('./policy');
const fail = code => { throw new AccessError(code); };
const hash = text => createHash('sha256').update(text).digest('hex');
const METHODS = Object.freeze({
  setDeviceBinding: ['action', 'requestId', 'deviceDocId', 'roomId', 'communityId', 'enabled', 'expectedRevision'],
  confirmResidency: ['action', 'requestId', 'leaseId', 'contractId', 'userId', 'roomId', 'qualification',
    'signedAt', 'evidenceRef', 'validFrom', 'validTo', 'expectedLeaseRevision', 'expectedContractRevision', 'expectedHeadRevision'],
  revoke: ['action', 'requestId', 'leaseId', 'expectedLeaseRevision', 'expectedHeadRevision', 'reason'],
  end: ['action', 'requestId', 'leaseId', 'expectedLeaseRevision', 'expectedHeadRevision', 'reason'],
  expire: ['action', 'requestId', 'leaseIds'],
  getMyResidencies: ['action'],
});
function input(event) {
  if (!dataObject(event)) fail('INVALID_INPUT');
  const action = Object.getOwnPropertyDescriptor(event, 'action')?.value;
  if (typeof action !== 'string' || !Object.hasOwn(METHODS, action)) fail('INVALID_INPUT');
  const fields = METHODS[action];
  for (const key of Object.keys(event)) {
    if (key === 'tcbContext' || key === 'userInfo') continue;
    if (!fields.includes(key)) fail('INVALID_INPUT');
  }
  const result = Object.fromEntries(fields.filter(key => Object.hasOwn(event, key)).map(key => [key, event[key]]));
  if (action !== 'getMyResidencies' && !id(result.requestId)) fail('INVALID_INPUT');
  if (action === 'expire') {
    const list = result.leaseIds;
    if (!Array.isArray(list) || types.isProxy(list) || list.length < 1 || list.length > 16
      || Reflect.ownKeys(list).length !== list.length + 1 || !Array.from({ length: list.length }, (_, i) => {
        const field = Object.getOwnPropertyDescriptor(list, String(i));
        return field && field.enumerable && Object.hasOwn(field, 'value') && id(field.value);
      }).every(Boolean)) fail('INVALID_INPUT');
  }
  return result;
}
function context(value) {
  if (!dataObject(value) || !id(value.OPENID) || !id(value.APPID)) fail('IDENTITY_REQUIRED');
  return { openid: value.OPENID, appId: value.APPID };
}
function currentUser(user, trusted, admin = false) {
  return user && id(user._id) && user._openid === trusted.openid && user.wechatAppId === trusted.appId
    && user.disabled !== true && user.enabled !== false && (!admin || user.role === 'admin');
}
function matchRevision(record, expected) {
  if (!Number.isSafeInteger(expected) || expected < 0 || (record ? record.revision !== expected : expected !== 0)) fail('REVISION_CONFLICT');
}
function requiredId(value) { if (!id(value)) fail('INVALID_INPUT'); return value; }
function safeText(value, maximum) {
  return typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= maximum
    && !/[\x00-\x1f\x7f]/.test(value);
}
function validRoom(room) {
  return room && id(room._id) && id(room.houseId) && room.houseId !== 'public' && id(room.communityId)
    && room.disabled !== true && room.enabled !== false;
}
function createResidentAccessService({ store, now = Date.now } = {}) {
  if (!store || !['get', 'find', 'transaction'].every(key => typeof store[key] === 'function')) throw Error('INVALID_ACCESS_STORE');
  const time = () => { const value = now(); if (!timestamp(value)) fail('CLOCK_UNAVAILABLE'); return value; };
  async function actor(trusted) {
    const rows = await store.find(C.users, { _openid: trusted.openid }, 2);
    if (!Array.isArray(rows) || rows.length !== 1 || !currentUser(rows[0], trusted)) fail('IDENTITY_UNVERIFIED');
    return rows[0];
  }
  async function transaction(event, trusted, observed, work) {
    const auditId = `admin_${hash(`${observed._id}\0${event.requestId}`)}`;
    const fingerprint = hash(JSON.stringify(Object.fromEntries(Object.entries(event).sort(([a], [b]) => a.localeCompare(b)))));
    return store.transaction(async tx => {
      const admin = await tx.get(C.users, observed._id);
      if (!currentUser(admin, trusted, true)) fail('ADMIN_REQUIRED');
      await verifyIdentity(tx, trusted, admin);
      const prior = await tx.get(C.audit, auditId);
      if (prior) {
        if (prior.fingerprint !== fingerprint || prior.actorId !== admin._id) fail('REQUEST_ID_CONFLICT');
        return structuredClone(prior.result);
      }
      const at = time();
      const result = await work(tx, at);
      await tx.put(C.audit, auditId, { schemaVersion: 1, actorId: admin._id, action: event.action,
        requestId: event.requestId, fingerprint, result, createdAt: at });
      return result;
    });
  }
  async function verifyIdentity(tx, trusted, user) {
    const identity = await tx.get('tenant_auth_identities', `wx_${hash(`${trusted.appId}\0${trusted.openid}`)}`);
    if (!identity || identity.appId !== trusted.appId || identity.openid !== trusted.openid || identity.userId !== user._id) fail('IDENTITY_UNVERIFIED');
  }
  async function cleanup(tx, lease, nextRevision, at, reason) {
    const cleanupId = `revoke_${hash(`${lease._id}\0${nextRevision}`)}`;
    if (await tx.get(C.outbox, cleanupId)) fail('ACCESS_STATE_INVALID');
    await tx.put(C.outbox, cleanupId, { schemaVersion: 1, kind: 'resident-access-revocation', status: 'PENDING_EXTERNAL',
      leaseId: lease._id, userId: lease.userId, roomId: lease.roomId, houseId: lease.houseId,
      communityId: lease.communityId, leaseRevision: nextRevision, revokedGrantRevision: lease.revision, reason,
      actions: ['face-revoke', 'lock-password-revoke'], createdAt: at, updatedAt: at });
    return cleanupId;
  }
  async function binding(tx, event, at) {
    requiredId(event.deviceDocId);
    if (typeof event.enabled !== 'boolean') fail('INVALID_INPUT');
    const device = await tx.get(C.devices, event.deviceDocId);
    const target = deviceTarget(device);
    const previous = await tx.get(C.bindings, event.deviceDocId);
    matchRevision(previous, event.expectedRevision);
    let roomId = null, houseId = 'public', communityId;
    const scope = device.type === 'main' ? 'main' : 'unit';
    if (scope === 'unit') {
      if (event.communityId !== undefined) fail('INVALID_INPUT');
      const room = await tx.get(C.rooms, requiredId(event.roomId));
      if (!validRoom(room) || room.houseId !== device.houseId) fail('ROOM_BINDING_INVALID');
      roomId = room._id; houseId = room.houseId; communityId = room.communityId;
    } else {
      if (event.roomId !== undefined) fail('INVALID_INPUT');
      communityId = requiredId(event.communityId);
      const community = await tx.get('property_catalog', communityId);
      if (!community || community._id !== communityId || community.kind !== 'community') fail('COMMUNITY_REQUIRED');
    }
    const next = { schemaVersion: 1, deviceDocId: device._id, deviceId: device.deviceId, platform: device.platform,
      scope, roomId, houseId, communityId, enabled: event.enabled, revision: (previous?.revision || 0) + 1,
      target, updatedAt: at };
    await tx.put(C.bindings, device._id, next);
    let cleanupId = null;
    if (previous) {
      cleanupId = `device_revoke_${hash(`${device._id}\0${next.revision}`)}`;
      if (await tx.get(C.outbox, cleanupId)) fail('ACCESS_STATE_INVALID');
      await tx.put(C.outbox, cleanupId, { schemaVersion: 1, kind: 'resident-device-revocation', status: 'PENDING_EXTERNAL',
        deviceDocId: device._id, deviceId: previous.deviceId, platform: previous.platform,
        roomId: previous.roomId, houseId: previous.houseId, communityId: previous.communityId,
        revokedBindingRevision: previous.revision, oldBindingRevision: previous.revision,
        newBindingRevision: next.revision, reason: 'device-binding-updated',
        actions: ['face-revoke', 'lock-password-revoke'], createdAt: at, updatedAt: at });
    }
    return { deviceDocId: device._id, bindingRevision: next.revision, enabled: next.enabled, cleanupId };
  }
  async function projectHouses(tx, user, head, at, replacement) {
    const managed = new Set();
    for (const leaseId of head.leaseIds) {
      const lease = replacement && replacement._id === leaseId ? replacement : await tx.get(C.leases, leaseId);
      if (!lease || lease.userId !== user._id) fail('ACCESS_STATE_INVALID');
      if (activeLease(lease, user._id, at)) managed.add(lease.houseId);
    }
    // Preserve unrelated existing bindings. This compatibility projection is not
    // an authorization source: all execution paths must call authorizeAccess.
    const oldManaged = Array.isArray(user.residentManagedHouses) ? user.residentManagedHouses : [];
    const legacy = (Array.isArray(user.houses) ? user.houses : []).filter(value => id(value) && !oldManaged.includes(value));
    await tx.put(C.users, user._id, { ...user, houses: [...new Set([...legacy, ...managed])],
      residentManagedHouses: [...managed], residentAccessRevision: head.revision, updatedAt: at });
  }
  async function confirm(tx, event, at) {
    for (const key of ['leaseId', 'contractId', 'userId', 'roomId']) requiredId(event[key]);
    if (!['signed', 'checked_in'].includes(event.qualification) || !timestamp(event.signedAt) || event.signedAt > at
      || !safeText(event.evidenceRef, 256) || !timestamp(event.validFrom) || !timestamp(event.validTo)
      || event.validFrom >= event.validTo || event.validTo <= at) fail('INVALID_LEASE');
    const user = await tx.get(C.users, event.userId);
    if (!trustedUser(user) || !id(user.wechatAppId)) fail('VERIFIED_RESIDENT_REQUIRED');
    await verifyIdentity(tx, { appId: user.wechatAppId, openid: user._openid }, user);
    const room = await tx.get(C.rooms, event.roomId);
    if (!validRoom(room)) fail('ROOM_BINDING_INVALID');
    const lease = await tx.get(C.leases, event.leaseId);
    const contract = await tx.get(C.contracts, event.contractId);
    let head = await tx.get(C.heads, event.userId);
    matchRevision(lease, event.expectedLeaseRevision); matchRevision(contract, event.expectedContractRevision);
    matchRevision(head, event.expectedHeadRevision);
    if (head && !validHead(head, user._id)) fail('ACCESS_STATE_INVALID');
    if (lease && (lease.status !== 'active' || lease.userId !== user._id || lease.roomId !== room._id
      || lease.contractId !== event.contractId)) fail('LEASE_IMMUTABLE');
    if (contract && (contract.leaseId !== event.leaseId || contract.userId !== user._id || contract.roomId !== room._id
      || contract.status !== 'confirmed')) fail('CONTRACT_IMMUTABLE');
    head ||= { _id: user._id, userId: user._id, revision: 0, leaseIds: [] };
    if (lease && !head.leaseIds.includes(lease._id)) fail('ACCESS_STATE_INVALID');
    for (const otherId of head.leaseIds) {
      if (otherId === event.leaseId) continue;
      const other = await tx.get(C.leases, otherId);
      if (!other || other.userId !== user._id) fail('ACCESS_STATE_INVALID');
      if (other.status === 'active' && other.roomId === room._id && other.validFrom < event.validTo && event.validFrom < other.validTo) fail('LEASE_OVERLAP');
    }
    const ids = head.leaseIds.includes(event.leaseId) ? head.leaseIds : [...head.leaseIds, event.leaseId];
    if (ids.length > 32) fail('LEASE_LIMIT');
    const nextContract = { schemaVersion: 1, leaseId: event.leaseId, userId: user._id, roomId: room._id,
      houseId: room.houseId, communityId: room.communityId, status: 'confirmed', qualification: event.qualification,
      signedAt: event.signedAt, evidenceRef: event.evidenceRef, validFrom: event.validFrom, validTo: event.validTo,
      revision: (contract?.revision || 0) + 1, updatedAt: at };
    const nextLease = { _id: event.leaseId, schemaVersion: 1, userId: user._id, roomId: room._id,
      houseId: room.houseId, communityId: room.communityId, contractId: event.contractId,
      contractRevision: nextContract.revision, qualification: event.qualification, status: 'active',
      validFrom: event.validFrom, validTo: event.validTo, revision: (lease?.revision || 0) + 1, updatedAt: at };
    const nextHead = { userId: user._id, revision: head.revision + 1, leaseIds: ids, updatedAt: at };
    await tx.put(C.contracts, event.contractId, nextContract);
    await tx.put(C.leases, event.leaseId, nextLease);
    await tx.put(C.heads, user._id, nextHead);
    await projectHouses(tx, user, nextHead, at, nextLease);
    // Changing an existing lease invalidates previously provisioned snapshots.
    // External cleanup is a durable request, not an assertion about hardware.
    const cleanupId = lease ? await cleanup(tx, lease, nextLease.revision, at, 'lease-updated') : null;
    return { leaseId: event.leaseId, leaseRevision: nextLease.revision, contractRevision: nextContract.revision,
      headRevision: nextHead.revision, status: 'active', validFrom: event.validFrom, validTo: event.validTo,
      cleanupId, physicalAccessVerified: false };
  }
  async function terminate(tx, lease, at, status, reason, expectedHeadRevision) {
    if (!lease || !id(lease._id) || !id(lease.userId) || !revision(lease.revision)
      || !id(lease.roomId) || !id(lease.houseId) || !id(lease.communityId)) fail('LEASE_NOT_FOUND');
    if (lease.status !== 'active') fail('LEASE_TERMINAL');
    const user = await tx.get(C.users, lease.userId);
    const head = await tx.get(C.heads, lease.userId);
    if (!user || !validHead(head, lease.userId) || !head.leaseIds.includes(lease._id)) fail('ACCESS_STATE_INVALID');
    if (expectedHeadRevision !== undefined) matchRevision(head, expectedHeadRevision);
    const nextLease = { ...lease, status, revision: lease.revision + 1, endedAt: at, updatedAt: at };
    const nextHead = { ...head, revision: head.revision + 1, leaseIds: head.leaseIds.filter(value => value !== lease._id), updatedAt: at };
    await tx.put(C.leases, lease._id, nextLease);
    await tx.put(C.heads, lease.userId, nextHead);
    await projectHouses(tx, user, nextHead, at, nextLease);
    const cleanupId = await cleanup(tx, lease, nextLease.revision, at, reason);
    return { leaseId: lease._id, leaseRevision: nextLease.revision, headRevision: nextHead.revision,
      status, cleanupId, cleanupStatus: 'PENDING_EXTERNAL', physicalRevocationVerified: false };
  }
  async function handle(raw, trustedContext) {
    const event = input(raw); const trusted = context(trustedContext); const observed = await actor(trusted);
    if (event.action === 'getMyResidencies') {
      return store.transaction(async tx => {
        const user = await tx.get(C.users, observed._id);
        if (!currentUser(user, trusted) || !trustedUser(user)) fail('IDENTITY_UNVERIFIED');
        await verifyIdentity(tx, trusted, user);
        const head = await tx.get(C.heads, user._id);
        if (!head) return { residences: [] };
        if (!validHead(head, user._id)) fail('ACCESS_STATE_INVALID');
        const residences = [];
        for (const leaseId of head.leaseIds) {
          const lease = await tx.get(C.leases, leaseId);
          if (!lease || lease.userId !== user._id) fail('ACCESS_STATE_INVALID');
          residences.push({ leaseId, roomId: lease.roomId, houseId: lease.houseId, status: lease.status,
            validFrom: lease.validFrom, validTo: lease.validTo, qualification: lease.qualification, revision: lease.revision,
            withinLeaseWindow: activeLease(lease, user._id, time()), physicalAccessVerified: false });
        }
        return { residences, headRevision: head.revision };
      });
    }
    return transaction(event, trusted, observed, async (tx, at) => {
      if (event.action === 'setDeviceBinding') return binding(tx, event, at);
      if (event.action === 'confirmResidency') return confirm(tx, event, at);
      if (event.action === 'expire') {
        if (!Array.isArray(event.leaseIds) || event.leaseIds.length < 1 || event.leaseIds.length > 16
          || !event.leaseIds.every(id) || new Set(event.leaseIds).size !== event.leaseIds.length) fail('INVALID_INPUT');
        const results = [];
        for (const leaseId of event.leaseIds) {
          const lease = await tx.get(C.leases, leaseId);
          if (!lease) fail('LEASE_NOT_FOUND');
          if (lease.status === 'active' && timestamp(lease.validTo) && at >= lease.validTo) results.push(await terminate(tx, lease, at, 'expired', 'lease-expired'));
          else results.push({ leaseId, status: lease.status, changed: false });
        }
        return { results };
      }
      if (!safeText(event.reason, 128)) fail('INVALID_INPUT');
      const lease = await tx.get(C.leases, requiredId(event.leaseId));
      matchRevision(lease, event.expectedLeaseRevision);
      if (!Number.isSafeInteger(event.expectedHeadRevision) || event.expectedHeadRevision < 1) fail('INVALID_INPUT');
      return terminate(tx, lease, at, event.action === 'revoke' ? 'revoked' : 'ended', event.reason, event.expectedHeadRevision);
    });
  }
  return Object.freeze({ handle });
}
module.exports = { createResidentAccessService, METHODS };
