'use strict';
const { createViewingService } = require('./lib/service');
const { createCloudStore } = require('./lib/store');
const ttlock = require('./lib/ttlock');

function createMain({ cloud, store, ttlockAdapter, now } = {}) {
  let sdk = cloud;
  return async (event = {}) => {
    try {
      if (!sdk) {
        sdk = require('wx-server-sdk');
        sdk.init({ env: sdk.DYNAMIC_CURRENT_ENV });
      }
      const db = sdk.database();
      const currentStore = store || createCloudStore(db);
      const adapter = ttlockAdapter || {
        addPin: options => ttlock.addPin({ store: currentStore, fetchImpl: globalThis.fetch, ...options }),
        deletePin: options => ttlock.deletePin({ store: currentStore, fetchImpl: globalThis.fetch, ...options }),
      };
      const service = createViewingService({ store: currentStore, ttlock: adapter, now });
      let context = {};
      try { context = typeof sdk.getWXContext === 'function' ? sdk.getWXContext() : {}; } catch (_) { context = {}; }
      return { code: 0, data: await service.handle(event, context) };
    } catch (error) {
      const code = error && error.code;
      const message = error && error.message ? String(error.message) : '';
      return { code: code || message || 'VIEWING_SERVICE_UNAVAILABLE', data: null, msg: message || 'VIEWING_SERVICE_UNAVAILABLE' };
    }
  };
}

exports.createMain = createMain;
exports.main = createMain();
