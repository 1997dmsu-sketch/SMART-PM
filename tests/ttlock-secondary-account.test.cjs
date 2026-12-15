'use strict';
// 通通锁第二账号（secondary）只读接入 —— 离线回归。
// 全部使用合成内存数据库与注入的假 fetch，不触网、不加载真实云 SDK、不读写设备。
const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryDB } = require('./support/tenant-auth-memory-db.cjs');
const { createTtlockListService } = require('../cloudfunctions/listTtlockLocks/lib/service');
const { createMain } = require('../cloudfunctions/listTtlockLocks');

const now = () => 1700000000000;

function makeLock(id, extra = {}) {
  return { lockId: id, lockName: '锁 ' + id, lockAlias: '别名 ' + id, lockMac: 'MAC' + id,
    electricQuantity: 88, hasGateway: 1, groupId: 'grp', lockData: 'SECRET_LOCKDATA', _raw: 'SECRET_RAW', ...extra };
}

function seedConfig(db, prefix, creds, { token = null, sync = null, alias = null } = {}) {
  const rows = [
    ['client_id', creds.clientId],
    ['client_secret', creds.clientSecret],
    ['username', creds.username],
    ['password_md5', creds.passwordMd5],
  ];
  if (token) rows.push(['token', token]);
  if (sync) rows.push(['sync', sync]);
  if (alias) rows.push(['alias', alias]);
  for (const [field, value] of rows) {
    if (value !== null && value !== undefined) {
      db.collection('sys_config').add({ data: { key: prefix + field, value } });
    }
  }
}
const PRIMARY = { clientId: 'pid', clientSecret: 'psecret', username: 'puser', passwordMd5: 'pmd5' };
const SECONDARY = { clientId: 'sid', clientSecret: 'ssecret', username: 'suser', passwordMd5: 'smd5' };

// 可编程假 fetch：记录调用，按 URL 路由到 oauth/list 处理器。
function fakeFetch(handlers) {
  const calls = { oauth: [], list: [] };
  async function fetch(url, options) {
    const body = new URLSearchParams(options.body || '');
    const params = Object.fromEntries(body);
    if (url.includes('/oauth2/token')) {
      calls.oauth.push(params);
      const r = handlers.oauth ? handlers.oauth(params, calls) : { access_token: 'tok-' + (calls.oauth.length) };
      return { json: async () => r, status: 200, ok: true };
    }
    if (url.includes('/v3/lock/list')) {
      calls.list.push(params);
      const r = handlers.list ? handlers.list(params, calls) : { list: [], total: 0, pages: 1 };
      return { json: async () => r, status: 200, ok: true };
    }
    return { json: async () => ({ errcode: 500 }), status: 500, ok: false };
  }
  return { fetch, calls };
}

function serviceWith(db, handlers, opts = {}) {
  const fx = fakeFetch(handlers);
  const service = createTtlockListService({ db, fetch: fx.fetch, now: () => (opts.now ? opts.now() : now()) });
  return { service, calls: fx.calls };
}

test('primary 默认路径保持兼容：无 account 时用 ttlock_ 前缀并只写 primary token', async () => {
  const db = new MemoryDB();
  seedConfig(db, 'ttlock_', PRIMARY);
  const { service, calls } = serviceWith(db, {
    oauth: () => ({ access_token: 'ptok' }),
    list: (b) => ({ list: [makeLock(1)], total: 1, pages: 1 }),
  });
  const r = await service.listLocks('primary');
  assert.equal(r.code, 0);
  assert.equal(r.status, 'ok');
  assert.equal(r.account, 'primary');
  assert.equal(r.total, 1);
  assert.equal(r.count, 1);
  assert.equal(r.locks[0].lockId, '1');
  assert.equal(calls.oauth[0].clientId, 'pid');
  assert.equal(calls.oauth[0].username, 'puser');
  assert.equal(calls.oauth[0].password, 'pmd5');
  const tokenRow = db.rows('sys_config').find((x) => x.key === 'ttlock_token');
  assert.ok(tokenRow, 'primary token 已回写');
  assert.equal(db.rows('sys_config').some((x) => x.key.startsWith('ttlock_secondary_')), false);
});

test('secondary 独立鉴权、独立缓存：凭证与令牌不与 primary 混淆', async () => {
  const db = new MemoryDB();
  seedConfig(db, 'ttlock_', PRIMARY);
  seedConfig(db, 'ttlock_secondary_', SECONDARY);
  const { service, calls } = serviceWith(db, {
    oauth: (b) => ({ access_token: b.username === 'suser' ? 'stok' : 'ptok' }),
    list: (b) => ({ list: [makeLock(7)], total: 1, pages: 1 }),
  });
  const r = await service.listLocks('secondary');
  assert.equal(r.code, 0);
  assert.equal(calls.oauth[0].clientId, 'sid');
  assert.equal(calls.oauth[0].username, 'suser');
  assert.equal(calls.oauth[0].password, 'smd5');
  const stok = db.rows('sys_config').find((x) => x.key === 'ttlock_secondary_token');
  assert.ok(stok);
  assert.equal(db.rows('sys_config').find((x) => x.key === 'ttlock_token'), undefined, '不写 primary token');
});

test('无效账号被拒绝，不触网', async () => {
  const db = new MemoryDB();
  const { service, calls } = serviceWith(db, {});
  await assert.rejects(() => service.listLocks('other'), (e) => e.code === 'TTLOCK_INVALID_ACCOUNT');
  assert.equal(calls.oauth.length, 0);
  assert.equal(calls.list.length, 0);
});

test('未配置返回 TTLOCK_NOT_CONFIGURED，不触网、不回落', async () => {
  const db = new MemoryDB();
  seedConfig(db, 'ttlock_', PRIMARY);
  const { service, calls } = serviceWith(db, {});
  const r = await service.listLocks('secondary');
  assert.equal(r.code, 'TTLOCK_NOT_CONFIGURED');
  assert.equal(r.status, 'not_configured');
  assert.equal(r.account, 'secondary');
  assert.equal(calls.oauth.length, 0);
  assert.equal(calls.list.length, 0);
});

test('OAuth 失败返回 TTLOCK_AUTH_FAILED，绝不回落 primary', async () => {
  const db = new MemoryDB();
  seedConfig(db, 'ttlock_', PRIMARY);
  seedConfig(db, 'ttlock_secondary_', SECONDARY);
  const { service, calls } = serviceWith(db, {
    oauth: () => ({ errcode: 10001 }), // 无 access_token
  });
  const r = await service.listLocks('secondary');
  assert.equal(r.code, 'TTLOCK_AUTH_FAILED');
  assert.equal(r.status, 'auth_failed');
  assert.equal(calls.oauth.length, 1);
  assert.equal(calls.oauth[0].username, 'suser', '只尝试 secondary，不试 primary');
  assert.equal(calls.list.length, 0);
});

test('空清单与未授权明确区分：授权成功但 0 把锁为 empty', async () => {
  const db = new MemoryDB();
  seedConfig(db, 'ttlock_secondary_', SECONDARY);
  const { service } = serviceWith(db, {
    oauth: () => ({ access_token: 'stok' }),
    list: () => ({ list: [], total: 0, pages: 1 }),
  });
  const r = await service.listLocks('secondary');
  assert.equal(r.code, 0);
  assert.equal(r.status, 'empty');
  assert.equal(r.total, 0);
  assert.equal(r.count, 0);
  assert.deepEqual(r.locks, []);
});

test('超过 100 把锁完整分页拉取（2500 把 → 3 页，pageSize 1000）', async () => {
  const db = new MemoryDB();
  seedConfig(db, 'ttlock_secondary_', SECONDARY);
  const all = Array.from({ length: 2500 }, (_, i) => makeLock(1000 + i));
  const { service, calls } = serviceWith(db, {
    oauth: () => ({ access_token: 'stok' }),
    list: (b) => {
      const pageNo = Number(b.pageNo);
      const slice = all.slice((pageNo - 1) * 1000, pageNo * 1000);
      return { list: slice, total: 2500, pages: 3 };
    },
  });
  const r = await service.listLocks('secondary');
  assert.equal(r.code, 0);
  assert.equal(r.count, 2500);
  assert.equal(r.total, 2500);
  assert.equal(r.partial, false);
  assert.equal(calls.list.length, 3);
  assert.deepEqual(calls.list.map((c) => c.pageNo), ['1', '2', '3']);
  assert.equal(r.locks[0].lockId, '1000');
  assert.equal(r.locks[2499].lockId, '3499');
});

test('供应商分页缺口被标记为 partial，不谎报完整', async () => {
  const db = new MemoryDB();
  seedConfig(db, 'ttlock_secondary_', SECONDARY);
  const { service } = serviceWith(db, {
    oauth: () => ({ access_token: 'stok' }),
    list: (b) => (b.pageNo === '1' ? { list: [makeLock(1)], total: 3, pages: 2 } : { list: [], total: 3, pages: 2 }),
  });
  const r = await service.listLocks('secondary');
  assert.equal(r.code, 0);
  assert.equal(r.status, 'partial');
  assert.equal(r.partial, true);
  assert.equal(r.count, 1);
  assert.equal(r.total, 3);
});

test('过期/被撤销缓存令牌：自动清缓存并仅重取一次后成功', async () => {
  const db = new MemoryDB();
  const cachedToken = JSON.stringify({ access_token: 'stale-token', expireTime: now() + 60 * 60 * 1000 });
  seedConfig(db, 'ttlock_secondary_', SECONDARY, { token: cachedToken });
  let oauthCount = 0;
  const { service, calls } = serviceWith(db, {
    oauth: () => { oauthCount += 1; return { access_token: 'fresh-token-' + oauthCount }; },
    list: (b) => {
      if (b.accessToken === 'stale-token') return { errcode: 10003, errmsg: 'access token expired', list: [], total: 0 };
      return { list: [makeLock(9)], total: 1, pages: 1 };
    },
  });
  const r = await service.listLocks('secondary');
  assert.equal(r.code, 0);
  assert.equal(r.status, 'ok');
  assert.equal(r.locks[0].lockId, '9');
  assert.equal(oauthCount, 1, '只刷新一次');
  const tok = JSON.parse(db.rows('sys_config').find((x) => x.key === 'ttlock_secondary_token').value);
  assert.equal(tok.access_token, 'fresh-token-1');
  assert.equal(calls.list[0].accessToken, 'stale-token');
  assert.equal(calls.list[1].accessToken, 'fresh-token-1');
});

test('供应商列表错误：返回 list_failed，只带数字 errcode、不泄漏 errmsg', async () => {
  const db = new MemoryDB();
  seedConfig(db, 'ttlock_secondary_', SECONDARY);
  const { service } = serviceWith(db, {
    oauth: () => ({ access_token: 'stok' }),
    list: () => ({ errcode: 20001, errmsg: 'VENDOR_INTERNAL_SECRET', list: [] }),
  });
  const r = await service.listLocks('secondary');
  assert.equal(r.code, 'TTLOCK_LIST_FAILED');
  assert.equal(r.status, 'list_failed');
  assert.equal(r.vendor, 20001);
  assert.equal(JSON.stringify(r).includes('VENDOR_INTERNAL_SECRET'), false);
  assert.equal(JSON.stringify(r).includes('ssecret'), false);
});

test('并发刷新单飞：同一账号无令牌时多次并发只发起一次 OAuth', async () => {
  const db = new MemoryDB();
  seedConfig(db, 'ttlock_secondary_', SECONDARY);
  let oauthCount = 0;
  const { service } = serviceWith(db, {
    oauth: () => { oauthCount += 1; return new Promise((resolve) => setTimeout(() => resolve({ access_token: 'tok-' + oauthCount }), 5)); },
    list: () => ({ list: [makeLock(1)], total: 1, pages: 1 }),
  });
  const results = await Promise.all([service.listLocks('secondary'), service.listLocks('secondary'), service.listLocks('secondary')]);
  for (const r of results) assert.equal(r.code, 0);
  assert.equal(oauthCount, 1, '三次并发只刷新一次 token');
});

test('敏感字段过滤：lockData/_raw/凭据/密码摘要绝不出现在响应', async () => {
  const db = new MemoryDB();
  seedConfig(db, 'ttlock_secondary_', SECONDARY);
  const { service } = serviceWith(db, {
    oauth: () => ({ access_token: 'stok', refresh_token: 'SECRET_REFRESH' }),
    list: () => ({ list: [makeLock(1, { lockData: 'D', _raw: 'R' })], total: 1, pages: 1 }),
  });
  const r = await service.listLocks('secondary');
  assert.equal(r.code, 0);
  const text = JSON.stringify(r);
  for (const secret of ['ssecret', 'smd5', 'SECRET_LOCKDATA', 'SECRET_RAW', 'SECRET_REFRESH', 'stok']) {
    assert.equal(text.includes(secret), false, '不得泄漏 ' + secret);
  }
  assert.deepEqual(Object.keys(r.locks[0]).sort(), ['electricQuantity', 'groupId', 'hasGateway', 'lockId', 'lockMac', 'lockName'].sort());
});

test('账号与锁 ID 联合：listAccounts 只提示跨账号重复，不覆盖不迁移', async () => {
  const db = new MemoryDB();
  seedConfig(db, 'ttlock_', PRIMARY, { alias: '主账号', sync: JSON.stringify({ syncedAt: 1000, total: 2, count: 2, status: 'ok', lockIds: [1, 2] }) });
  seedConfig(db, 'ttlock_secondary_', SECONDARY, { alias: '第二账号', sync: JSON.stringify({ syncedAt: 2000, total: 2, count: 2, status: 'ok', lockIds: [2, 3] }) });
  const { service } = serviceWith(db, {});
  const accounts = await service.listAccounts();
  assert.equal(accounts.length, 2);
  const p = accounts.find((a) => a.account === 'primary');
  const s = accounts.find((a) => a.account === 'secondary');
  assert.equal(p.alias, '主账号');
  assert.equal(s.alias, '第二账号');
  assert.equal(p.authorized, true);
  assert.equal(s.authorized, true);
  assert.deepEqual(p.duplicateLockIds, ['2']);
  assert.deepEqual(s.duplicateLockIds, ['2']);
  assert.equal('lockIds' in p, false, '不外送完整锁 ID 集合');
  assert.equal(JSON.stringify(accounts).includes('psecret'), false);
});

test('同步元数据回写：成功后写入 last sync（syncedAt/total/count/status）', async () => {
  const db = new MemoryDB();
  seedConfig(db, 'ttlock_secondary_', SECONDARY);
  const { service } = serviceWith(db, {
    oauth: () => ({ access_token: 'stok' }),
    list: () => ({ list: [makeLock(1), makeLock(2)], total: 2, pages: 1 }),
  });
  await service.listLocks('secondary');
  const sync = JSON.parse(db.rows('sys_config').find((x) => x.key === 'ttlock_secondary_sync').value);
  assert.equal(sync.total, 2);
  assert.equal(sync.count, 2);
  assert.equal(sync.status, 'ok');
  assert.ok(Number.isFinite(sync.syncedAt));
});

// —— 云函数入口：鉴权修复（无身份一律拒绝，不再信任缺失微信身份） ——
function adminEnv(db, { openid = 'admin-openid', appid = 'admin-app', role = 'admin' } = {}) {
  db.collection('users').add({ data: { _id: 'u1', _openid: openid, role, enabled: true } });
  const cloud = { DYNAMIC_CURRENT_ENV: 'env', init() {}, getWXContext: () => ({ OPENID: openid, APPID: appid }) };
  return cloud;
}

test('云函数：管理员 + 有效微信身份可读列表', async () => {
  const db = new MemoryDB();
  seedConfig(db, 'ttlock_secondary_', SECONDARY);
  const fx = fakeFetch({ oauth: () => ({ access_token: 'stok' }), list: () => ({ list: [makeLock(1)], total: 1, pages: 1 }) });
  const main = createMain({ cloud: adminEnv(db), db, fetch: fx.fetch });
  const r = await main({ account: 'secondary' });
  assert.equal(r.code, 0);
  assert.equal(r.account, 'secondary');
});

test('云函数：缺失微信身份一律拒绝（IDENTITY_REQUIRED）', async () => {
  const db = new MemoryDB();
  seedConfig(db, 'ttlock_secondary_', SECONDARY);
  const fx = fakeFetch({});
  const cloud = { DYNAMIC_CURRENT_ENV: 'env', init() {}, getWXContext: () => ({}) };
  const main = createMain({ cloud, db, fetch: fx.fetch });
  const r = await main({ account: 'secondary' });
  assert.equal(r.code, 403);
  assert.equal(r.msg, 'IDENTITY_REQUIRED');
  assert.equal(fx.calls.list.length, 0);
  assert.equal(fx.calls.oauth.length, 0);
});

test('云函数：非管理员（居民/普通用户）被拒绝且不触网', async () => {
  const db = new MemoryDB();
  seedConfig(db, 'ttlock_secondary_', SECONDARY);
  const fx = fakeFetch({});
  const main = createMain({ cloud: adminEnv(db, { role: 'resident' }), db, fetch: fx.fetch });
  const r = await main({ account: 'secondary' });
  assert.equal(r.code, 403);
  assert.equal(r.msg, 'PERMISSION_DENIED');
  assert.equal(fx.calls.list.length, 0);
});

test('云函数：账号参数未通过校验返回 TTLOCK_INVALID_ACCOUNT', async () => {
  const db = new MemoryDB();
  seedConfig(db, 'ttlock_', PRIMARY);
  const fx = fakeFetch({});
  const main = createMain({ cloud: adminEnv(db), db, fetch: fx.fetch });
  const r = await main({ account: 'tertiary' });
  assert.equal(r.code, 'TTLOCK_INVALID_ACCOUNT');
  assert.equal(fx.calls.list.length, 0);
});
