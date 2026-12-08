'use strict';
// An exported administrator Bluetooth key outlives lease revocation.
// Finite resident Bluetooth keys are not configured: never export lockData.
exports.main = async () => ({ code: 'OFFLINE_KEY_EXPORT_DISABLED', data: null,
  msg: '当前不导出管理员蓝牙钥匙，请使用受租期约束的远程开门' });
