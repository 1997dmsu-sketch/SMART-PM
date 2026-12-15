import { test } from "node:test";
import assert from "node:assert/strict";
import { ttlockAccountView, ttlockLockView, createTtlockAccountsPage } from "../public/ttlock-accounts.js";

const response = (payload, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => payload });
const acct = (account, over = {}) => ({ account, alias: account === "primary" ? "主账号" : "第二账号", configured: true,
  authorized: true, status: "ok", lastSyncedAt: 1000, total: 1, duplicateLockIds: [], ...over });
const locks = (id, extra = {}) => ({ code: 0, status: "ok", account: "primary", total: 1, count: 1, syncedAt: 1000,
  locks: [{ lockId: id, lockName: "锁" + id, lockMac: "MAC", electricQuantity: 88, hasGateway: true, groupId: "g" }],
  duplicateLockIds: [], ...extra });

test("视图投影：合法账号/锁数据通过，异常数据拒绝，秘密字段不外泄", () => {
  assert.equal(ttlockAccountView(acct("primary")).account, "primary");
  assert.equal(ttlockAccountView({ ...acct("secondary"), alias: null }).alias, "第二账号");
  assert.equal(ttlockAccountView(acct("primary")).duplicateCount, 0);
  assert.equal(ttlockAccountView(acct("primary", { duplicateLockIds: ["1", "2"] })).duplicateCount, 2);
  assert.throws(() => ttlockAccountView({ account: "tertiary", configured: true, authorized: true }));
  assert.throws(() => ttlockAccountView({ account: "primary", configured: "yes", authorized: true }));

  const lock = ttlockLockView({ lockId: "123", lockName: "门锁", lockMac: "M", electricQuantity: 10, hasGateway: true, groupId: "g" });
  assert.deepEqual(Object.keys(lock).sort(), ["electricQuantity", "groupId", "hasGateway", "lockId", "lockMac", "lockName"].sort());
  assert.throws(() => ttlockLockView({ lockId: "", lockName: "x" }));
  assert.throws(() => ttlockLockView({ lockName: "无ID" }));
});

class Element {
  constructor(id = "") { this.id = id; this.value = ""; this.hidden = true; this.disabled = false; this.checked = false;
    this.textContent = ""; this.children = []; this.listeners = new Map(); this.isFragment = false; }
  addEventListener(type, fn) { this.listeners.set(type, fn); }
  append(...nodes) { this.children.push(...nodes.flatMap((n) => (n && n.isFragment ? n.children : [n]))); }
  replaceChildren(...nodes) { this.children = nodes.flatMap((n) => (n && n.isFragment ? n.children : [n])); }
  emit(type) { return this.listeners.get(type)?.({ preventDefault() {} }); }
}
function documentFixture() {
  const ids = ["page-message", "cred-client-secret", "cred-password", "account-content", "account-login", "login-message",
    "account-rows", "accounts-message", "lock-rows", "lock-account-label", "lock-summary", "lock-page-info",
    "lock-prev", "lock-next", "select-primary", "select-secondary", "sync-locks", "reload-accounts",
    "cred-account", "cred-reuse", "cred-client-id", "cred-username", "credentials-form",
    "alias-account", "alias-name", "alias-form"];
  const nodes = new Map(ids.map((id) => [id, new Element(id)]));
  return {
    getElementById(id) { const node = nodes.get(id); assert.ok(node, `unknown element ${id}`); return node; },
    querySelectorAll() { return [...nodes.values()]; },
    createElement() { return new Element(); },
    createDocumentFragment() { const f = new Element(); f.isFragment = true; return f; },
  };
}

test("非管理员页面只调 /api/me，隐藏内容且无法触发任何请求", async () => {
  const doc = documentFixture(), calls = [];
  const page = createTtlockAccountsPage({ document: doc, fetch: async (path) => { calls.push(path); return response({ account: { role: "viewer" }, csrf: "csrf" }); } });
  await page.start();
  assert.deepEqual(calls, ["/api/me"]);
  assert.equal(doc.getElementById("account-content").hidden, true);
  assert.equal(doc.getElementById("account-login").hidden, false);
});

test("切换账号后旧账号迟到响应不覆盖当前账号", async () => {
  const doc = documentFixture();
  let primaryCount = 0, resolveLate = null;
  const fetch = async (path) => {
    if (path === "/api/me") return response({ account: { role: "admin" }, csrf: "csrf" });
    if (path === "/api/ttlock/accounts") return response({ accounts: [acct("primary"), acct("secondary")] });
    if (path.includes("/api/ttlock/locks?account=primary")) {
      primaryCount += 1;
      if (primaryCount === 1) return response(locks("P1"));
      return new Promise((resolve) => { resolveLate = () => resolve(response(locks("P2"))); }); // 第二次主账号加载挂起
    }
    if (path.includes("/api/ttlock/locks?account=secondary")) return response(locks("S1", { account: "secondary" }));
    return response({});
  };
  const page = createTtlockAccountsPage({ document: doc, fetch });
  await page.start();
  assert.equal(doc.getElementById("lock-account-label").textContent, "主账号");
  // 再次加载主账号（挂起），随后切到第二账号（立即返回）
  doc.getElementById("select-primary").emit("click");
  doc.getElementById("select-secondary").emit("click");
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(resolveLate, "第二次主账号请求应已挂起");
  resolveLate(); // 迟到的主账号响应现在返回
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(doc.getElementById("lock-account-label").textContent, "第二账号");
  const firstRow = doc.getElementById("lock-rows").children[0];
  assert.equal(firstRow.children[0].textContent, "S1", "迟到 P2 不得覆盖第二账号 S1");
});

test("安全录入：密码在等待响应前即从页面清空，仅发送到凭据接口并带 CSRF", async () => {
  const doc = documentFixture(), calls = [];
  let release; const pending = new Promise((r) => { release = r; });
  const fetch = async (path, init) => {
    calls.push({ path, init });
    if (path === "/api/me") return response({ account: { role: "admin" }, csrf: "csrf" });
    if (path === "/api/ttlock/accounts") return response({ accounts: [acct("primary"), acct("secondary")] });
    if (path.includes("/api/ttlock/locks")) return response(locks("P1"));
    assert.equal(path, "/api/ttlock/credentials");
    await pending;
    return response({ ok: true, account: "secondary", configured: true });
  };
  const page = createTtlockAccountsPage({ document: doc, fetch });
  await page.start();
  doc.getElementById("cred-account").value = "secondary";
  doc.getElementById("cred-reuse").checked = false;
  doc.getElementById("cred-client-id").value = "cid";
  doc.getElementById("cred-client-secret").value = "csec";
  doc.getElementById("cred-username").value = "suser";
  doc.getElementById("cred-password").value = "S3cret-Pass";
  const submitting = doc.getElementById("credentials-form").emit("submit");
  assert.equal(doc.getElementById("cred-password").value, "", "等待响应前密码已清空");
  assert.equal(doc.getElementById("cred-client-secret").value, "");
  const call = calls.find((c) => c.init?.method === "POST");
  const body = JSON.parse(call.init.body);
  assert.deepEqual(Object.keys(body).sort(), ["account", "clientId", "clientSecret", "password", "reuseApp", "username"].sort());
  assert.equal(body.password, "S3cret-Pass");
  assert.equal(call.init.headers["X-CSRF-Token"], "csrf");
  assert.equal(call.init.credentials, "same-origin");
  release();
  await submitting;
  assert.equal(calls.filter((c) => c.init?.method === "POST").length, 1);
});
