# 第二通通锁账号只读接入（2026-12-15）

后台新增「通通锁账号」页（`admin-web/public/ttlock-accounts.html`，仅管理员），只读查看两个通通锁账号的真实门锁清单。云函数 `listTtlockLocks` 升级为 0.3.0，支持 primary/secondary 双账号。

## 数据与凭据

- primary：`sys_config` 的 `ttlock_client_id/client_secret/username/password_md5/token`（既有，未改）。
- secondary：`ttlock_secondary_client_id/client_secret/username/password_md5/token`（新增）。
- 同步元数据：`ttlock_sync` / `ttlock_secondary_sync`（新增，记录 `syncedAt/total/count/status/lockIds`）。
- 别名：`ttlock_alias` / `ttlock_secondary_alias`（新增，展示用）。
- 密码只以 MD5 摘要落库（与既有 `password_md5` 约定一致）；clientSecret/明文密码/token 一律服务端保存，不回显、不进日志/审计/聊天/交付包。

## 鉴权

- 云函数：仅有效 `OPENID/APPID` 且 `users.role='admin'`；缺失微信身份一律拒绝（不再把无身份当受信操作者）。
- 后台：角色来自服务端会话（`accounts.json`），与 `@cloudbase/node-sdk` 的服务端凭据访问 `sys_config`；后台复用云函数同源 `lib/service` 纯逻辑，不经过云函数，也不信任浏览器提交的角色。

## 分页与状态

- `POST api.sciener.com/v3/lock/list`，`pageNo` 从 1 起、`pageSize=1000`（官方上限），按 `pages`/`total` 收口，防御上限 200 页。
- 返回状态：`not_configured` / `auth_failed` / `empty` / `partial` / `list_failed` / `ok`；供应商只回传数字 `errcode`，不回 `errmsg`。

## 部署

1. 保留现网 `listTtlockLocks` 0.1.0 备份；仅对 `listTtlockLocks`「上传并部署：云端安装依赖」（`cloudbaserc.json` timeout 已提至 20s）。
2. 部署后由本人以管理员登录后台「通通锁账号」页录入第二账号凭据（支持勾选「复用主账号应用凭据」只填 username/password）。
3. 回退：将 `listTtlockLocks` 恢复 0.1.0（SHA `c82d6809…`）即可；新增 `ttlock_secondary_*` / `ttlock_sync` / `ttlock_alias` 为附加只读键，不影响 primary。

## 边界

不接入 secondary 的开门/密码/钥匙/预约/表计/远程控制；`unlock`/`viewingAppointment`/`meterService`/`lockCredentials` 未改动，仍只使用 primary。全程只读，不绑定房源、不增加通行权限。
