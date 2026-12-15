'use strict';
const { authorizeAccess, trustedUser } = require('./access-policy');
const { fail, identifier, closedInput, identity, uniqueUser, currentUser } = require('./identity');
const { primaryScope, eligible } = require('./primary-account');
async function canOpenGate(tx, config, device, user, timestamp) {
  if (config?.enabled !== true || config.dispatchEnabled !== true) return false;
  try {
    const scope = primaryScope(config, { ...device, deviceDocId: device._id }, timestamp, fail);
    if (!eligible(scope, user, device)) return false;
    if (!scope.account) return true;
    // The card is an availability hint only. Never return a relay record or
    // its private fields. doorCommand authenticates the relay independently.
    const relay = await tx.get('door_relays', scope.account.relayKey);
    return relay?.enabled === true && relay.relayKey === scope.account.relayKey
      && Array.isArray(relay.deviceIds) && relay.deviceIds.length === 1
      && relay.deviceIds[0] === scope.account.deviceId;
  } catch {
    // Invalid, missing or expired gate scope must not hide unrelated doors.
    return false;
  }
}
function display(value, fallback = '') {
  return typeof value === 'string' && value.length <= 128 && !/[\x00-\x1f\x7f]/.test(value) ? value : fallback;
}
function createDeviceService({ store, now = Date.now } = {}) {
  async function handle(event, context) {
    closedInput(event, []);
    const who = identity(context); const observed = await uniqueUser(store, who);
    if (!trustedUser(observed)) fail('ACCESS_DENIED');
    // Query is bounded and outside transactions. Authorization below point-reads
    // every candidate; a query failure is never interpreted as an empty account.
    const candidates = await store.find('devices', {}, 501);
    if (candidates.length > 500) fail('DEVICE_LIST_LIMIT');
    const counts = new Map();
    for (const candidate of candidates) if (identifier(candidate.deviceId)) counts.set(candidate.deviceId, (counts.get(candidate.deviceId) || 0) + 1);
    const devices = []; const residences = new Map();
    for (const candidate of candidates) {
      if (candidate.platform !== 'ttlock' && candidate.platform !== 'hikvision') continue;
      // Legacy/draft rows with no enabled reviewed binding are not candidates
      // for resident authorization and must not break unrelated valid doors.
      if (!identifier(candidate._id)) continue;
      const candidateBinding = await store.get('resident_device_bindings', candidate._id);
      if (!candidateBinding || candidateBinding.enabled !== true) continue;
      if (!identifier(candidate.deviceId)) continue;
      if (counts.get(candidate.deviceId) !== 1) fail('DEVICE_NOT_UNIQUE');
      const result = await store.transaction(async tx => {
        const user = await currentUser(tx, observed, who);
        let grant;
        try { grant = await authorizeAccess({ store: tx, user, device: candidate, now: now() }); }
        catch (error) {
          console.error('getDevices candidate skip:', candidate.deviceId, error && error.code);
          if (['ACCESS_DENIED','DEVICE_BINDING_INVALID','LEASE_REQUIRED'].includes(error.code)) return null;
          throw error;
        }
        const timestamp = now();
        if (!Number.isSafeInteger(timestamp) || timestamp < grant.validFrom || timestamp >= grant.validTo) return null;
        const device = await tx.get('devices', candidate._id);
        const room = await tx.get('rooms', grant.roomId);
        const config = await tx.get('resident_access_config', 'main');
        const gateConfig = await tx.get('door_command_config', 'main');
        const faceConfig = await tx.get('resident_face_config', 'main');
        if (!device || !room) fail('ACCESS_CHANGED');
        const unit = device.type === 'unit' && device.platform === 'ttlock';
        const main = device.type === 'main' && device.platform === 'hikvision';
        const community = display(room.community || room.communityName);
        const roomNo = display(room.roomNo || room.room);
        return { residence: { houseId: grant.houseId, community, roomNo,
          displayName: [community, roomNo ? `${roomNo}房` : '房号待完善'].filter(Boolean).join(' · ') },
          device: { deviceId: device.deviceId, platform: device.platform,
            name: display(device.deviceName, unit && roomNo ? `${roomNo}房门` : '门禁'),
            location: display(device.location), type: device.type,
            status: ['online','offline'].includes(device.status) ? device.status : 'unknown',
            houseId: device.houseId, community, roomNo: unit ? roomNo : '',
            supportBluetooth: false, // no lease-revocable offline key provider
            supportRemote: unit ? config?.enabled === true && config?.remoteUnlockEnabled === true
              : main && await canOpenGate(tx, gateConfig, device, user, timestamp),
            canManagePassword: unit && config?.enabled === true && config?.passwordDispatchEnabled === true,
            canEnrollFace: main && faceConfig?.enabled === true,
            accessValidFrom: grant.validFrom, accessValidTo: grant.validTo,
            physicalStateVerified: false } };
      });
      if (result) { devices.push(result.device); residences.set(result.residence.houseId, result.residence); }
    }
    return { code: 0, data: { devices, residences: [...residences.values()], residencesUnavailable: false,
      isAdmin: observed.role === 'admin', totalCount: devices.length,
      onlineCount: devices.filter(device => device.status === 'online').length } };
  }
  return { handle };
}
module.exports = { createDeviceService };
