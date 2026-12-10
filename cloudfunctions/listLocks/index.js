'use strict';
const { createCloudStore } = require('./lib/store');
const { createInventory } = require('./lib/inventory');
const { safeCode } = require('./lib/identity');
function createMain({ cloud, db, store } = {}) {
  let sdk = cloud; let inventory;
  return async (event = {}) => {
    try {
      if (!sdk) { sdk = require('wx-server-sdk'); sdk.init({ env: sdk.DYNAMIC_CURRENT_ENV }); }
      if (!inventory) inventory = createInventory({ store: store || createCloudStore(db || sdk.database()), platform: 'ttlock' });
      return await inventory(event, sdk.getWXContext());
    } catch (error) { const code = safeCode(error); return { code, data: null, msg: code }; }
  };
}
exports.createMain = createMain;
exports.main = createMain();
