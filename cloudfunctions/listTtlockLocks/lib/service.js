'use strict';
/**
 * 通通锁门锁列表 —— 纯读服务（数据库无关，可注入 fetch/now）。
 *
 * 被 cloudfunctions/listTtlockLocks（wx-server-sdk）与 admin-web（node-sdk
 * 适配层 / 本地演示）共用同一份逻辑，避免两套实现漂移。
 *
 * 安全边界：
 * - 只读取配置和拉取锁列表，绝不返回 clientSecret、密码摘要、token、
 *   lockData/_raw 或供应商错误原文。锁 DTO 只保留 lockId/lockName/lockMac/
 *   electricQuantity/hasGateway/groupId，lockId 统一为字符串以保精确定义身份。
 * - token 按账号独立缓存，并发刷新单飞（同进程内只发起一次 OAuth）。
 * - 第二账号异常不回落第一账号；账号与锁 ID 联合定位，重复只留给上层提示。
 * - 分页完整拉取（pageSize=1000，防御上限 MAX_PAGES），明确区分空清单/未配置/
 *   未授权/部分成功/失败。
 */
const { createHash } = require('node:crypto');

const AUTH_URL = 'https://cnapi.ttlock.com';
const API_URL = 'https://api.sciener.com';
const TOKEN_TTL_MS = 2 * 60 * 60 * 1000; // TTLock access_token 默认 2 小时
const PAGE_SIZE = 1000; // 官方文档 pageSize 上限
const MAX_PAGES = 200; // 防御上限：单账号最多 20 万把锁

const ACCOUNTS = Object.freeze(['primary', 'secondary']);
const PREFIX = Object.freeze({ primary: 'ttlock_', secondary: 'ttlock_secondary_' });
// 与凭证相关的配置字段（顺序即读取顺序）。
const CONFIG_FIELDS = Object.freeze(['client_id', 'client_secret', 'username', 'password_md5', 'token', 'sync', 'alias']);

function printable(value, max = 4096) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
}
function idText(value, max = 128) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) && value.length <= max;
}
function md5Hex(value) {
  return createHash('md5').update(value, 'utf8').digest('hex');
}
function failCode(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

function accountPrefix(account) {
  if (!ACCOUNTS.includes(account)) throw failCode('TTLOCK_INVALID_ACCOUNT');
  return PREFIX[account];
}

function configured(cfg) {
  return Boolean(cfg && printable(cfg.client_id) && printable(cfg.client_secret)
    && printable(cfg.username) && printable(cfg.password_md5, 128));
}

function sanitizeLock(lock) {
  const source = lock && typeof lock === 'object' ? lock : {};
  const name = typeof source.lockName === 'string' ? source.lockName : source.lockAlias;
  return {
    lockId: source.lockId === undefined || source.lockId === null ? '' : String(source.lockId).slice(0, 64),
    lockName: typeof name === 'string' && name ? name.slice(0, 200) : '未命名',
    lockMac: typeof source.lockMac === 'string' ? source.lockMac.slice(0, 64) : '',
    electricQuantity: Number.isFinite(source.electricQuantity) ? source.electricQuantity : null,
    hasGateway: source.hasGateway === true || source.hasGateway === 1 || source.hasGateway === '1',
    groupId: source.groupId === undefined || source.groupId === null ? '' : String(source.groupId).slice(0, 128),
  };
}

class TtlockListService {
  constructor({ db, fetch: fetchImpl, now = Date.now } = {}) {
    if (!db || typeof db.collection !== 'function') throw failCode('TTLOCK_SERVICE_DB_REQUIRED');
    this.db = db;
    this.fetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
    this.now = typeof now === 'function' ? now : Date.now;
    this.inflight = new Map(); // account -> Promise(access_token)，同进程单飞
  }

  nowMs() {
    const value = this.now();
    if (!Number.isFinite(value)) throw failCode('TTLOCK_CLOCK_INVALID');
    return value;
  }

  async readRows(key) {
    const res = await this.db.collection('sys_config').where({ key }).limit(2).get();
    const rows = Array.isArray(res && res.data) ? res.data : [];
    return rows;
  }

  async readConfig(account) {
    const prefix = accountPrefix(account);
    const cfg = {};
    for (const field of CONFIG_FIELDS) {
      const rows = await this.readRows(prefix + field);
      if (rows.length > 1) throw failCode('TTLOCK_CONFIG_CONFLICT');
      if (rows.length === 1) cfg[field] = rows[0].value;
    }
    return cfg;
  }

  async upsert(key, value, description) {
    const rows = await this.readRows(key);
    if (rows.length > 1) throw failCode('TTLOCK_CONFIG_CONFLICT');
    if (rows.length === 1) {
      await this.db.collection('sys_config').doc(rows[0]._id).update({ data: { value } });
    } else {
      await this.db.collection('sys_config').add({ data: { key, value, description: description || 'TTLock API 缓存/状态（自动维护）' } });
    }
  }

  async removeToken(account) {
    const key = accountPrefix(account) + 'token';
    const rows = await this.readRows(key);
    for (const row of rows) {
      if (row && row._id) await this.db.collection('sys_config').doc(row._id).remove();
    }
  }

  async cacheToken(account, accessToken) {
    const value = JSON.stringify({ access_token: accessToken, expireTime: this.nowMs() + TOKEN_TTL_MS });
    await this.upsert(accountPrefix(account) + 'token', value);
  }

  async obtainToken(account) {
    const cfg = await this.readConfig(account);
    if (!configured(cfg)) throw failCode('TTLOCK_NOT_CONFIGURED');
    const body = new URLSearchParams({
      clientId: cfg.client_id,
      clientSecret: cfg.client_secret,
      username: cfg.username,
      password: cfg.password_md5,
    });
    const res = await this.fetch(`${AUTH_URL}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res || typeof res.json !== 'function') throw failCode('TTLOCK_FETCH_ERROR');
    let data;
    try { data = await res.json(); } catch { throw failCode('TTLOCK_AUTH_FAILED'); }
    if (!data || typeof data.access_token !== 'string' || !data.access_token) throw failCode('TTLOCK_AUTH_FAILED');
    await this.cacheToken(account, data.access_token);
    return { token: data.access_token, fresh: true };
  }

  async getAccessToken(account) {
    const inflight = this.inflight.get(account);
    if (inflight) return inflight;
    const task = this._getAccessToken(account);
    this.inflight.set(account, task);
    try {
      return await task;
    } finally {
      if (this.inflight.get(account) === task) this.inflight.delete(account);
    }
  }

  async _getAccessToken(account) {
    const cfg = await this.readConfig(account);
    if (!configured(cfg)) throw failCode('TTLOCK_NOT_CONFIGURED');
    if (typeof cfg.token === 'string') {
      try {
        const cached = JSON.parse(cfg.token);
        if (cached && typeof cached.access_token === 'string' && cached.access_token
          && Number.isFinite(cached.expireTime) && cached.expireTime > this.nowMs()) {
          return { token: cached.access_token, fresh: false };
        }
      } catch { /* 缓存损坏则重新获取 */ }
    }
    return this.obtainToken(account);
  }

  async fetchPage(clientId, accessToken, pageNo) {
    const body = new URLSearchParams({
      clientId,
      accessToken,
      date: String(this.nowMs()),
      pageNo: String(pageNo),
      pageSize: String(PAGE_SIZE),
    });
    const res = await this.fetch(`${API_URL}/v3/lock/list`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res || typeof res.json !== 'function') throw failCode('TTLOCK_FETCH_ERROR');
    let data;
    try { data = await res.json(); } catch { throw failCode('TTLOCK_LIST_FAILED'); }
    return data && typeof data === 'object' ? data : {};
  }

  async saveSync(account, record) {
    try {
      await this.upsert(accountPrefix(account) + 'sync', JSON.stringify(record));
    } catch { /* 同步状态回写失败不阻断列表结果 */ }
  }

  async listLocks(account) {
    accountPrefix(account); // 校验账号
    const cfg = await this.readConfig(account);
    if (!configured(cfg)) {
      return { code: 'TTLOCK_NOT_CONFIGURED', status: 'not_configured', account, total: 0, count: 0, locks: [] };
    }

    let token;
    try {
      token = await this.getAccessToken(account);
    } catch (err) {
      if (err && err.code === 'TTLOCK_AUTH_FAILED') {
        return { code: 'TTLOCK_AUTH_FAILED', status: 'auth_failed', account, total: 0, count: 0, locks: [] };
      }
      if (err && err.code === 'TTLOCK_NOT_CONFIGURED') {
        return { code: 'TTLOCK_NOT_CONFIGURED', status: 'not_configured', account, total: 0, count: 0, locks: [] };
      }
      throw err;
    }

    const locks = [];
    let total = 0;
    let pages = 0; // 0 = 未知（以 total / 页长启发式收尾）
    let pageNo = 1;
    let tokenWasFresh = token.fresh;

    while (pageNo <= MAX_PAGES) {
      let data;
      try {
        data = await this.fetchPage(cfg.client_id, token.token, pageNo);
      } catch (err) {
        if (err && err.code === 'TTLOCK_FETCH_ERROR') throw err;
        throw failCode('TTLOCK_FETCH_ERROR');
      }
      const errcode = data.errcode !== undefined && data.errcode !== null ? Number(data.errcode) : 0;
      if (!Number.isInteger(errcode) || errcode !== 0) {
        // 令牌可能已被撤销：仅当本次使用的是缓存令牌时，清缓存并强制重取一次。
        if (!tokenWasFresh) {
          tokenWasFresh = true;
          try { await this.removeToken(account); } catch { /* 忽略清理失败 */ }
          try { token = await this.obtainToken(account); } catch { /* 重取失败按原始失败处理 */ }
          continue; // 用新令牌重试当前页
        }
        return {
          code: 'TTLOCK_LIST_FAILED',
          status: 'list_failed',
          account,
          total: 0,
          count: 0,
          locks: [],
          vendor: Number.isInteger(errcode) ? errcode : null,
        };
      }
      const list = Array.isArray(data.list) ? data.list : [];
      if (Number.isInteger(data.total)) total = data.total;
      if (Number.isInteger(data.pages)) pages = data.pages;
      for (const item of list) locks.push(sanitizeLock(item));
      const reachedPages = pages > 0 && pageNo >= pages;
      const collectedAll = total > 0 && locks.length >= total;
      const shortLastPage = list.length < PAGE_SIZE && !(pages > 0 && pageNo < pages);
      if (reachedPages || collectedAll || shortLastPage || list.length === 0) break;
      pageNo += 1;
    }

    const reachedCap = pageNo > MAX_PAGES;
    const partial = reachedCap || (total > 0 && locks.length < total);
    const syncedAt = this.nowMs();
    const record = {
      syncedAt,
      total: total || locks.length,
      count: locks.length,
      status: total === 0 && locks.length === 0 ? 'empty' : partial ? 'partial' : 'ok',
      lockIds: locks.map((l) => l.lockId),
    };
    await this.saveSync(account, record);
    return {
      code: 0,
      status: record.status,
      account,
      total: record.total,
      count: locks.length,
      locks,
      syncedAt,
      partial,
      truncated: reachedCap,
    };
  }

  async listAccounts() {
    const out = [];
    for (const account of ACCOUNTS) {
      const prefix = accountPrefix(account);
      const cfg = await this.readConfig(account);
      let sync = null;
      if (typeof cfg.sync === 'string') {
        try { sync = JSON.parse(cfg.sync); } catch { sync = null; }
      }
      const isConfigured = configured(cfg);
      const authorized = Boolean(sync && ['ok', 'empty', 'partial'].includes(sync.status));
      out.push({
        account,
        alias: typeof cfg.alias === 'string' && cfg.alias ? cfg.alias.slice(0, 50) : null,
        configured: isConfigured,
        authorized,
        status: sync && sync.status ? sync.status : (isConfigured ? 'unknown' : 'not_configured'),
        lastSyncedAt: sync && Number.isFinite(sync.syncedAt) ? sync.syncedAt : null,
        total: sync && Number.isFinite(sync.total) ? sync.total : null,
        count: sync && Number.isFinite(sync.count) ? sync.count : null,
        lockIds: Array.isArray(sync && sync.lockIds) ? sync.lockIds.map(String) : null,
      });
    }
    // 跨账号重复锁 ID：只做提示，不覆盖、不迁移。
    const [a, b] = out;
    const dupes = [];
    if (a && b && Array.isArray(a.lockIds) && Array.isArray(b.lockIds)) {
      const setB = new Set(b.lockIds);
      for (const id of a.lockIds) if (setB.has(id)) dupes.push(id);
    }
    for (const row of out) {
      row.duplicateLockIds = dupes;
      delete row.lockIds; // 不外送完整 ID 集合
    }
    return out;
  }
}

module.exports = {
  createTtlockListService: (opts) => new TtlockListService(opts),
  ACCOUNTS,
  PREFIX,
  configured,
  sanitizeLock,
  md5Hex,
  printable,
  AUTH_URL,
  API_URL,
};
