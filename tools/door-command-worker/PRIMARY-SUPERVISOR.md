# 门禁命令 worker 的进程级监督器（primary-supervisor）

本文件说明 `primary-supervisor.mjs` 的运行机制、相对现有实现的差异、恢复与回退方案，以及生产运行前置条件。它是**纯合成离线**的防御性加固件，不启动、不常驻、不轮询、不连接真实设备或云端，也没有 CLI 入口。

## 1. 运行机制说明

`primary-supervisor.mjs` 导入无副作用（只加载 `node:fs`/`node:path`，只定义函数），所有文件系统、时钟与运行时依赖均注入；默认值只在调用方显式提供参数时使用。它不读取凭据、不初始化 SDK、不联网、不启动正式 worker。

它围绕 `door-command-worker` 既有「持久单发边界」（journal 的 `claim`/`complete`/`markReported` 与 `worker-runtime` 的 report-only 恢复）补齐四层防护：

1. **多实例保护（单例锁）** — `openSupervisorLock` 以 `O_EXCL` 原子独占创建锁文件，写入有界 JSON 并 fsync，再按 `dev/ino/nlink/size`（bigint）复核身份。第二个实例得到 `MULTI_INSTANCE_ACTIVE`（或注入 `pidAlive` 判定为 `MULTI_INSTANCE_STALE_LOCK`），但**绝不自动删除、修复或绕过锁**。`releaseSupervisorLock` 只解除本句柄精确创建的文件；路径被替换/改写则失败关闭 `SUPERVISOR_LOCK_CHANGED`。
2. **运行日志不可读的错误处理** — `assessRuntimeStatus` 把「journal.pending() 抛错 / 返回非数组」统一映射为独立码 `SUPERVISOR_JOURNAL_UNREADABLE`，把「入口结构非法」映射为 `SUPERVISOR_JOURNAL_INVALID`，从不猜测为成功或可重试。
3. **任务消费状态核对** — `reconcileConsumption` 对每条 pending 入口做只读审计：`consumed`（已持久 SEND_STARTED，永不重放）、`resultKnown`、`reported`，并校验「reported 必先 result」「pending 不得已 reported」「同一 commandId 不重复出现（重复 pending 即 journal-invalid）」等不变量。
4. **恢复期禁止重复开门与保守闭环判定** — `recoverRuntime` 先把 journal 的 `claim`、cloud 的 `claim/begin`、`providerFactory` 替换为计数后抛错的守卫代理，再委托既有 `runOnce` 恢复；任何 claim/begin/provider 构造都会抛 `SUPERVISOR_RECOVERY_*_FORBIDDEN` 并使结果 `SUPERVISOR_RECOVERY_DISPATCH_ATTEMPTED`。恢复只允许 `report`/`markReported`。**关键：`guardedCloud.report` 在转发到真实云端/本地 markReported 之前，先核对实际发送载荷与预检快照一致**（commandId/claimId/revision、outcome、三字段存在与取值、无额外字段，且 `COMMAND_ACCEPTED` 必须满足 `HTTP 2xx && deviceStatusCode===1 && subStatusCode==='ok'`）；不一致即抛 `SUPERVISOR_RECOVERY_REPORT_REJECTED` → 结果 `REPORT_REJECTED`，零实际 report、零 markReported、零派发、不声称受理，并阻断 pending 两读变化导致的 UNKNOWN 升级。闭环只认 worker 的 `code==='REPORTED' && reportStatus==='ACKNOWLEDGED' && journalStatus==='OK'` 且 `commandId` 与待恢复入口一致；`REPORT_MARK_UNCONFIRMED`（ACK 但本地 marker 落盘失败）/ `JOURNAL_RESULT_UNCONFIRMED` / `REPORT_UNCONFIRMED` 一律不算闭环。`REPORTED_ACCEPTED` 还要求存量回执满足三项契约；UNKNOWN 绝不升级为受理。

`runSupervisedRecoveryOnce` 是一次受监督恢复的组合：获取锁 → 无设备自检 → 需要时只读恢复 → 释放锁。

## 2. 现有实现差异

已存在、且本轮**未改动**的体系（`e955294` 起即存在，不得重复创建）：

| 体系 | 位置 | 职责 |
| --- | --- | --- |
| Gateway 受理解析 | `admin-web/lib/hikvision-gateway-open.mjs` | 强制 `HTTP 2xx && statusCode===1 && subStatusCode==='ok'` 三项同时成立才记受理；区分 HTTP 传输 / Gateway 受理 / 设备执行 / 现场锁释放 / 回锁 |
| 持久单发 journal | `tools/door-command-worker/journal.mjs` | `SEND_STARTED`/`RESULT`/`REPORTED` 独占落盘，旧文件不删、不过期重试、不自动修复 |
| worker 恢复 | `tools/door-command-worker/worker-runtime.mjs` | 重启先报存量 RESULT/UNKNOWN，绝不再次 claim/begin/provider |
| 只读预检 | `tools/door-readiness` | 无设备、无 SDK、无 CLI 的发布前只读核对 |
| 审计释放 | `tools/door-reconciliation` | 单事务精确释放历史 active marker |
| 云函数状态机 | `cloudfunctions/doorCommand` | request/claim/begin/report 事务状态机 |

**此前缺失、本轮补齐的**：进程级监督器 `primary-supervisor.mjs`。原 worker README 明确「不轮询、不 requeue、不自启动」，因此进程层面**没有**单例锁、无设备状态自检、以及「恢复期结构上禁止派发」的防御层；这三者即本文件的差异与新增内容。本轮不新增 CLI、不改变 worker/journal/gateway-open 的任何既有语义。

## 3. 修复代码与测试

新增文件（按文件显式提交）：

- `tools/door-command-worker/primary-supervisor.mjs` — 监督器模块。
- `tests/door-primary-supervisor.test.cjs` — 合成离线测试（对应调度记录中的 `primary-supervisor.test.mjs`；本仓根测试固定为 `tests/*.test.cjs` 且必须在网络守卫下运行）。

测试命令（Windows 下因 DSH 沙箱禁止 `child_process.spawn` 的管道 stdio，单文件需 `--test-isolation=none` 进程内运行）：

```
node --require ./tests/support/d-network-guard.cjs --test-isolation=none --test tests/door-primary-supervisor.test.cjs
```

## 4. 故障注入测试覆盖

31 个用例，全部合成身份 + 注入 fake，零真实设备/云端/子进程：

- 锁：独占获取+身份复核+释放；第二实例 `MULTI_INSTANCE_ACTIVE` 且不删锁；陈旧锁 `STALE` 仍失败关闭；替换锁 `LOCK_CHANGED` 拒绝 unlink；非法入参 `SUPERVISOR_CONFIGURATION`；符号链接锁路径拒绝。
- 自检：空 journal `IDLE`；RESULT+UNKNOWN `RECOVERY_NEEDED` 精确计数；journal 抛错/非数组 → `JOURNAL_UNREADABLE`；非法入口 → `JOURNAL_INVALID`；重复 pending → `JOURNAL_INVALID`。
- 核对：`reconcileConsumption` 的 consumed/replayable/resultKnown 与 `REPORTED_STILL_PENDING` 违规。
- 保守闭环：`REPORT_MARK_UNCONFIRMED`、`JOURNAL_RESULT_UNCONFIRMED` 均不算闭环；`COMMAND_ACCEPTED` 但缺 `2xx+1+ok`（含非 2xx、deviceStatus≠1、`riskPassword`、缺 subStatusCode）→ `REPORTED_RESULT_UNCONFIRMED`（分类兜底）；结果 commandId 与待恢复入口不符 → `SUPERVISOR_RECOVERY_COMMAND_MISMATCH`。
- 恢复：无锁 `LOCK_REQUIRED`；无 pending `IDLE` 不调用 worker；UNKNOWN 报 `UNKNOWN_NO_RETRY` 零派发；已受理结果只 `report` 不再发；报错 `REPORT_PENDING` 不标记已投递；有缺陷 worker 尝试 claim/begin → `SUPERVISOR_RECOVERY_DISPATCH_ATTEMPTED` 零真实调用；非恢复结果被阻断。
- 编排：`runSupervisedRecoveryOnce` 获取→恢复→释放锁；另一活实例下拒绝运行；锁释放失败显式 `lockReleaseStatus=FAILED`/`lockReleased=false`，不作为下轮可接管。
- 与真实 `runDoorWorkerOnce` 联测（仅内存假云/假 journal，禁设备与 CLI，不启动 worker）：已受理结果 `REPORTED_ACCEPTED`；UNKNOWN 落为 `UNKNOWN_NO_RETRY` 上报不升级；markReported 失败 → `REPORT_MARK_UNCONFIRMED`；结果 journal 失败 → `JOURNAL_RESULT_UNCONFIRMED`；**存量回执非 2xx → 在 report/markReported 前被守卫拒绝 `REPORT_REJECTED`，零实际 report、零 markReported、不声称受理；pending 两读变化（UNKNOWN→已受理）→ `REPORT_REJECTED` 阻断升级**。

## 5. 恢复及回退方案

**恢复语义（不变式）**：恢复只重放「存量结果/未知」的云端 `report` 与 `markReported`；`claim`/`begin`/`provider.execute` 在恢复期被结构禁止。report 失败（`REPORT_PENDING`）只是报告/证据问题，绝不构成另一次派发；设备执行永不重放。HTTP 传输结果、Gateway 受理、设备执行、现场锁释放、实际回锁始终是五项独立事实。锁释放失败（`lockReleaseStatus=FAILED`）会显式随结果返回，绝不被当作下轮可接管；锁文件仍保留，下轮 `openSupervisorLock` 会得到 `MULTI_INSTANCE_ACTIVE`（失败关闭）。

**回退**：`primary-supervisor.mjs` 是纯新增模块，不被既有 worker/bin 引用。回退即删除该模块与其测试（连同本次提交的 revert），worker/journal/gateway-open/云函数回到 `5795682` 基线行为，无数据迁移、无锁残留语义（锁文件由操作者手动清理，遵循「不绕过运行保护」）。

## 6. 生产运行前置清单

以下条件**全部满足**前，不得在真实环境使用本监督器或启动正式 worker：

- [ ] `door_command_config/main` 具备 `enabled`+`dispatchEnabled`+合法 `revision/ttlMs/claimTtlMs`，且 scope（primaryAccount/primaryPilot）配置合法；本模块不创建或启用该配置。
- [ ] relay 注册（`door_relays`）`enabled`+`tokenHash`+`credentialRevision`+`deviceIds` 正确；设备绑定（`devices`）`platform:hikvision/type:main/houseId:public` 唯一。
- [ ] worker 的 `journalDirectory` 为受信本机绝对路径、仅执行账号可写；锁文件路径独立、位于同一受信目录且不可被普通账号替换。
- [ ] 唯一索引（`devices.deviceId`、用户身份）已建；服务按单执行账号运行，锁文件与 journal 同属该账号。
- [ ] Linux ECS 目标已确认目录 fsync 可用；Windows 仅作受控离线验证，不构成原生崩溃持久性证明。
- [ ] 真实运行前，任何异常/未知历史占用已通过 `tools/door-reconciliation` 受控审计释放，且 `tools/door-readiness` 只读预检为 `READY`（仍 `dispatchAuthorized=false`）。
- [ ] 客户端请求、云端资格、relay 身份与 `doorCommand` 均已部署为同一修订；不使用任何真实凭据/证书/口令参与本模块的离线验证。
- [ ] 不自动重放历史任务、不重置消费记录、不删除防重放日志、不绕过运行保护、不自动重新执行未知开门操作；每次真实派发仍需独立的显式授权与现场确认。

通过本模块的合成测试**不**证明 Gateway 启动、设备注册、API 成功、物理锁释放或商用授权。
