'use strict';
const { closedInput, identity, uniqueUser, currentUser, fail } = require('./identity');
// Registry inventory only. Never fetch/export a vendor account's administrator
// keys, raw lock records, addresses, tokens or lockData through resident APIs.
function createInventory({ store, platform } = {}) {
  return async (event, context) => {
    closedInput(event, []);
    const who = identity(context); const observed = await uniqueUser(store, who);
    if (observed.role !== 'admin') fail('PERMISSION_DENIED');
    const rows = await store.find('devices', { platform }, 501);
    if (rows.length > 500) fail('DEVICE_LIST_LIMIT');
    return store.transaction(async tx => {
      await currentUser(tx, observed, who, true);
      const devices = [];
      for (const row of rows) {
        const device = await tx.get('devices', row._id);
        if (!device || device.platform !== platform) continue;
        const safeText = value => typeof value === 'string' && value.length <= 128 && !/[\x00-\x1f\x7f]/.test(value) ? value : '';
        devices.push({ deviceId: safeText(device.deviceId), name: safeText(device.deviceName),
          platform, houseId: safeText(device.houseId),
          enabled: device.enabled !== false && device.disabled !== true,
          status: ['online','offline'].includes(device.status) ? device.status : 'unknown' });
      }
      return { code: 0, data: { devices, total: devices.length, source: 'server_registry', providerQueried: false } };
    });
  };
}
module.exports = { createInventory };
