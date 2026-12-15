import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { AdminTtlockAccounts } from "../lib/ttlock-accounts.mjs";

const require = createRequire(import.meta.url);
const { MemoryDB } = require("../../tests/support/tenant-auth-memory-db.cjs");
const { md5Hex, createTtlockListService } = require("../../cloudfunctions/listTtlockLocks/lib/service.js");

const ADMIN = { id: "a1", username: "admin", role: "admin" };
const VIEWER = { id: "v1", username: "viewer", role: "viewer" };
const PRIMARY = { clientId: "pid", clientSecret: "psecret", username: "puser", passwordMd5: "pmd5" };

function seedConfig(db, prefix, creds, extra = {}) {
  const rows = [
    ["client_id", creds.clientId],
    ["client_secret", creds.clientSecret],
    ["username", creds.username],
    ["password_md5", creds.passwordMd5],
    ...Object.entries(extra),
  ];
  for (const [field, value] of rows) {
    if (value !== undefined && value !== null) {
      db.collection("sys_config").add({ data: { key: prefix + field, value } });
    }
  }
}
function fakeFetch(handler = {}) {
  const calls = { oauth: 0, list: 0 };
  const fetch = async (url, options) => {
    if (url.includes("/oauth2/token")) { calls.oauth += 1; return { json: async () => ({ access_token: "tok" }), status: 200, ok: true }; }
    if (url.includes("/v3/lock/list")) { calls.list += 1; return { json: async () => ({ list: [{ lockId: 1, lockName: "门锁" }], total: 1, pages: 1 }), status: 200, ok: true }; }
    return { json: async () => ({}), status: 200, ok: true };
  };
  return { fetch, calls };
}

test("listAccounts 只返回脱敏账号元数据，不含任何凭据", async () => {
  const db = new MemoryDB();
  seedConfig(db, "ttlock_", PRIMARY, { alias: "主账号", sync: JSON.stringify({ syncedAt: 1, total: 3, count: 3, status: "ok", lockIds: [1, 2, 3] }) });
  const facade = new AdminTtlockAccounts({ database: db, fetchImpl: fakeFetch().fetch, now: () => 5 });
  const accounts = await facade.listAccounts(ADMIN);
  assert.equal(accounts.length, 2);
  assert.equal(accounts[0].account, "primary");
  assert.equal(accounts[0].alias, "主账号");
  assert.equal(accounts[0].authorized, true);
  assert.equal(accounts[0].total, 3);
  const text = JSON.stringify(accounts);
  for (const secret of ["psecret", "pmd5", "puser"]) assert.equal(text.includes(secret), false);
});

test("listAccounts 与 listLocks 拒绝非管理员 actor", async () => {
  const db = new MemoryDB();
  const facade = new AdminTtlockAccounts({ database: db, fetchImpl: fakeFetch().fetch });
  for (const actor of [null, undefined, VIEWER, { role: "resident" }]) {
    await assert.rejects(() => facade.listAccounts(actor), (e) => e.code === "ADMIN_REQUIRED");
    await assert.rejects(() => facade.listLocks(actor, "primary"), (e) => e.code === "ADMIN_REQUIRED");
  }
});

test("saveCredentials 服务端 MD5 落库，明文与摘要不回显", async () => {
  const db = new MemoryDB();
  const facade = new AdminTtlockAccounts({ database: db, fetchImpl: fakeFetch().fetch });
  const r = await facade.saveCredentials(ADMIN, {
    account: "secondary", clientId: "sid", clientSecret: "ssecret", username: "suser", password: "S3cret-Pass",
  });
  assert.equal(r.ok, true);
  assert.equal(r.configured, true);
  assert.equal(JSON.stringify(r).includes("S3cret-Pass"), false);
  assert.equal(JSON.stringify(r).includes("ssecret"), false);
  const rows = db.rows("sys_config");
  const get = (key) => rows.find((x) => x.key === key)?.value;
  assert.equal(get("ttlock_secondary_client_id"), "sid");
  assert.equal(get("ttlock_secondary_client_secret"), "ssecret");
  assert.equal(get("ttlock_secondary_username"), "suser");
  assert.equal(get("ttlock_secondary_password_md5"), md5Hex("S3cret-Pass"));
  assert.notEqual(get("ttlock_secondary_password_md5"), "S3cret-Pass");
});

test("saveCredentials 复用 primary 应用凭据：仅服务端复制，不回显", async () => {
  const db = new MemoryDB();
  seedConfig(db, "ttlock_", PRIMARY);
  const facade = new AdminTtlockAccounts({ database: db, fetchImpl: fakeFetch().fetch });
  const r = await facade.saveCredentials(ADMIN, { account: "secondary", username: "suser", password: "S3cret-Pass", reuseApp: true });
  assert.equal(r.ok, true);
  const get = (key) => db.rows("sys_config").find((x) => x.key === key)?.value;
  assert.equal(get("ttlock_secondary_client_id"), "pid");
  assert.equal(get("ttlock_secondary_client_secret"), "psecret");
  assert.equal(JSON.stringify(r).includes("psecret"), false);
});

test("saveCredentials 复用应用凭据仅限 secondary；primary 复用被拒", async () => {
  const db = new MemoryDB();
  seedConfig(db, "ttlock_", PRIMARY);
  const facade = new AdminTtlockAccounts({ database: db, fetchImpl: fakeFetch().fetch });
  await assert.rejects(
    () => facade.saveCredentials(ADMIN, { account: "primary", username: "u", password: "S3cret-Pass", reuseApp: true }),
    (e) => e.code === "INVALID_INPUT",
  );
});

test("saveCredentials 换凭据后清除该账号旧 token，避免串号", async () => {
  const db = new MemoryDB();
  seedConfig(db, "ttlock_secondary_", { clientId: "old", clientSecret: "x", username: "old", passwordMd5: "y" }, {
    token: JSON.stringify({ access_token: "old-token", expireTime: Date.now() + 100000 }),
  });
  const facade = new AdminTtlockAccounts({ database: db, fetchImpl: fakeFetch().fetch });
  await facade.saveCredentials(ADMIN, { account: "secondary", clientId: "new", clientSecret: "z", username: "new", password: "S3cret-Pass" });
  assert.equal(db.rows("sys_config").find((x) => x.key === "ttlock_secondary_token"), undefined);
});

test("saveAlias 校验长度并落库，不回显无关字段", async () => {
  const db = new MemoryDB();
  const facade = new AdminTtlockAccounts({ database: db, fetchImpl: fakeFetch().fetch });
  const r = await facade.saveAlias(ADMIN, { account: "secondary", alias: "第二账号" });
  assert.equal(r.ok, true);
  assert.equal(db.rows("sys_config").find((x) => x.key === "ttlock_secondary_alias")?.value, "第二账号");
  await assert.rejects(() => facade.saveAlias(ADMIN, { account: "secondary", alias: "" }), (e) => e.code === "INVALID_ALIAS");
  await assert.rejects(() => facade.saveAlias(ADMIN, { account: "secondary", alias: "x".repeat(51) }), (e) => e.code === "INVALID_ALIAS");
});

test("sync 触发只读拉取并写审计，不写凭证", async () => {
  const db = new MemoryDB();
  seedConfig(db, "ttlock_secondary_", { clientId: "sid", clientSecret: "ssecret", username: "suser", passwordMd5: "smd5" });
  const { fetch, calls } = fakeFetch();
  const facade = new AdminTtlockAccounts({ database: db, fetchImpl: fetch, now: () => 5 });
  const r = await facade.sync(ADMIN, { account: "secondary" });
  assert.equal(r.code, 0);
  assert.equal(calls.oauth, 1);
  assert.equal(calls.list, 1);
  const audit = db.rows("admin_audit");
  assert.ok(audit.some((a) => a.action === "ttlock-sync" && a.account === "secondary"));
  assert.equal(JSON.stringify(audit).includes("ssecret"), false);
});

test("listLocks 脱敏 DTO 与云函数一致（共用 lib/service）", async () => {
  const db = new MemoryDB();
  seedConfig(db, "ttlock_secondary_", { clientId: "sid", clientSecret: "ssecret", username: "suser", passwordMd5: "smd5" });
  const { fetch } = fakeFetch();
  const facade = new AdminTtlockAccounts({ database: db, fetchImpl: fetch });
  const r = await facade.listLocks(ADMIN, "secondary");
  assert.equal(r.code, 0);
  assert.deepEqual(Object.keys(r.locks[0]).sort(), ["electricQuantity", "groupId", "hasGateway", "lockId", "lockMac", "lockName"].sort());
  assert.equal(JSON.stringify(r).includes("ssecret"), false);
});
