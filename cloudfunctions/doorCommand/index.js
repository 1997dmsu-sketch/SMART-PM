'use strict';
const { createDoorService } = require('./lib/service');
const { createCloudStore } = require('./lib/store');
const { safeDoorCode } = require('./lib/context');
function createMain({ cloud, store, now, randomId } = {}) {
  let sdk = cloud; let service;
  return async (event = {}) => {
    try {
      if (!service) {
        if (!store) {
          if (!sdk) { sdk = require('wx-server-sdk'); sdk.init({ env: sdk.DYNAMIC_CURRENT_ENV }); }
          store = createCloudStore(sdk.database());
        }
        service = createDoorService({ store, now, randomId });
      }
      const context = ['request', 'getStatus'].includes(event && event.action) && sdk && typeof sdk.getWXContext === 'function' ? sdk.getWXContext() : null;
      return { code: 0, data: await service.handle(event, context), msg: '' };
    } catch (error) {
      const code = safeDoorCode(error);
      return { code: code || 'DOOR_SERVICE_UNAVAILABLE', data: null, msg: code || '门禁服务暂不可用' };
    }
  };
}
exports.createMain = createMain;
exports.main = createMain();
