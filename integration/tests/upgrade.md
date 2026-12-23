# lockCredentials 0.2.17 最小增量部署与核实清单

本包是 `integration/live/` 的线上源码副本，只改 `index.js`、`lib/service.js`、`lib/providers.js`、`lib/store.js`；`lib/ttlock-session.js`、`lib/access-policy.js`、`lib/secret.js` 与 `package.json` 保持线上原样。所有配置均默认关闭，未配置时旧 `add/change/delete/list/getStatus/revokeCredential` 业务不变。

## 最小配置

在现有 `resident_access_config/main` 上按需增加以下字段（`<...>` 为占位符，禁止写入真实门号到代码或提交）：

```json
{
  "enabled": true,
  "passwordDispatchEnabled": true,
  "revision": 2,
  "passwordContracts": {
    "ttlock": "ttlock-keyboardpwd-v3-gateway-v1",
    "ttlockTimed": "ttlock-keyboardpwd-add-timed-v3"
  },

  "passwordGenerateDispatchEnabled": true,
  "passwordGenerateDeviceIds": ["<目标门 deviceId>"],
  "passwordCleanupDispatchEnabled": true,
  "passwordCleanupDeviceIds": ["<目标门 deviceId>"]
}
```

- `passwordGenerateDispatchEnabled` 是独立开关；缺少或不为 `true` 时 `generate` 返回 `PASSWORD_GENERATION_DISABLED`。
- `passwordGenerateDeviceIds`、`passwordCleanupDeviceIds` 都是**精确的 deviceId 白名单数组**，不是 `_id`、`lockId`、房间号或通配符。`generate` 要求目标门同时命中两个名单；`passwordCleanupDeviceIds` 不命中时服务端不会自动清理该门。
- 只有同时满足：基础派发开关、`passwordDispatchEnabled`、限期合约、`ttlock` 写 provider、`timedKeyboardPwd.keyboardPwdType === "3"`、`passwordCleanupDispatchEnabled`、两个名单都包含目标门，`list` 才返回 `residentGenerateReady: true`。任一缺失均为 `false`，`generate` 不写库、不调用供应商。
- 生成目标还必须显式带 `device.ttlockAccount === "secondary"`；缺失或为其他账号时 `residentGenerateReady: false`，`generate` 返回 `DEVICE_BINDING_INVALID` 且零发送（可选字段只对旧版 `add/change` 保持原兼容规则）。发送前会重新读取设备和账号标记。
- 现有默认 provider 会检查 `sys_config` 的四个 `ttlock_secondary_client_id/client_secret/username/password_md5` 行是否齐全有效；缺失/不完整时生成能力关闭，`generate` 返回 `PROVIDER_CONFIGURATION_REQUIRED` 且不会发起供应商请求（真实账号权限仍需运维核实）。
- 名单中的门锁开启生成能力后，租户侧裸 `add`/`delete` 返回 `PASSWORD_OPERATION_NOT_ALLOWED`，只能走 `generate` 生成限期密码；非名单门保持原有 `add/change` 行为。人工 `revokeCredential` 仍只允许管理员。
- 带 `generatedBy: "resident-generate-v1"` 的凭据在 `change` 时严格复用原生成有效期的分钟向内取整边界，不延长原有效期；普通历史 `add` 凭据不带该标记，仍按原线上非限时窗口修改，不会被当成本功能生成。
- 修改配置必须递增 `revision`；不要在一个请求中只改一半后把生成打开。先完成清理清单与限期合约配置，再把目标门加入生成名单。回滚或撤销时先关闭 `passwordGenerateDispatchEnabled`，再按需处理名单。

## 信任入口

自动消费退租/解绑 outbox 只有两条受信路径，普通客户端携带 `OPENID` 一律拒绝（`MAINTENANCE_UNAUTHORIZED`）：

1. **微信可信定时器**：部署环境显式配置 `LOCK_CREDENTIALS_OUTBOX_TRIGGER_ALLOW_TIMER=true`，且 `sdk.getWXContext()` 返回的**可信上下文**必须满足 `SOURCE` 严格等于 `wx_trigger`（区分大小写；不接受 `timer`、`TriggerSource` 等别名，也不接受 `wx_client,wx_trigger` 等混合来源或数组），同时不能携带非空 `OPENID`。事件必须是标准 Timer envelope：`Type` 为 `Timer`、非空字符串 `TriggerName` 与 `Time`、字符串 `Message`；同事件可附带 `limit`/`outboxId` 等维护字段，但不能只带 `action: "consumeCleanupOutbox"`，也不能靠 event 自报 `Type`/`SOURCE` 授权。四条同时满足才会进入原 `consumeCleanupOutbox` consumer。
2. **独立受信维护入口**：部署环境配置 `LOCK_CREDENTIALS_OUTBOX_TRIGGER_TOKEN`（至少 24 字符的随机服务端密钥，不入库、不提交），由受信服务端调用 `{ "action": "consumeCleanupOutbox", "token": "<该密钥>", "limit": 1..50, "outboxId": "<可选>" }`。比较使用摘要后的常量时间比较。无 `OPENID` 的普通直调没有该 token 同样拒绝。

定时器/维护入口只扫描仍是 `PENDING_EXTERNAL` 且 `actions` 包含 `lock-password-revoke` 的 outbox；只清理同时满足：凭据带本功能 `generatedBy: "resident-generate-v1"` 标记、`deviceId` 命中 `passwordCleanupDeviceIds`、outbox 的旧租约/旧绑定代次与凭据不可变 grant 完全匹配、`ttlockAccount === "secondary"`、供应商为 `ttlock` 的凭据。旧版 `add` 产生的密码、其他住户、其他代次以及未列入清理名单的门都不动。清理不会关闭整个 outbox（一条密码回执不代表其他 effect 已清理）。

## 仍需运维核实（本包不声称已验证）

- **平台定时上下文真实取值**：本实现只按微信 `getWXContext().SOURCE === "wx_trigger"` 且无 `OPENID` 接受可信定时调度；部署前仍须在目标云环境实测该字段与标准 Timer envelope 的 `Type`/`TriggerName`/`Time`/`Message` 形状一致后再设置 `ALLOW_TIMER`。若平台不提供该可信字段，改用独立 token 维护入口，不要相信 event 自称 `Timer`，也不要扩展到未经核实的来源别名。
- 定时器触发配置、执行超时、并发重叠、日志留存与访问控制；`limit` 单次 20–50 条扫描是否足够、失败重试策略是否由受信调度掌握（服务不会对 `UNKNOWN_NO_RETRY` 自动重发）。
- `LOCK_CREDENTIALS_OUTBOX_TRIGGER_TOKEN`、现有 `LOCK_CREDENTIALS_AEAD_KEY_BASE64` 的部署注入、轮换与权限；不要把 token/密钥放进小程序、配置仓库、日志或响应。密钥遗失时旧加密命令不可恢复，属于既定失败关闭。
- 现有 `sys_config` 第二账号 `ttlock_secondary_client_id/client_secret/username/password_md5` 是否有效；该账号是否能在 TTLock 账号下列出目标 `lockId`（`ttlock-session` 同账号 membership 核验）且实际拥有网关 `keyboardPwd add/change/delete` 权限、token 有效期/刷新策略、国内 `cnapi.ttlock.com` 可达。不要改用第一账号或只读环境凭据代替第二账号写能力。
- 目标门锁型号/固件是否真支持 keyboardPwd type=3 定期密码、网关添加（`addType=2`）、分钟精度有效期、修改/删除；本包只按对齐的合约串启用，未做真机验证。请先用合成/测试门与极短窗口验收，再扩大名单；本包不会自动创建真实门锁或开启开关。
- 实际配置中的 deviceId 是否精确、目标租约/绑定/合同/room 数据可授权；新增集合 `lock_credential_generation_slots`、`lock_credential_cleanup_jobs` 是否已创建；outbox 扫描按 `kind + status + createdAt` 查询，需核实云数据库复合索引与权限。既有集合（命令、凭据、审计、outbox、回执）沿用。
- 频控/命令 TTL 等既有配置继续生效；观察 `lock_credential_cleanup_jobs`（含 `state`、`errorCode`、`physicalStateVerified:false`）、`PENDING_EXTERNAL` outbox 与 `UNKNOWN_NO_RETRY` 人工核对流程。回滚到旧函数前需确认已生成的限期密码仍有人工清理路径。
- 所有真实设备生效/删除、网络失败、越权与并发行为仍按线上验收另行核实；本仓库只运行内存数据与注入供应商传输的离线测试。
