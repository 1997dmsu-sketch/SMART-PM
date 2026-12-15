import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server.mjs";

let app, dir, url, admin, viewer;

async function request(path, { method = "GET", data, auth, csrf = true } = {}) {
  const headers = { Origin: url };
  if (auth) {
    headers.Cookie = auth.cookie;
    if (csrf) headers["X-CSRF-Token"] = auth.csrf;
  }
  if (data !== undefined) headers["Content-Type"] = "application/json";
  const r = await fetch(url + "/api/" + path, {
    method,
    headers,
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: r.headers.get("set-cookie")?.split(";")[0] };
}

// 注入假门面：捕获调用并返回固定结果，避免真实网络。
const calls = { accounts: 0, locks: 0, sync: 0, alias: 0, credentials: 0 };
const fakeFacade = {
  async listAccounts() { calls.accounts += 1; return [{ account: "primary", configured: true }]; },
  async listLocks(_a, account) { calls.locks += 1; return { code: 0, account, locks: [], total: 0, count: 0 }; },
  async sync(_a, input) { calls.sync += 1; return { code: 0, account: input.account }; },
  async saveAlias(_a, input) { calls.alias += 1; return { ok: true, account: input.account }; },
  async saveCredentials(_a, input) { calls.credentials += 1; return { ok: true, account: input.account }; },
};

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "smartpm-ttlock-"));
  app = await createApp({
    directory: dir,
    ttlockAccountsFactory: () => fakeFacade,
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${app.server.address().port}`;
  const r = await request("demo-login", { method: "POST", data: {}, auth: null });
  admin = { ...r.data, cookie: r.cookie };
  await app.accounts.save({ username: "viewer", name: "viewer", role: "viewer", password: "test-only-password-123", enabled: true });
  const v = await request("login", { method: "POST", data: { username: "viewer", password: "test-only-password-123" }, auth: null });
  viewer = { ...v.data, cookie: v.cookie };
});
after(async () => { await new Promise((r) => app.server.close(r)); await rm(dir, { recursive: true, force: true }); });

test("管理员可读账号清单、锁清单，并可同步/别名/凭据", async () => {
  const a = await request("ttlock/accounts", { auth: admin });
  assert.equal(a.status, 200);
  assert.equal(a.data.accounts[0].account, "primary");
  assert.equal(calls.accounts, 1);

  const l = await request("ttlock/locks?account=secondary", { auth: admin });
  assert.equal(l.status, 200);
  assert.equal(l.data.account, "secondary");
  assert.equal(calls.locks, 1);

  for (const [path, body, key] of [
    ["ttlock/sync", { account: "secondary" }, "sync"],
    ["ttlock/alias", { account: "secondary", alias: "第二账号" }, "alias"],
    ["ttlock/credentials", { account: "secondary", clientId: "c", clientSecret: "s", username: "u", password: "p12345" }, "credentials"],
  ]) {
    const r = await request(path, { method: "POST", data: body, auth: admin });
    assert.equal(r.status, 200, path);
    assert.equal(calls[key], 1, key);
  }
});

test("非管理员一律 403，且不调用门面", async () => {
  const before = { ...calls };
  for (const req of [
    request("ttlock/accounts", { auth: viewer }),
    request("ttlock/locks?account=primary", { auth: viewer }),
    request("ttlock/sync", { method: "POST", data: { account: "primary" }, auth: viewer }),
    request("ttlock/credentials", { method: "POST", data: { account: "primary" }, auth: viewer }),
  ]) {
    const r = await req;
    assert.equal(r.status, 403);
  }
  assert.deepEqual(calls, before);
});

test("未登录访问通通锁接口被拒绝", async () => {
  const r = await request("ttlock/accounts", { auth: null });
  assert.equal(r.status, 401);
});

test("凭据写接口要求 CSRF，缺失被拒且不调用门面", async () => {
  const before = calls.credentials;
  const r = await request("ttlock/credentials", {
    method: "POST",
    data: { account: "secondary", clientId: "c", clientSecret: "s", username: "u", password: "p12345" },
    auth: admin,
    csrf: false,
  });
  assert.equal(r.status, 403);
  assert.equal(calls.credentials, before);
});
