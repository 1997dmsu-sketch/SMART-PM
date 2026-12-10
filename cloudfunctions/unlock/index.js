'use strict';
const { createCloudStore } = require('./lib/store');
const { createProvider } = require('./lib/provider');
const { createUnlockService } = require('./lib/service');
const { safeCode } = require('./lib/identity');
function createMain({ cloud, db, store, fetch, provider, now, randomId } = {}) {
  let sdk = cloud; let service;
  return async (event = {}) => {
    try {
      if (!sdk) { sdk = require('wx-server-sdk'); sdk.init({ env: sdk.DYNAMIC_CURRENT_ENV }); }
      if (!service) {
        const data = store || createCloudStore(db || sdk.database());
        service = createUnlockService({ store: data, provider: provider || createProvider({ store: data, fetch, now }), now, randomId });
      }
      return await service.handle(event, sdk.getWXContext());
    } catch (error) {
      const code = safeCode(error);
      return { code, data: null, msg: code };
    }
  };
}
exports.createMain = createMain;
exports.main = createMain();
