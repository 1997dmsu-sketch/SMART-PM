'use strict';

const { FamilyService, FamilyError } = require('./lib/service');
const { createOcrAdapter } = require('./lib/ocr');

// No request, image, OCR response, identity number or credential is logged.
function createMain(deps = {}) {
  let sdk = deps.cloud;
  return async (event = {}) => {
    try {
      if (!sdk) { sdk = require('wx-server-sdk'); sdk.init({ env: sdk.DYNAMIC_CURRENT_ENV }); }
      const env = deps.env || process.env;
      const config = deps.config || { storageNamespace: env.FAMILY_STORAGE_NAMESPACE || '' };
      const service = new FamilyService({ db: deps.db || sdk.database(), cloud: sdk, config,
        now: deps.now, random: deps.random, ocr: deps.ocr || createOcrAdapter({ env, loadSdk: deps.loadOcrSdk }) });
      return { code: 0, data: await service.handle(sdk.getWXContext(), event), msg: '' };
    } catch (error) {
      if (error instanceof FamilyError) return { code: error.code, data: null, msg: error.message };
      // Safe diagnostics only: error class/message, never user identity, files or OCR contents.
      console.error('familyService error:', error && (error.code ?? error.errCode), error && error.message);
      return { code: 'FAMILY_SERVICE_UNAVAILABLE', data: null, msg: '家庭成员服务暂不可用，请稍后重试' };
    }
  };
}

exports.createMain = createMain;
exports.main = createMain();
