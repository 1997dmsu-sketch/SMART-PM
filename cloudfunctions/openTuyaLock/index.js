'use strict';
// Deprecated vendor-ID route must not bypass the common lease gate.
exports.main = async () => ({ code: 'LEGACY_ROUTE_DISABLED', data: null,
  msg: '请使用带租期校验和请求幂等的统一开门入口', physicalStateVerified: false });
