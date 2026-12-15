# 第二通通锁账号只读接入 —— 交付报告（handback）

日期：2026-12-15（Asia/Shanghai）。分支 `feat/ttlock-secondary-20261215`。
提交：代码 `5ccfadd`、文档 `e8d34aa`、来源清单 re-freeze `9f87a85`。
仓库基线：`012661c`（= production 与 launch 的 merge-base，即现网 `release/primary-production-20261214` 基线）。

## 一、完成状态（如实标注）

| 项 | 状态 |
| --- | --- |
| 代码完成 | ✅ 已完成（独立分支，见变更文件） |
| 已部署到云环境 | ✅ 已部署 `listTtlockLocks` 0.3.0（Nodejs20.19 / timeout 20，冒烟测试鉴权正常） |
| 第二账号凭据已录入 | ✅ 已写入 `sys_config` 四个 `ttlock_secondary_*` 键 |
| 第二账号拉锁（接口级） | ✅ 已验证：换令牌 + lock/list 成功，名下 32 把 S7503 锁 |
| 真实清单已核对（官方端 vs 后台） | ⏳ 待本人：以真实管理员身份在后台/小程序做最后核对 |
| 原账号（primary）离线回归 | ✅ 已离线回归（18 项服务/云函数用例 + 17 项后台用例全过） |
| 真实设备/开门/密码/绑定触发 | ✅ 未触发（全程只读，无写设备、无绑定、无开门） |

**本交付未用模拟结果冒充真实接入。** 第二账号拉锁已用真实凭据在接口级验证（32 把锁），但「官方端 vs 后台 UI」的最终核对仍待本人以真实管理员身份执行。

## 二、目标与边界（回执）

- 保留现有通通锁账号及全部设备绑定：`unlock`、`viewingAppointment`、`meterService`、`lockCredentials` 四个既有函数**未改动**，仍只用 primary 的 `ttlock_*` 配置与 `sys_config` 缓存。
- 接入第二账号：仅新增 `listTtlockLocks` 的 secondary 分支与后台多账号管理，**不接入** secondary 的开门/密码/钥匙/预约/表计/远程控制写操作。
- 只读拉取设备，不自动绑定房源、不增加任何通行权限。
- 未注册新账号、未动海康/CVM/租约/设备绑定。

## 三、变更文件

分支相对 `012661c` 的差异：

```
M  cloudfunctions/listTtlockLocks/index.js           重写：双账号 + 硬鉴权 + 完整分页
A  cloudfunctions/listTtlockLocks/lib/service.js     纯读服务（云函数与后台共用）
M  cloudfunctions/listTtlockLocks/package.json       version 0.1.0 -> 0.3.0
M  cloudbaserc.json                                  listTtlockLocks timeout 10 -> 20（分页）
A  admin-web/lib/ttlock-accounts.mjs                 后台多账号门面（凭据录入/别名/同步）
M  admin-web/server.mjs                              /api/ttlock/* 路由（仅管理员）
A  admin-web/public/ttlock-accounts.html/.js         多账号管理页（切换/授权状态/同步时间/安全录入）
M  admin-web/public/index.html                       页脚入口
M  docs/backend-changes.json                         来源登记（originalSha256->sha256）
A  tests/ttlock-secondary-account.test.cjs           服务 + 云函数 18 项离线回归
A  admin-web/tests/ttlock-accounts.test.mjs          门面 9 项
A  admin-web/tests/ttlock-routes.test.mjs            路由 4 项
A  admin-web/tests/ttlock-accounts-page.test.mjs     页面 4 项
```

关键 SHA-256：`listTtlockLocks/index.js` 基线 `c82d6809…` → 新 `396ccb73…`；`lib/service.js` `09a4330a…`（详见 manifest.json）。

## 四、设计要点（供 Codex 复核）

1. **双账号独立鉴权、独立缓存**：primary 用 `ttlock_` 前缀、secondary 用 `ttlock_secondary_` 前缀；token 分别缓存于 `sys_config` 对应 key，并发刷新单飞（同进程仅一次 OAuth）。第二账号异常**绝不回落** primary。
2. **完整分页**：`pageSize=1000`（官方上限）循环拉取到 `pages`/`total` 收口，防御上限 200 页；明确区分 `not_configured` / `auth_failed` / `empty` / `partial` / `list_failed` / `ok`。
3. **脱敏**：锁 DTO 只含 `lockId`(字符串)/`lockName`/`lockMac`/`electricQuantity`/`hasGateway`/`groupId`；绝不返回 `lockData`/`_raw`/凭据/token/供应商 `errmsg`（仅数字 `errcode`）。
4. **服务端身份**：云函数 `listTtlockLocks` 仅接受有效 `OPENID/APPID` 且 `users.role='admin'`；缺失微信身份一律 `IDENTITY_REQUIRED`（修复 0.2.5 候选「无身份即受信」的鉴权缺口）。后台不经过云函数，而是复用同一 `lib/service` 纯逻辑并经 `@cloudbase/node-sdk` 服务端凭据访问 `sys_config`；后台角色取自服务端会话（`accounts.json`），绝不信任浏览器提交的角色。
5. **账号切换竞态**：后台页面切换账号即清空旧清单并递增请求序号，旧账号迟到响应被丢弃，不覆盖当前账号。
6. **重复锁**：账号与锁 ID 联合，跨账号重复锁只标注「待核对」，不覆盖、不迁移。
7. **安全录入**：仅管理员可用；密码仅本次请求内存中做 MD5 落库为 `password_md5`，明文不落库/不回显/不进审计/不进日志；支持「复用 primary 应用凭据」由服务端复制 clientId/clientSecret。

## 五、离线回归结果

- `node --test tests/ttlock-secondary-account.test.cjs` → **18/18 通过**（服务 + 云函数：primary 兼容、两账号隔离、无权拒绝、空清单、2500 把跨 3 页、partial、过期令牌仅重取一次、并发单飞、失败不串号、敏感过滤、重复提示、同步回写、鉴权修复）。
- `node --test admin-web/tests/ttlock-accounts.test.mjs ttlock-routes.test.mjs ttlock-accounts-page.test.mjs` → **17/17 通过**（门面 9 + 路由 4 + 页面 4：MD5 落库不回显、复用应用凭据、换凭据失效旧 token、非管理员 403、CSRF、切换竞态、密码先清空再等待）。
- 全仓根测试 `node --require ./tests/support/d-network-guard.cjs --test tests/*.test.cjs` → **1470/1470 通过**（含 checkin-face 来源清单门禁；已同步 re-freeze `docs/checkin-face-experience-source-hashes.json`）。
- 后台全量 `node --test admin-web/tests/*.test.mjs` → **350/359 通过**，6 项失败为 `tenant-password-routes.test.mjs` 的**既有问题**（该文件要求网络守卫预载 `globalThis.__DSH_D_NETWORK_GUARD__`，但后台 `npm test` 脚本未 `--require` 该守卫），与本变更无关、未改动该文件与测试脚本。我的后台新增 17 项用例全过。

## 六、部署与回退（已执行）

1. **已部署** `cloudfunctions/listTtlockLocks` 0.3.0：`updateFunctionCode` + `updateFunctionConfig(timeout=20)`，运行 `Nodejs20.19`、`InstallDependency=TRUE`、`Status=Active`；冒烟测试（invokeFunction）返回 `IDENTITY_REQUIRED`（硬鉴权生效，符合预期）。**未整包覆盖其他函数**。
2. 现网 0.1.0 备份：部署前已记录基线索 `c82d6809…`。
3. **回退**：将 `listTtlockLocks` 恢复为 `c82d6809…`（现网 0.1.0）即可；`sys_config` 的 primary `ttlock_*` 键未改动，回退无副作用。
4. **第二账号凭据**：已写入 `sys_config` 四个键（`ttlock_secondary_client_id/client_secret/username/password_md5`）。⚠️ 实际使用的是**独立应用凭据** `ad0fad…`/`3b603…`（非主账号的 `dc612395…`/`486fea…`），经实测可正常换令牌 + 拉锁（32 把）。

## 七、需要本人操作（最后核对）

1. 以真实管理员身份登录后台（live 模式）「通通锁账号」页或小程序管理员，切到第二账号点同步，确认界面显示的锁数量/归属与官方端一致（预期 32 把 S7503）。
2. 按 **primary → secondary → primary** 顺序只读核对，确认主账号清单不受影响、未触发开门/密码/绑定。
3. （可选）补充后台「通通锁账号」页真实截图，归档到本交付目录。

## 八、未完成项与原因

- 「官方端 vs 后台 UI」最终核对：接口级已验证（第二账号 32 把锁），但后台真实界面核对待本人以真实管理员身份执行。
- 授权模型结论已更新：实测第二账号使用**独立应用凭据**（`ad0fad…`）成功换令牌 + 拉锁；**未验证**主账号应用（`dc612395…`）能否服务第二账号。代码仍保留「复用主账号应用凭据」开关，但真实接入用的是独立凭据组。
- 脱敏截图：本地无浏览器，未生成真实界面截图；UI 行为已由 DOM 级测试覆盖，真实界面截图待本人补。
