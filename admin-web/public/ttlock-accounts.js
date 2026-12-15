/** Same-origin admin page. Credentials never enter storage, list rows or messages. */
const BASE = "/api/ttlock";
const PAGE_SIZE = 20;
const STATUS_TEXT = Object.freeze({
  ok: "已授权", empty: "已授权（空清单）", partial: "已授权（部分）",
  not_configured: "未配置", auth_failed: "授权失败", list_failed: "同步失败", unknown: "未同步",
});
const ERROR_MESSAGES = Object.freeze({
  ADMIN_REQUIRED: "仅系统管理员可管理通通锁账号。",
  TTLOCK_INVALID_ACCOUNT: "账号标识无效，请选择主账号或第二账号。",
  TTLOCK_NOT_CONFIGURED: "该账号尚未配置通通锁凭据，请先录入。",
  TTLOCK_AUTH_FAILED: "通通锁授权失败（凭据无效或账号未授权），未回落其他账号。",
  TTLOCK_LIST_FAILED: "拉取门锁清单失败，未回落其他账号。",
  TTLOCK_CONFIG_CONFLICT: "配置记录异常，请联系维护人员核对。",
  INVALID_USERNAME: "通通锁账号格式无效。",
  INVALID_PASSWORD: "密码需为 6–128 个可打印字符。",
  INVALID_APP_CREDENTIALS: "clientId/clientSecret 格式无效。",
  INVALID_ALIAS: "别名需为 1–50 个可打印字符。",
  INVALID_INPUT: "提交格式无效。",
  PRIMARY_APP_NOT_CONFIGURED: "主账号应用凭据尚未配置，无法复用。",
  SERVICE_UNAVAILABLE: "服务暂不可用，本次未确认完成，请刷新核对。",
});

function textOr(v, fallback) { return typeof v === "string" && v ? v : fallback; }

/** Account metadata projection; server secret fields are never retained. */
export function ttlockAccountView(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)
    || !["primary", "secondary"].includes(row.account)
    || typeof row.configured !== "boolean"
    || typeof row.authorized !== "boolean") {
    throw new Error("账号清单格式无效，请联系管理员核对服务端版本。");
  }
  return {
    account: row.account,
    alias: textOr(row.alias, row.account === "primary" ? "主账号" : "第二账号").slice(0, 50),
    configured: row.configured,
    authorized: row.authorized,
    status: typeof row.status === "string" ? row.status : "unknown",
    lastSyncedAt: Number.isSafeInteger(row.lastSyncedAt) && row.lastSyncedAt > 0 ? row.lastSyncedAt : null,
    total: Number.isSafeInteger(row.total) ? row.total : null,
    duplicateCount: Array.isArray(row.duplicateLockIds) ? row.duplicateLockIds.length : 0,
    duplicateLockIds: Array.isArray(row.duplicateLockIds) ? row.duplicateLockIds.map(String).slice(0, 200) : [],
  };
}

/** Lock DTO projection; lockData/_raw/credentials are absent by construction. */
export function ttlockLockView(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)
    || typeof row.lockId !== "string" || !row.lockId) {
    throw new Error("门锁清单格式无效，请联系管理员核对服务端版本。");
  }
  return {
    lockId: row.lockId.slice(0, 64),
    lockName: textOr(row.lockName, "未命名").slice(0, 200),
    lockMac: textOr(row.lockMac, "—").slice(0, 64),
    electricQuantity: Number.isFinite(row.electricQuantity) ? row.electricQuantity : null,
    hasGateway: row.hasGateway === true,
    groupId: textOr(row.groupId, "—").slice(0, 128),
  };
}

export function createTtlockAccountsPage({ document: doc, fetch: fetcher }) {
  const state = { csrf: "", authorized: false, busy: false, selectedAccount: "primary", seq: 0, locks: [] };
  const $ = (id) => doc.getElementById(id);
  const message = (text) => { const el = $("page-message"); el.textContent = text; el.hidden = false; };
  const setBusy = (value) => {
    state.busy = value;
    for (const control of doc.querySelectorAll("#account-content button, #account-content input, #account-content select")) {
      control.disabled = value || !state.authorized;
    }
  };
  const clearSecrets = () => { $("cred-client-secret").value = ""; $("cred-password").value = ""; };

  async function request(path, data) {
    const init = { method: data === undefined ? "GET" : "POST", credentials: "same-origin", cache: "no-store",
      headers: { Accept: "application/json" } };
    if (data !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.headers["X-CSRF-Token"] = state.csrf;
      init.body = JSON.stringify(data);
    }
    let response, payload;
    try { response = await fetcher(path, init); payload = await response.json(); }
    catch { throw new Error("未获得服务端确认，请刷新列表核对；不要重复提交。"); }
    if (!response.ok || payload?.error) {
      if (response.status === 401 || response.status === 403) {
        state.authorized = false; state.csrf = ""; clearSecrets();
        $("account-content").hidden = true; $("account-login").hidden = false;
      }
      const known = Object.hasOwn(ERROR_MESSAGES, payload?.code) ? ERROR_MESSAGES[payload.code] : null;
      throw new Error(known || (response.status === 403 ? ERROR_MESSAGES.ADMIN_REQUIRED : "操作未获确认，请刷新列表后核对。"));
    }
    return payload;
  }

  function renderAccounts(rows) {
    const frag = doc.createDocumentFragment();
    for (const row of rows) {
      const tr = doc.createElement("tr");
      const cells = [
        row.account === "primary" ? "主账号" : "第二账号",
        row.alias,
        STATUS_TEXT[row.status] || row.status,
        row.lastSyncedAt === null ? "—" : new Date(row.lastSyncedAt).toLocaleString("zh-CN"),
        row.total === null ? "—" : String(row.total),
      ];
      for (const value of cells) { const td = doc.createElement("td"); td.textContent = value; tr.append(td); }
      const td = doc.createElement("td");
      const view = doc.createElement("button"); view.className = "btn"; view.type = "button";
      view.textContent = "查看清单"; view.addEventListener("click", () => selectAccount(row.account));
      const sync = doc.createElement("button"); sync.className = "btn"; sync.type = "button";
      sync.textContent = "同步"; sync.addEventListener("click", () => doSync(row.account));
      td.append(view, " ", sync);
      tr.append(td);
      frag.append(tr);
    }
    $("account-rows").replaceChildren(frag);
    $("accounts-message").hidden = true;
  }

  function renderLocks() {
    const page = state.page || 1;
    const totalPages = Math.max(1, Math.ceil(state.locks.length / PAGE_SIZE));
    const slice = state.locks.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    const dupes = new Set(state.duplicateLockIds || []);
    const frag = doc.createDocumentFragment();
    for (const row of slice) {
      const tr = doc.createElement("tr");
      const cells = [row.lockId, row.lockName, row.lockMac,
        row.electricQuantity === null ? "—" : `${row.electricQuantity}%`,
        row.hasGateway ? "有" : "无", row.groupId];
      for (const value of cells) { const td = doc.createElement("td"); td.textContent = value; tr.append(td); }
      const td = doc.createElement("td");
      td.textContent = dupes.has(row.lockId) ? "待核对（跨账号重复）" : "";
      tr.append(td);
      frag.append(tr);
    }
    $("lock-rows").replaceChildren(frag);
    $("lock-page-info").textContent = `第 ${page} / ${totalPages} 页，共 ${state.locks.length} 把`;
    $("lock-prev").disabled = page <= 1;
    $("lock-next").disabled = page >= totalPages;
  }

  function renderLockSummary(payload) {
    const dupNote = (payload.duplicateLockIds || []).length
      ? `，其中 ${payload.duplicateLockIds.length} 把与另一账号重复（待核对，未迁移）` : "";
    $("lock-summary").textContent =
      `状态：${STATUS_TEXT[payload.status] || payload.status} · 总数 ${payload.total} · 本次返回 ${payload.count}${dupNote}` +
      (payload.syncedAt ? ` · 同步时间 ${new Date(payload.syncedAt).toLocaleString("zh-CN")}` : "");
  }

  function selectAccount(account) {
    if (state.busy || !state.authorized) return;
    state.selectedAccount = account;
    state.seq += 1; // 丢弃旧账号的迟到响应
    state.locks = []; state.page = 1; state.duplicateLockIds = [];
    renderLocks();
    $("lock-summary").textContent = "正在加载…";
    loadLocks(account).catch((e) => { message(e.message); $("lock-summary").textContent = "加载失败"; });
  }

  async function loadLocks(account) {
    const mySeq = state.seq;
    $("lock-account-label").textContent = account === "primary" ? "主账号" : "第二账号";
    const payload = await request(`${BASE}/locks?account=${encodeURIComponent(account)}`);
    if (mySeq !== state.seq || state.selectedAccount !== account) return; // 迟到请求不得覆盖当前账号
    if (!Array.isArray(payload?.locks)) throw new Error("门锁清单格式无效，请联系管理员核对服务端版本。");
    const locks = payload.locks.map(ttlockLockView);
    const ids = new Set(locks.map((l) => l.lockId));
    if (ids.size !== locks.length) throw new Error("门锁清单存在重复记录，请联系管理员核对。");
    state.locks = locks;
    state.page = 1;
    state.duplicateLockIds = Array.isArray(payload.duplicateLockIds) ? payload.duplicateLockIds.map(String) : [];
    renderLocks();
    renderLockSummary(payload);
  }

  async function reload() {
    const payload = await request(`${BASE}/accounts`);
    if (!Array.isArray(payload?.accounts)) throw new Error("账号清单格式无效，请联系管理员核对服务端版本。");
    const rows = payload.accounts.map(ttlockAccountView);
    renderAccounts(rows);
    // 若当前账号已消失或状态变化，重新拉其清单。
    await loadLocks(state.selectedAccount);
  }

  async function doSync(account) {
    if (!state.authorized || state.busy) return;
    setBusy(true);
    try {
      const payload = await request(`${BASE}/sync`, { account });
      message(payload.code === 0 ? `${account === "primary" ? "主账号" : "第二账号"}已同步：共 ${payload.count} 把。` : `同步未成功：${ERROR_MESSAGES[payload.code] || payload.code}`);
      await reload();
    } catch (error) { message(error.message); }
    finally { setBusy(false); }
  }

  function toggleReuse() {
    const reuse = $("cred-reuse").checked;
    $("cred-client-id").disabled = reuse;
    $("cred-client-secret").disabled = reuse;
  }

  $("select-primary").addEventListener("click", () => selectAccount("primary"));
  $("select-secondary").addEventListener("click", () => selectAccount("secondary"));
  $("sync-locks").addEventListener("click", () => doSync(state.selectedAccount));
  $("reload-accounts").addEventListener("click", async () => {
    if (state.busy || !state.authorized) return;
    setBusy(true); try { await reload(); message("总览已更新。"); } catch (e) { message(e.message); } finally { setBusy(false); }
  });
  $("lock-prev").addEventListener("click", () => { state.page = Math.max(1, (state.page || 1) - 1); renderLocks(); });
  $("lock-next").addEventListener("click", () => { state.page = (state.page || 1) + 1; renderLocks(); });
  $("cred-reuse").addEventListener("change", toggleReuse);

  $("credentials-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const reuse = $("cred-reuse").checked;
    const data = { account: $("cred-account").value, username: $("cred-username").value,
      password: $("cred-password").value, reuseApp: reuse };
    if (!reuse) { data.clientId = $("cred-client-id").value; data.clientSecret = $("cred-client-secret").value; }
    clearSecrets();
    if (!data.username) { data.password = ""; message("请填写通通锁账号。"); return; }
    if (!data.password || data.password.length < 6) { data.password = ""; message("密码需为 6–128 个字符。"); return; }
    setBusy(true);
    try {
      await request(`${BASE}/credentials`, data);
      message("凭据已保存（服务端只存 MD5 摘要）；旧令牌已失效。");
      await reload();
    } catch (error) { message(error.message); }
    finally { data.password = ""; setBusy(false); }
  });

  $("alias-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = { account: $("alias-account").value, alias: $("alias-name").value.trim() };
    if (!data.alias) { message("请填写别名。"); return; }
    setBusy(true);
    try { await request(`${BASE}/alias`, data); message("别名已保存。"); await reload(); }
    catch (error) { message(error.message); }
    finally { setBusy(false); }
  });

  return {
    async start() {
      clearSecrets();
      toggleReuse();
      setBusy(true);
      try {
        const me = await request("/api/me");
        if (me?.account?.role !== "admin" || typeof me.csrf !== "string" || !me.csrf) throw new Error(ERROR_MESSAGES.ADMIN_REQUIRED);
        state.csrf = me.csrf;
        state.authorized = true;
        await reload();
        $("account-login").hidden = true;
        $("account-content").hidden = false;
      } catch (error) {
        state.authorized = false; state.csrf = "";
        $("login-message").textContent = error.message;
        $("account-login").hidden = false;
        $("account-content").hidden = true;
      } finally { setBusy(false); }
    },
  };
}
