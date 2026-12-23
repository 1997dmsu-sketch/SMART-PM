'use strict';
// Canonical, SDK-free policy. Independently deployed functions vendor this file.
const { types } = require('node:util');
const COLLECTIONS = Object.freeze({ users: 'users', rooms: 'rooms', devices: 'devices',
  leases: 'resident_leases', heads: 'resident_access_heads', bindings: 'resident_device_bindings',
  contracts: 'tenancy_contracts', audit: 'resident_access_audit', outbox: 'resident_access_outbox' });
class AccessError extends Error { constructor(code) { super(code); this.code = code; this.name = 'AccessError'; } }
const deny = code => { throw new AccessError(code); };
function id(value) { return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value); }
function revision(value) { return Number.isSafeInteger(value) && value >= 1; }
function timestamp(value) { return Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000; }
function plain(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && !types.isProxy(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}
function dataObject(value) {
  return plain(value) && Reflect.ownKeys(value).every(key => typeof key === 'string'
    && Object.getOwnPropertyDescriptor(value, key).enumerable
    && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'));
}
function trustedUser(user) {
  return plain(user) && id(user._id) && id(user._openid) && id(user.wechatAppId) && user.disabled !== true && user.enabled !== false
    && timestamp(user.phoneBoundAt) && typeof user.phone === 'string' && /^[0-9+]{5,32}$/.test(user.phone);
}
function deviceTarget(device) {
  if (!plain(device) || !id(device._id) || !id(device.deviceId) || !id(device.houseId)
    || device.disabled === true || device.enabled === false) deny('DEVICE_BINDING_INVALID');
  const result = { platform: device.platform, deviceId: device.deviceId, houseId: device.houseId, type: device.type };
  if (device.platform === 'ttlock') {
    if (device.type !== 'unit' || device.houseId === 'public' || !Number.isSafeInteger(device.lockId) || device.lockId <= 0) deny('DEVICE_BINDING_INVALID');
    result.lockId = device.lockId;
    result.gatewayId = device.gatewayId ?? null;
    if (result.gatewayId !== null && !(id(result.gatewayId) || (Number.isSafeInteger(result.gatewayId) && result.gatewayId > 0))) deny('DEVICE_BINDING_INVALID');
  } else if (device.platform === 'hikvision') {
    if (device.type !== 'main' || device.houseId !== 'public' || !id(device.relayKey)
      || !Number.isSafeInteger(device.doorNo) || device.doorNo < 1 || device.doorNo > 65535
      || typeof device.expectedModel !== 'string' || !/^[A-Za-z0-9_.()-]{1,64}$/.test(device.expectedModel)
      || !((Number.isSafeInteger(device.bindingRevision) && device.bindingRevision >= 0) || id(device.bindingRevision))) deny('DEVICE_BINDING_INVALID');
    Object.assign(result, { relayKey: device.relayKey, doorNo: device.doorNo,
      expectedModel: device.expectedModel, bindingRevision: device.bindingRevision });
    if (device.accessPlanFingerprint !== undefined) {
      if (typeof device.accessPlanFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(device.accessPlanFingerprint)) deny('DEVICE_BINDING_INVALID');
      result.accessPlanFingerprint = device.accessPlanFingerprint;
    }
    if (device.planTemplateNo !== undefined) {
      if (typeof device.planTemplateNo !== 'string' || !/^[1-9][0-9]{0,4}$/.test(device.planTemplateNo)
        || Number(device.planTemplateNo) > 65535) deny('DEVICE_BINDING_INVALID');
      result.planTemplateNo = device.planTemplateNo;
    }
    if (device.timeZoneOffsetMinutes !== undefined) {
      if (!Number.isSafeInteger(device.timeZoneOffsetMinutes) || device.timeZoneOffsetMinutes < -720 || device.timeZoneOffsetMinutes > 840) deny('DEVICE_BINDING_INVALID');
      result.timeZoneOffsetMinutes = device.timeZoneOffsetMinutes;
    }
  } else deny('DEVICE_BINDING_INVALID');
  return result;
}
function sameTarget(left, right) {
  return plain(left) && plain(right) && Object.keys(left).length === Object.keys(right).length
    && Object.keys(left).every(key => Object.hasOwn(right, key) && left[key] === right[key]);
}
function validHead(head, userId) {
  return plain(head) && head._id === userId && head.userId === userId && revision(head.revision)
    && Array.isArray(head.leaseIds) && head.leaseIds.length <= 32 && head.leaseIds.every(id)
    && new Set(head.leaseIds).size === head.leaseIds.length;
}
function validBinding(binding, device) {
  return plain(binding) && binding.schemaVersion === 1 && binding._id === device._id
    && binding.deviceDocId === device._id && binding.deviceId === device.deviceId && binding.enabled === true
    && revision(binding.revision) && id(binding.communityId)
    && ((binding.scope === 'unit' && id(binding.roomId) && id(binding.houseId) && device.type === 'unit'
      && binding.houseId === device.houseId && device.platform === 'ttlock')
      || (binding.scope === 'main' && binding.roomId === null && binding.houseId === 'public'
        && device.type === 'main' && device.platform === 'hikvision'))
    && sameTarget(binding.target, deviceTarget(device));
}
function activeLease(lease, userId, now) {
  return plain(lease) && id(lease._id) && lease.userId === userId && lease.status === 'active'
    && ['signed', 'checked_in'].includes(lease.qualification) && revision(lease.revision)
    && id(lease.roomId) && id(lease.houseId) && lease.houseId !== 'public' && id(lease.communityId)
    && id(lease.contractId) && revision(lease.contractRevision)
    && timestamp(lease.validFrom) && timestamp(lease.validTo) && lease.validFrom < lease.validTo
    && timestamp(now) && lease.validFrom <= now && now < lease.validTo;
}
const GRANT_FIELDS = Object.freeze(['userId', 'deviceDocId', 'deviceId', 'roomId', 'houseId', 'communityId',
  'leaseId', 'leaseRevision', 'headRevision', 'bindingRevision', 'contractId', 'contractRevision', 'validFrom', 'validTo']);
function grantFor(user, device, lease, head, binding) {
  return Object.freeze({ userId: user._id, deviceDocId: device._id, deviceId: device.deviceId,
    roomId: lease.roomId, houseId: lease.houseId, communityId: lease.communityId,
    leaseId: lease._id, leaseRevision: lease.revision, headRevision: head.revision,
    bindingRevision: binding.revision, contractId: lease.contractId, contractRevision: lease.contractRevision,
    validFrom: lease.validFrom, validTo: lease.validTo });
}
async function authorizeAccess({ store, user, device, now, expected } = {}) {
  if (!store || typeof store.get !== 'function' || !timestamp(now)) deny('ACCESS_UNAVAILABLE');
  if (!plain(user) || !id(user._id) || !id(user._openid) || !plain(device) || !id(device._id)) deny('ACCESS_DENIED');
  const currentUser = await store.get(COLLECTIONS.users, user._id);
  const currentDevice = await store.get(COLLECTIONS.devices, device._id);
  if (!trustedUser(currentUser) || currentUser._openid !== user._openid || currentUser.wechatAppId !== user.wechatAppId || !currentDevice
    || currentDevice.deviceId !== device.deviceId) deny('ACCESS_DENIED');
  const target = deviceTarget(currentDevice);
  if (!sameTarget(target, deviceTarget(device))) deny('ACCESS_CHANGED');
  const head = await store.get(COLLECTIONS.heads, currentUser._id);
  const binding = await store.get(COLLECTIONS.bindings, currentDevice._id);
  if (!validHead(head, currentUser._id) || !validBinding(binding, currentDevice)) deny('ACCESS_DENIED');
  if (expected !== undefined && (!dataObject(expected) || Object.keys(expected).length !== GRANT_FIELDS.length
    || GRANT_FIELDS.some(key => !Object.hasOwn(expected, key)))) deny('ACCESS_CHANGED');
  if (expected && (expected.userId !== currentUser._id || expected.deviceDocId !== currentDevice._id
    || expected.headRevision !== head.revision || expected.bindingRevision !== binding.revision
    || !head.leaseIds.includes(expected.leaseId))) deny('ACCESS_CHANGED');
  const ids = expected ? [expected.leaseId] : head.leaseIds;
  for (const leaseId of ids) {
    const lease = await store.get(COLLECTIONS.leases, leaseId);
    if (!lease || lease._id !== leaseId || lease.userId !== currentUser._id) deny('ACCESS_STATE_INVALID');
    if (!activeLease(lease, currentUser._id, now) || lease.communityId !== binding.communityId
      || (binding.scope === 'unit' && (lease.roomId !== binding.roomId || lease.houseId !== binding.houseId))) continue;
    const contract = await store.get(COLLECTIONS.contracts, lease.contractId);
    const room = await store.get(COLLECTIONS.rooms, lease.roomId);
    if (!contract || contract._id !== lease.contractId || contract.leaseId !== lease._id
      || contract.userId !== currentUser._id || contract.roomId !== lease.roomId || contract.houseId !== lease.houseId
      || contract.communityId !== lease.communityId || contract.revision !== lease.contractRevision
      || contract.status !== 'confirmed' || contract.qualification !== lease.qualification
      || contract.validFrom !== lease.validFrom || contract.validTo !== lease.validTo
      || !timestamp(contract.signedAt) || typeof contract.evidenceRef !== 'string' || !contract.evidenceRef
      || !room || room._id !== lease.roomId || room.houseId !== lease.houseId || room.communityId !== lease.communityId
      || room.disabled === true || room.enabled === false) continue;
    const grant = grantFor(currentUser, currentDevice, lease, head, binding);
    if (expected && GRANT_FIELDS.some(key => expected[key] !== grant[key])) deny('ACCESS_CHANGED');
    return grant;
  }
  deny(expected ? 'ACCESS_CHANGED' : 'LEASE_REQUIRED');
}
module.exports = { COLLECTIONS, AccessError, authorizeAccess, id, revision, timestamp,
  plain, dataObject, trustedUser, deviceTarget, sameTarget, validHead, validBinding, activeLease, GRANT_FIELDS };
