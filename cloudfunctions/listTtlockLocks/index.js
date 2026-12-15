'use strict';
/**
 * listTtlockLocks —— 拉取 TTLock 账号下的真实门锁列表（只读）。
 *
 * 身份：仅接受可信小程序管理员（有效 OPENID/APPID 且 users.role='admin'）。
 * 缺失微信身份一律拒绝 —— 不再把「无身份」当成受信操作者（修复 0.2.5 候选
 * 的鉴权缺口）。管理后台不走本函数，而是直接复用 lib/service 的纯逻辑并经由
 * node-sdk 的服务端凭据访问 sys_config，二者服务端身份各自独立、可核验。
 *
 * 脱敏：只返回 lockId/lockName/lockMac/电量/网关/分组，绝不返回 lockData/_raw/
 * 凭据/token/供应商错误原文。
 */
const { createTtlockListService } = require('./lib/service');

function id(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

const SAFE_CODES = new Set(['TTLOCK_INVALID_ACCOUNT', 'TTLOCK_NOT_CONFIGURED', 'TTLOCK_AUTH_FAILED',
  'TTLOCK_LIST_FAILED', 'TTLOCK_CONFIG_CONFLICT']);

function createMain({ cloud: sdk, db, fetch: fetchImpl } = {}) {
  let service;
  return async (event = {}) => {
    try {
      if (!sdk) {
        sdk = require('wx-server-sdk');
        sdk.init({ env: sdk.DYNAMIC_CURRENT_ENV });
      }
      const database = db || sdk.database();
      if (!service) service = createTtlockListService({ db: database, fetch: fetchImpl || globalThis.fetch });

      // 可信小程序管理员身份：无 OPENID/APPID 一律拒绝。
      let ctx = {};
      try { ctx = sdk.getWXContext(); } catch (_) { /* 无平台身份 */ }
      if (!id(ctx.OPENID) || !id(ctx.APPID)) {
        return { code: 403, msg: 'IDENTITY_REQUIRED' };
      }
      const res = await database.collection('users').where({ _openid: ctx.OPENID }).limit(1).get();
      const user = res && Array.isArray(res.data) ? res.data[0] : null;
      if (!user || user.role !== 'admin' || user.disabled === true || user.enabled === false) {
        return { code: 403, msg: 'PERMISSION_DENIED' };
      }

      const account = event && event.account ? event.account : 'primary';
      return await service.listLocks(account);
    } catch (err) {
      if (err && SAFE_CODES.has(err.code)) return { code: err.code, msg: err.message, account: event && event.account };
      return { code: 'TTLOCK_FETCH_ERROR', msg: 'TTLOCK_FETCH_ERROR' }; // 不泄漏内部错误
    }
  };
}

exports.createMain = createMain;
exports.main = createMain();
