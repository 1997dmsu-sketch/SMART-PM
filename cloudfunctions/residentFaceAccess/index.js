'use strict';
const { createService, FaceAccessError } = require('./lib/service');
const { createCloudStore } = require('./lib/store');
const { AccessError } = require('./lib/access-policy');
function createMain({ cloud, store, now, randomId } = {}) {
  let sdk = cloud, service;
  return async (event = {}) => {
    try {
      if (!service) {
        if (!store) {
          if (!sdk) { sdk = require('wx-server-sdk'); sdk.init({ env: sdk.DYNAMIC_CURRENT_ENV }); }
          store = createCloudStore(sdk.database());
        }
        service = createService({ store, now, randomId });
      }
      const context = sdk && typeof sdk.getWXContext === 'function' ? sdk.getWXContext() : null;
      return { code: 0, data: await service.handle(event, context), msg: '' };
    } catch (error) {
      const code = error instanceof FaceAccessError || error instanceof AccessError ? error.code : 'FACE_SERVICE_UNAVAILABLE';
      return { code, data: null, msg: code };
    }
  };
}
exports.createMain = createMain;
exports.main = createMain();
