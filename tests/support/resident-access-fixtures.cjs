'use strict';
// Synthetic server records, never an initializer for a real database.
function accessSeed(userId, device) {
  const leaseId = 'synthetic-lease';
  const roomId = 'synthetic-room';
  const houseId = 'synthetic-house';
  const communityId = 'synthetic-community';
  const contractId = 'synthetic-contract';
  const target = { platform: device.platform, deviceId: device.deviceId,
    houseId: device.houseId, type: device.type };
  for (const field of ['relayKey', 'doorNo', 'expectedModel', 'bindingRevision']) target[field] = device[field];
  return {
    rooms: [{ _id: roomId, houseId, communityId }],
    resident_access_heads: [{ _id: userId, userId, revision: 1, leaseIds: [leaseId] }],
    resident_device_bindings: [{ _id: device._id, schemaVersion: 1, deviceDocId: device._id,
      deviceId: device.deviceId, enabled: true, revision: 1, scope: 'main',
      roomId: null, houseId: 'public', communityId, target }],
    resident_leases: [{ _id: leaseId, userId, roomId, houseId, communityId, contractId,
      contractRevision: 1, qualification: 'signed', status: 'active', validFrom: 1, validTo: 1000000000, revision: 1 }],
    tenancy_contracts: [{ _id: contractId, leaseId, userId, roomId, houseId, communityId, revision: 1,
      status: 'confirmed', qualification: 'signed', validFrom: 1, validTo: 1000000000,
      signedAt: 1, evidenceRef: 'synthetic-signature-record' }],
  };
}
const trustedResidentFields = Object.freeze({ wechatAppId: 'synthetic-app', phone: '00000000000', phoneBoundAt: 1 });
module.exports = { accessSeed, trustedResidentFields };
