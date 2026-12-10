'use strict';

// Pure planning only. These projections are neither permission grants nor
// evidence that a gateway/relay is reachable. No provider is invoked here.
function own(record, key) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return undefined;
  const field = Object.getOwnPropertyDescriptor(record, key);
  return field && Object.prototype.hasOwnProperty.call(field, 'value') ? field.value : undefined;
}

function identifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && !/[\x00-\x20\x7f/\\]/.test(value);
}

function nonemptyText(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
}

function revision(value) {
  return (Number.isSafeInteger(value) && value >= 0) || (identifier(value) && value.length <= 128);
}

function failure(error) { return { ok: false, error }; }

function resolveDeviceRoute(serverDevice) {
  try {
    const deviceId = own(serverDevice, 'deviceId');
    const provider = own(serverDevice, 'platform');
    if (!identifier(deviceId)) return failure('INVALID_DEVICE_ID');
    if (provider !== 'ttlock' && provider !== 'tuya' && provider !== 'hikvision') return failure('UNSUPPORTED_PROVIDER');
    const base = { ok: true, deviceId, provider, executionEnabled: false };
    if (provider === 'ttlock') {
      const lockId = own(serverDevice, 'lockId');
      if (!Number.isSafeInteger(lockId) || lockId <= 0) return failure('INVALID_TTLOCK_LOCK_ID');
      const gatewayId = own(serverDevice, 'gatewayId');
      // A configured gateway ID is not a live gateway/remote-unlock proof.
      return Object.assign(base, { mode: 'provider-target', target: { lockId },
        gatewayConfigured: identifier(gatewayId) || (Number.isSafeInteger(gatewayId) && gatewayId > 0),
        gatewayVerification: 'UNVERIFIED' });
    }
    if (provider === 'tuya') {
      const platformDeviceId = own(serverDevice, 'platformDeviceId');
      if (!identifier(platformDeviceId)) return failure('INVALID_TUYA_DEVICE_ID');
      return Object.assign(base, { mode: 'provider-target', target: { platformDeviceId } });
    }
    const relayKey = own(serverDevice, 'relayKey');
    const doorNo = own(serverDevice, 'doorNo');
    const expectedModel = own(serverDevice, 'expectedModel');
    const bindingRevision = own(serverDevice, 'bindingRevision');
    if (!identifier(relayKey) || relayKey.length > 128) return failure('INVALID_HIKVISION_RELAY_KEY');
    if (!Number.isSafeInteger(doorNo) || doorNo < 1 || doorNo > 65535) return failure('INVALID_HIKVISION_DOOR_NO');
    if (!nonemptyText(expectedModel)) return failure('INVALID_HIKVISION_MODEL');
    if (!revision(bindingRevision)) return failure('INVALID_BINDING_REVISION');
    return Object.assign(base, { mode: 'prepared-plan', target: { relayKey, doorNo, expectedModel, bindingRevision } });
  } catch (_) { return failure('INVALID_DEVICE_RECORD'); }
}

function planDeviceBinding(input = {}) {
  try {
    const devices = own(input, 'devices');
    const selection = own(input, 'selection');
    const deviceId = own(selection, 'deviceId');
    const platform = own(selection, 'platform');
    const role = own(selection, 'role');
    const houseId = own(selection, 'houseId');
    if (!Array.isArray(devices) || !identifier(deviceId)) return failure('INVALID_BINDING_SELECTION');
    if (role !== 'room' && role !== 'gate') return failure('INVALID_BINDING_ROLE');
    if (!identifier(houseId) || (role === 'room' ? houseId === 'public' : houseId !== 'public')) return failure('INVALID_BINDING_HOUSE');
    // The supplied inventory is an observation, never a lookup by name/room
    // number/worker key or a default-to-first-record authorization decision.
    const matches = devices.filter(record => own(record, 'deviceId') === deviceId);
    if (matches.length !== 1) return { ok: false, error: matches.length ? 'DEVICE_NOT_UNIQUE' : 'DEVICE_NOT_FOUND', observedMatchCount: matches.length };
    const device = matches[0];
    if (own(device, 'houseId') !== houseId) return failure('BINDING_HOUSE_MISMATCH');
    if (own(device, 'platform') !== platform) return failure('BINDING_PROVIDER_MISMATCH');
    if (role === 'gate' && own(device, 'type') !== 'main') return failure('BINDING_GATE_ROLE_MISMATCH');
    const route = resolveDeviceRoute(device);
    if (!route.ok) return route;
    // No mutation, persistence, membership grant or execution authorization.
    return { ok: true, deviceId, role, houseId, observedMatchCount: 1, executionEnabled: false, route };
  } catch (_) { return failure('INVALID_BINDING_SELECTION'); }
}

module.exports = { resolveDeviceRoute, planDeviceBinding };
