'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the independent network guard');
let baseline;
test.before(() => { baseline = guard.assertLoadTimeClean(); });
test.after(() => guard.assertNoViolations(baseline, 'device routing uses only synthetic in-memory observations'));
const { resolveDeviceRoute, planDeviceBinding } = require('../cloudfunctions/unlock/device-route');

const ttlock = (extra = {}) => ({ deviceId: 'synthetic-room-device', platform: 'ttlock', lockId: 12345,
  houseId: 'synthetic-own-house', type: 'main', ...extra });
const hikvision = (extra = {}) => ({ deviceId: 'synthetic-gate-device', platform: 'hikvision', houseId: 'public', type: 'main',
  relayKey: 'synthetic-independent-open-relay', doorNo: 1, expectedModel: 'SYNTHETIC-HK-MODEL', bindingRevision: 'synthetic-r1', ...extra });
const selectRoom = (extra = {}) => ({ deviceId: 'synthetic-room-device', platform: 'ttlock', role: 'room', houseId: 'synthetic-own-house', ...extra });

test('TTLock uses only an observed positive integer lockId; planning never enables execution', () => {
  const result = resolveDeviceRoute(ttlock({ deviceName: 'SYNTHETIC_MODEL_987654', gatewayId: 'synthetic-gateway' }));
  assert.deepEqual(result.target, { lockId: 12345 });
  assert.equal(result.executionEnabled, false);
  assert.equal(result.gatewayConfigured, true); assert.equal(result.gatewayVerification, 'UNVERIFIED');
});
test('TTLock without a gateway reports missing configuration separately from target validity', () => {
  const result = resolveDeviceRoute(ttlock());
  assert.equal(result.ok, true); assert.equal(result.gatewayConfigured, false); assert.equal(result.gatewayVerification, 'UNVERIFIED');
});
test('TTLock does not coerce model/name suffixes or numeric strings into lockId', () => {
  for (const lockId of [undefined, null, '', '12345', 'SYNTHETIC_12345', 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const result = resolveDeviceRoute(ttlock({ lockId, deviceName: 'SYNTHETIC_987654', platformDeviceId: '987654' }));
    assert.equal(result.ok, false); assert.equal(result.error, 'INVALID_TTLOCK_LOCK_ID');
  }
});
test('provider is explicit, case sensitive and never defaults to TTLock', () => {
  for (const platform of [undefined, null, '', 'TTLock', 'Hikvision', 'unknown']) {
    assert.equal(resolveDeviceRoute(ttlock({ platform })).error, 'UNSUPPORTED_PROVIDER');
  }
});
test('Tuya preserves the exact platform device identity without numeric conversion', () => {
  const result = resolveDeviceRoute({ deviceId: 'synthetic-tuya-device', platform: 'tuya', platformDeviceId: 'synthetic-TuYa_001' });
  assert.deepEqual(result.target, { platformDeviceId: 'synthetic-TuYa_001' }); assert.equal(result.executionEnabled, false);
});
test('Tuya rejects missing or unsafe platform device identities', () => {
  for (const platformDeviceId of [undefined, null, '', 123, 'synthetic/id', 'synthetic\\id', ' synthetic', 'synthetic\n']) {
    assert.equal(resolveDeviceRoute({ deviceId: 'synthetic-tuya', platform: 'tuya', platformDeviceId }).error, 'INVALID_TUYA_DEVICE_ID');
  }
});
test('Hikvision produces a locked prepared plan, not a queue or executable claim', () => {
  const result = resolveDeviceRoute(hikvision());
  assert.deepEqual(result, { ok: true, deviceId: 'synthetic-gate-device', provider: 'hikvision', executionEnabled: false, mode: 'prepared-plan',
    target: { relayKey: 'synthetic-independent-open-relay', doorNo: 1, expectedModel: 'SYNTHETIC-HK-MODEL', bindingRevision: 'synthetic-r1' } });
});
test('Hikvision does not substitute a face-worker deviceKey for its independent relayKey', () => {
  assert.equal(resolveDeviceRoute(hikvision({ relayKey: undefined, deviceKey: 'synthetic-face-worker' })).error, 'INVALID_HIKVISION_RELAY_KEY');
});
test('Hikvision requires exact bounded door number and nonempty model/revision', () => {
  for (const doorNo of [undefined, null, '1', 0, 65536, 1.5]) assert.equal(resolveDeviceRoute(hikvision({ doorNo })).error, 'INVALID_HIKVISION_DOOR_NO');
  for (const expectedModel of ['', ' ', ' synthetic', 'synthetic\n', undefined]) assert.equal(resolveDeviceRoute(hikvision({ expectedModel })).error, 'INVALID_HIKVISION_MODEL');
  for (const bindingRevision of [undefined, null, '', -1, 1.5, ' synthetic']) assert.equal(resolveDeviceRoute(hikvision({ bindingRevision })).error, 'INVALID_BINDING_REVISION');
  for (const bindingRevision of [0, 1, 'synthetic-r2']) assert.equal(resolveDeviceRoute(hikvision({ doorNo: 65535, bindingRevision })).ok, true);
});
test('route projections omit connection material and ignore accessor fields without calling them', () => {
  let touched = 0;
  const source = hikvision({ origin: 'SYNTHETIC_PRIVATE_ORIGIN', username: 'SYNTHETIC_USERNAME', password: 'SYNTHETIC_PASSWORD', pin: 'SYNTHETIC_PIN', certificatePath: 'SYNTHETIC_CERT_PATH' });
  Object.defineProperty(source, 'privateKey', { get() { touched++; throw new Error('SYNTHETIC_REASON'); } });
  const result = resolveDeviceRoute(source);
  assert.equal(touched, 0);
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_PRIVATE|SYNTHETIC_USERNAME|SYNTHETIC_PASSWORD|SYNTHETIC_PIN|SYNTHETIC_CERT_PATH/);
  Object.defineProperty(source, 'relayKey', { get() { touched++; return 'synthetic-overridden'; } });
  assert.equal(resolveDeviceRoute(source).error, 'INVALID_HIKVISION_RELAY_KEY'); assert.equal(touched, 0);
});
test('room binding requires exact cloud ID and explicit private house identity', () => {
  const result = planDeviceBinding({ devices: [ttlock()], selection: selectRoom() });
  assert.equal(result.ok, true); assert.equal(result.observedMatchCount, 1); assert.equal(result.houseId, 'synthetic-own-house');
  assert.equal(result.executionEnabled, false); assert.equal(result.route.target.lockId, 12345);
});
test('binding never looks up a room number, display name or face worker key as cloud identity', () => {
  for (const deviceId of ['synthetic-room-number', 'synthetic-face-worker', 'SYNTHETIC_MODEL_12345']) {
    const result = planDeviceBinding({ devices: [ttlock({ deviceName: deviceId, deviceKey: deviceId })], selection: selectRoom({ deviceId }) });
    assert.equal(result.error, 'DEVICE_NOT_FOUND'); assert.equal(result.observedMatchCount, 0);
  }
});
test('duplicate cloud device IDs stop binding rather than choosing the first record', () => {
  const result = planDeviceBinding({ devices: [ttlock(), ttlock({ lockId: 98765 })], selection: selectRoom() });
  assert.deepEqual(result, { ok: false, error: 'DEVICE_NOT_UNIQUE', observedMatchCount: 2 });
});
test('room binding cannot convert public access or another house into own membership', () => {
  assert.equal(planDeviceBinding({ devices: [ttlock()], selection: selectRoom({ houseId: 'public' }) }).error, 'INVALID_BINDING_HOUSE');
  assert.equal(planDeviceBinding({ devices: [ttlock()], selection: selectRoom({ houseId: 'synthetic-other-house' }) }).error, 'BINDING_HOUSE_MISMATCH');
});
test('gate binding requires public house, explicit main role and exact requested provider', () => {
  const selection = { deviceId: 'synthetic-gate-device', platform: 'hikvision', role: 'gate', houseId: 'public' };
  assert.equal(planDeviceBinding({ devices: [hikvision()], selection }).ok, true);
  assert.equal(planDeviceBinding({ devices: [hikvision({ type: 'garage', deviceName: 'synthetic-main-gate' })], selection }).error, 'BINDING_GATE_ROLE_MISMATCH');
  assert.equal(planDeviceBinding({ devices: [hikvision()], selection: { ...selection, houseId: 'synthetic-own-house' } }).error, 'INVALID_BINDING_HOUSE');
  assert.equal(planDeviceBinding({ devices: [hikvision()], selection: { ...selection, platform: 'ttlock' } }).error, 'BINDING_PROVIDER_MISMATCH');
});
test('unsafe or absent selection fields fail closed without changing inventory', () => {
  const devices = [ttlock()]; const snapshot = JSON.stringify(devices);
  for (const selection of [undefined, {}, selectRoom({ deviceId: '' }), selectRoom({ deviceId: 'synthetic/id' }), selectRoom({ role: 'admin' }), selectRoom({ houseId: '' })]) {
    assert.equal(planDeviceBinding({ devices, selection }).ok, false);
  }
  assert.equal(planDeviceBinding({ devices: null, selection: selectRoom() }).ok, false);
  assert.equal(planDeviceBinding(null).ok, false);
  assert.equal(JSON.stringify(devices), snapshot);
});
test('successful planning is a detached safe projection and never mutates frozen inputs', () => {
  const device = Object.freeze(ttlock({ origin: 'SYNTHETIC_ORIGIN', password: 'SYNTHETIC_PASSWORD' }));
  const selection = Object.freeze(selectRoom()); const devices = Object.freeze([device]);
  const result = planDeviceBinding({ devices, selection });
  assert.equal(result.ok, true); result.route.target.lockId = 98765;
  assert.equal(device.lockId, 12345); assert.equal(selection.deviceId, 'synthetic-room-device');
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_ORIGIN|SYNTHETIC_PASSWORD/);
});
