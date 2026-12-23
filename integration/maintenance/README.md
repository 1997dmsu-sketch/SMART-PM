# 807 租期密码受信撤销：单次维护调用端

本目录是**仅受信服务器**使用的隔离调用端，不含 HTTP/小程序入口、定时器、部署脚本、
生产配置或真实密钥。本次对 `integration/lockCredentials/index.js` 只收紧维护鉴权，
未改 `lib/service.js`、`lib/secret.js` 或服务契约；仍经现有 `createMain` 的独立 token
维护入口 `consumeCleanupOutbox` 工作。默认禁用，一次运行只做一次云函数调用，不循环、
不自动重试。

## 运行入口与调用链

- CLI（无参数；任何参数均拒绝，防止密钥进入 argv）：`node integration/maintenance/cleanup-outbox-once.cjs`
- 受信服务器代码：

```js
const { runOnce, createCloudInvoker } = require('./integration/maintenance/cleanup-outbox-once.cjs');
const report = await runOnce({ env: process.env, invoke: createCloudInvoker({ env: process.env }) });
```

- 调用链：

```text
runOnce（显式开关 + worker 进程 env 中的服务端 token）
  -> invoke(固定 payload: { action: 'consumeCleanupOutbox', token, limit: 1 })
     runOnce（含注入路径）/ createCloudInvoker / CLI 都只接受 limit=1；
     显式传 2、0、51 等在加载 SDK 或调用前拒绝
  -> 生产适配器 createCloudInvoker：延迟 require('@cloudbase/node-sdk')
       sdk.init({ env: LOCK_CREDENTIALS_OUTBOX_MAINTENANCE_CLOUD_ENV, retries: 0 })
       app.callFunction({ name: 'lockCredentials', data: payload })，只调用一次、不重试
  -> 云函数 lockCredentials.main = createMain
  -> 现有 token 维护分支（摘要后常量时间比较；无用户身份、SOURCE 为空/缺省才可走该分支）
  -> service.consumeCleanupOutbox -> cleanupTarget 旧代次证明 -> provider delete
```

两种维护凭证形状严格隔离：平台 Timer envelope（不含 `action`/`token`/`limit`/`outboxId`）
只能在 `SOURCE === 'wx_trigger'` 且显式 `...ALLOW_TIMER=true` 时使用；显式维护 action
必须不含任何 Timer 字段，且上下文无 `OPENID`/`UNIONID`/用户信息、无 `SOURCE` 或其它来源声明
（`SOURCE` 为空或缺省才等于独立服务调用）。Timer 混入维护 token/动作、用户来源、混合来源
（如 `wx_client,wx_trigger`）、`SOURCE` 为空的原生 Timer 均拒绝。合法纯 `wx_trigger` Timer
校验保持原样。

生产适配器只在真正调用时加载 SDK；`createCloudInvoker` 的 `sdkLoader` 仅用于离线注入合成
SDK/传输。测试中注入的 `invoke` 直接把 payload 交给真实的 `createMain`，共享内存 store
和模拟 TTLock adapter。worker 不读取数据库、不修改租约/权限。

## 环境注入（仅服务器进程）

| 变量 | 进程 | 要求 |
| --- | --- | --- |
| `LOCK_CREDENTIALS_OUTBOX_MAINTENANCE_ENABLED` | worker | 必须严格为字符串 `true`，否则 `DISABLED`、不加载 SDK、不调用 |
| `LOCK_CREDENTIALS_OUTBOX_TRIGGER_TOKEN` | worker 和 lockCredentials | 同一个至少 24 字符的随机服务端密钥；只由部署环境的密钥注入提供，不入库、不进事件、不进命令行、不打印 |
| `LOCK_CREDENTIALS_OUTBOX_MAINTENANCE_CLOUD_ENV` | worker | 受信云 SDK 的 CloudBase 环境 ID（1..128 个 `[A-Za-z0-9_-]`） |

`wx-server-sdk` 不用于本调用端；生产宿主需已有 `@cloudbase/node-sdk`（本任务不安装依赖）。
SDK 自身的服务端凭据由运行环境/实例角色注入，worker 不读取、不打印。目标
`lockCredentials` 仍需 deployment 环境中的 `LOCK_CREDENTIALS_OUTBOX_TRIGGER_TOKEN`（见
`integration/tests/upgrade.md`）以及已批准的 `passwordCleanupDispatchEnabled`、精确
`passwordCleanupDeviceIds`、`passwordContracts.ttlock` 等清理配置；本任务不改这些配置。

## 脱敏结果

成功时 CLI 只输出一行 JSON（同样内容交给可选的 `logger`）：

```json
{"status":"ACCEPTED","errorCode":null,"counts":{"scanned":1,"attempted":1,"notAttempted":0,"accepted":1,"failed":0,"unknown":0,"deferred":0},"states":{"COMMAND_ACCEPTED":1},"physicalStateVerified":false,"verificationRequired":true,"retryAllowed":false}
```

响应/日志不含 outbox/凭据/命令 ID、token、请求参数、供应商响应、异常文本或原始异常。
每次 `invoke` 有硬超时（`runOnce` 默认 60s；受信服务器代码可用 `timeoutMs` 调整，CLI 无参数），
超时归为 `UNKNOWN`。`counts` 为计数，`states` 为通过白名单校验的业务状态直方图。
`result.errorCode` 只保留封闭安全码（服务 SAFE_CODES、清理状态码如 `UNKNOWN_NO_RETRY`/
`DEVICE_REJECTED` 等、`CLEANUP_FAILED`）；任何其它字符串（即使全大写）在报告/日志中固定
替换为 `CLEANUP_FAILED`。`COMMAND_ACCEPTED` 必须带合法 `commandId` 且 `errorCode=null`；
除 `DEFERRED` 外其它结果也必须带 `commandId`。缺少必需 ID、`attempted > 1`、
`results.length !== attempted` 等均为 `ERROR`（绝不当作成功）。固定 `limit=1` 下，任何
`attempted > 1` 的回包（无论全 `COMMAND_ACCEPTED` 还是混合结果）都不符合请求，必须拒绝；
运行入口不支持扩批。`classifyCleanupResults` 纯分类函数仅为单元测试保留 `PARTIAL_FAILURE`
语义（对合成混合结果做分类），不会放开任何运行入口。SDK `init` 显式配置 `retries: 0`，
适配器只调用一次 `callFunction`，失败直接归为 `UNKNOWN`，不自动重试。

| status | 含义 |
| --- | --- |
| `DISABLED` | worker 开关未严格为 `true`；无调用 |
| `NO_WORK` | 合法响应且 `attempted=0`：没有本轮可处理的凭据（`scanned=0` 或没有匹配目标） |
| `ACCEPTED` | 所有已尝试结果均为 `COMMAND_ACCEPTED`，只是供应商删密回执，**不是实锁失效证明** |
| `PARTIAL_FAILURE` | 既有已受理又有已知非受理结果（按状态计数） |
| `FAILED` | 全部为已知非受理：`DEVICE_REJECTED`/`INVALIDATED`/`EXPIRED`/`DEFERRED` |
| `UNKNOWN` | 结果含 `UNKNOWN_NO_RETRY`/`EXECUTING`，或调用超时/异常（可能已发送）；不自动重试，须人工核对 |
| `ERROR` | 执行前置错误、业务 `code!==0`、畸形响应等；没有有效业务结果 |

`counts.unknown` 合并 `UNKNOWN_NO_RETRY` 与 `EXECUTING`；`retryAllowed` 恒为 `false`；
`physicalStateVerified` 恒为 `false`（供应商回执不等于实锁已失效）；`verificationRequired`
恒为 `true`。CLI 退出码：`0` = `DISABLED`/`NO_WORK`/`ACCEPTED`，`1` = `ERROR`/`FAILED`/
`PARTIAL_FAILURE`，`3` = `UNKNOWN`。**`NO_WORK`（尤其 `scanned=0`）不等于没有遗留密码或没有
上游信号**：必须核对下面的 outbox 前置条件，缺信号按“待核”，禁止手工无依据清扫。

## 到期 / 提前退租的 outbox 前置条件

worker 不信 `validTo`、租约状态或事件自证，只消费上游已经落库、由 `cleanupTarget` 逐项复核
的 outbox。到期（如 `status=expired`、`reason=lease-expired`）和提前退租/解除（如
`status=revoked|ended`、上游自己的 reason）都必须先由上游写出 `resident-access-revocation`：

- `schemaVersion===1`、`status==='PENDING_EXTERNAL'`，`actions` 包含 `lock-password-revoke`（只有 `face-revoke` 不算）；
- `leaseId`、`userId`、`roomId`、`houseId`、`communityId` 与凭据不可变 grant 精确一致；
- `revokedGrantRevision===credential.leaseRevision`（旧代次），租约文档存在且 `lease.revision` 已被上游推进；
- 凭据必须带 `generatedBy:'resident-generate-v1'`、`ttlockAccount:'secondary'`、`provider:'ttlock'`，
  `deviceId` 命中精确的 `passwordCleanupDeviceIds`，状态为 `ACTIVE`/`REVOCATION_PENDING`；
- 换绑走 `resident-device-revocation`：`deviceDocId` 与 `revokedBindingRevision` 对应旧绑定，
  新绑定代次不得被旧 outbox 选中；删除使用凭据保存的旧 target/lockId，不使用当前设备值。

只是 `validTo` 已过、或租约被改成 `expired`/`revoked` 而没有上述 outbox/action/代次证明时，
服务不会推断，worker 返回 `NO_WORK` 且不会触碰凭据。这时应核对上游到期/退租任务是否
已写 outbox 并保留为**待核**，不得据此声称密码已失效。

## 离线验证

```text
node --require ./tests/support/d-network-guard.cjs --test integration/tests/lock-credentials.test.cjs integration/tests/upgrade.test.cjs integration/tests/maintenance.test.cjs
git diff --check
```

本次离线结果：**57 既有 + 17 新增 = 74 pass，0 fail，0 skip**；`git diff --check` 通过。

`maintenance.test.cjs` 覆盖：真实 worker → 合成传输 → `createMain` + 内存 store + 模拟设备；
正确 token 成功回执；空 SOURCE Timer、Timer/维护动作混用、混合来源/用户身份、伪造 Timer、
错误/缺失 token 零写；仅空来源 + 明确 action + 专用 token 的独立服务调用成功；开关关闭；
到期与提前退租；新租户/换绑/跨锁隔离；重复与并发；超时/未知不重发；畸形回包；缺少
commandId / 固定 limit=1 下多条全成功及混合越界回包被拒绝；纯分类函数保留 PARTIAL_FAILURE
单测；未知 errorCode 固定脱敏；SDK init 配置 retries:0 且只调用一次 callFunction。
网络守卫会阻断真实网络；测试不使用真实密钥、设备或密码。以上是定向离线验证，不是全量回归。

## 发布前仍需独立授权/核实（本任务未执行）

- **授权与部署**：谁可以部署这个宿主进程、是否安装/允许 `@cloudbase/node-sdk`、worker 的
  运行身份/最小权限/出网范围；本任务没有部署、没有生产配置、没有定时器。
- **密钥**：独立生成并分别注入 worker 与 lockCredentials 的 `LOCK_CREDENTIALS_OUTBOX_TRIGGER_TOKEN`，
  轮换/吊销、日志与告警脱敏、确认不会进入 argv/事件；环境值必须是随机值而非示例文本。
- **目标环境**：`LOCK_CREDENTIALS_OUTBOX_MAINTENANCE_CLOUD_ENV`、服务端 SDK 凭据、目标函数
  `lockCredentials` 已部署与 `integration/lockCredentials` 一致；staging 内确认服务端调用
  的来源为空或缺省且无用户身份（`OPENID`/`UNIONID`），token 分支可达；纯 Timer 仍需严格的
  `SOURCE === 'wx_trigger'` 和白名单 Timer envelope，两种形状不得混用。
- **上游信号**：在生产核实到期/提前退租任务确实写入上述 outbox/action/旧代次；没有信号时
  按待核处理，不得开启无依据清扫或定时推断。
- **开关与影响面**：`passwordCleanupDispatchEnabled`、`passwordCleanupDeviceIds`、清理合约、
  `ttlockAccount` 标记的已批准值；用小范围/经授权的窗口先验证，再扩大名单。
- **真实设备**：TTLock 网关 delete 的账号权限、锁型号/固件与回执语义，以及真机是否实际失效
  仍需另行核实；本包只做离线模拟，`physicalStateVerified` 永远为 false。
- **未知与回滚**：`UNKNOWN_NO_RETRY` 的人工对账/联系流程；`DEFERRED` 的重新触发策略；
  outbox 会保持 `PENDING_EXTERNAL`（还有其它 effect），重复 `NO_WORK` 属正常现象；回滚时
  确认已生成密码仍有人工清理路径。
