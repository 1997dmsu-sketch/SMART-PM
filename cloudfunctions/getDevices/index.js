'use strict';
const { createCloudStore } = require('./lib/store');
const { createDeviceService } = require('./lib/service');
const { safeCode } = require('./lib/identity');
function createMain({ cloud, db, store, now } = {}) {
  let sdk = cloud; let service;
  return async (event = {}) => {
    try {
      if (!sdk) { sdk = require('wx-server-sdk'); sdk.init({ env: sdk.DYNAMIC_CURRENT_ENV }); }
      if (!service) service = createDeviceService({ store: store || createCloudStore(db || sdk.database()), now });
      return await service.handle(event, sdk.getWXContext());
    } catch (error) {
      // Safe diagnostics only: no user identity, credentials or query payloads.
      console.error('getDevices error:', error && (error.code || error.errCode), error && error.message);
      const code = safeCode(error); return { code, data: null, msg: code };
    }
  };
}
exports.createMain = createMain;
exports.main = createMain();
