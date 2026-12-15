import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  createTtlockListService,
  ACCOUNTS,
  PREFIX,
  configured,
  md5Hex,
  printable,
} = require("../../cloudfunctions/listTtlockLocks/lib/service.js");

/**
 * 管理后台通通锁多账号门面。只读拉锁列表复用云函数同源的 lib/service 纯逻辑；
 * 这里额外提供仅管理员可用的安全凭据录入、别名与只读同步触发。
 *
 * 安全边界：
 * - actor 必须来自服务端已认证的 admin 会话（server.mjs 的 accounts.json），
 *   绝不信任浏览器提交的角色。
 * - 密码只在本次请求内存中做 MD5 后落库为 password_md5，明文不落库、不回显、
 *   不进审计、不进日志。
 * - 凭据（clientSecret/password_md5/token）永不通过本门面返回。
 */

function closedInput(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    const err = new Error("INVALID_INPUT");
    err.code = "INVALID_INPUT";
    throw err;
  }
  const copy = {};
  for (const key of allowed) {
    if (Object.hasOwn(value, key)) copy[key] = value[key];
  }
  return copy;
}
function fail(code) {
  const err = new Error(code);
  err.code = code;
  throw err;
}

export class AdminTtlockAccounts {
  constructor({ database, now, fetchImpl }) {
    this.db = database;
    this.service = createTtlockListService({ db: database, now, fetch: fetchImpl });
    this.now = typeof now === "function" ? now : Date.now;
  }

  _requireAdmin(actor) {
    if (!actor || typeof actor !== "object" || actor.role !== "admin") fail("ADMIN_REQUIRED");
  }

  async _audit(actor, action, account) {
    try {
      await this.db.collection("admin_audit").add({
        data: {
          actor: actor.username || actor.id || "admin",
          actorId: actor.id || actor._id || "",
          action,
          account,
          createdAt: this.now(),
        },
      });
    } catch {
      // 审计失败不阻断业务，但凭据本身从不写入审计。
    }
  }

  async listAccounts(actor) {
    this._requireAdmin(actor);
    return this.service.listAccounts();
  }

  async listLocks(actor, account) {
    this._requireAdmin(actor);
    if (!ACCOUNTS.includes(account)) fail("TTLOCK_INVALID_ACCOUNT");
    const result = await this.service.listLocks(account);
    // 跨账号重复锁只提示待核对：与另一账号最近一次同步的锁 ID 求交，不覆盖、不迁移。
    const other = account === "primary" ? "secondary" : "primary";
    try {
      const otherCfg = await this.service.readConfig(other);
      let otherIds = null;
      if (typeof otherCfg.sync === "string") {
        try {
          const sync = JSON.parse(otherCfg.sync);
          if (Array.isArray(sync && sync.lockIds)) otherIds = new Set(sync.lockIds.map(String));
        } catch { /* 忽略损坏的同步元数据 */ }
      }
      const ids = Array.isArray(result.locks) ? result.locks.map((l) => l.lockId) : [];
      result.duplicateLockIds = otherIds ? ids.filter((id) => otherIds.has(id)) : [];
    } catch {
      result.duplicateLockIds = [];
    }
    return result;
  }

  async sync(actor, input) {
    this._requireAdmin(actor);
    const { account } = closedInput(input, ["account"]);
    if (!ACCOUNTS.includes(account)) fail("TTLOCK_INVALID_ACCOUNT");
    const result = await this.service.listLocks(account);
    await this._audit(actor, result.code === 0 ? "ttlock-sync" : "ttlock-sync-failed", account);
    return result;
  }

  async saveAlias(actor, input) {
    this._requireAdmin(actor);
    const { account, alias } = closedInput(input, ["account", "alias"]);
    if (!ACCOUNTS.includes(account)) fail("TTLOCK_INVALID_ACCOUNT");
    if (typeof alias !== "string" || !alias.trim() || alias.length > 50 || /[\x00-\x1f\x7f]/.test(alias)) {
      fail("INVALID_ALIAS");
    }
    await this.service.upsert(PREFIX[account] + "alias", alias.trim());
    await this._audit(actor, "ttlock-alias", account);
    return { ok: true, account, alias: alias.trim() };
  }

  async saveCredentials(actor, input) {
    this._requireAdmin(actor);
    const { account, clientId, clientSecret, username, password, reuseApp } = closedInput(input, [
      "account", "clientId", "clientSecret", "username", "password", "reuseApp",
    ]);
    if (!ACCOUNTS.includes(account)) fail("TTLOCK_INVALID_ACCOUNT");
    if (!printable(username, 128)) fail("INVALID_USERNAME");
    if (typeof password !== "string" || password.length < 6 || password.length > 128 || /[\x00-\x1f\x7f]/.test(password)) {
      fail("INVALID_PASSWORD");
    }
    const prefix = PREFIX[account];
    let cid = clientId;
    let csec = clientSecret;
    if (reuseApp === true) {
      // 复用 primary 的开放平台应用凭据：服务端读取并复制，绝不回显给浏览器。
      if (account !== "secondary") fail("INVALID_INPUT");
      const pcfg = await this.service.readConfig("primary");
      if (!configured(pcfg)) fail("PRIMARY_APP_NOT_CONFIGURED");
      cid = pcfg.client_id;
      csec = pcfg.client_secret;
    } else if (!printable(cid, 4096) || !printable(csec, 4096)) {
      fail("INVALID_APP_CREDENTIALS");
    }
    const passwordMd5 = md5Hex(password);
    await this.service.upsert(prefix + "client_id", cid);
    await this.service.upsert(prefix + "client_secret", csec);
    await this.service.upsert(prefix + "username", username);
    await this.service.upsert(prefix + "password_md5", passwordMd5);
    await this.service.removeToken(account); // 换凭据后旧 token 失效，避免串号
    await this._audit(actor, "ttlock-credentials", account);
    return { ok: true, account, configured: true };
  }
}

export default AdminTtlockAccounts;
