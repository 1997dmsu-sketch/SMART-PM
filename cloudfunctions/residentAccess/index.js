'use strict';
const { createResidentAccessService } = require('./lib/service');
const { createCloudStore } = require('./lib/store');
const { AccessError } = require('./lib/policy');
function createMain({ cloud, store, now } = {}) {
  let sdk = cloud, service;
  return async event => {
    try {
      if (!sdk) { sdk = require('wx-server-sdk'); sdk.init({ env: sdk.DYNAMIC_CURRENT_ENV }); }
      if (!service) service = createResidentAccessService({ store: store || createCloudStore(sdk.database()), now });
      return { code: 0, data: await service.handle(event, sdk.getWXContext()), msg: '' };
    } catch (error) {
      return { code: error instanceof AccessError ? error.code : 'ACCESS_UNAVAILABLE', data: null,
        msg: error instanceof AccessError ? error.code : '入住授权服务暂不可用' };
    }
  };
}
exports.createMain = createMain;
exports.main = createMain();
