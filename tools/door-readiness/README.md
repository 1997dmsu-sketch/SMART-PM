# 远程开门只读预检

`readiness.mjs` 导入时只加载 Node 内置模块与无副作用的审计释放纯校验模块。由调用方显式提供五个只读 reader，可另提供成对的审计 reader；模块本身没有 SDK、凭据加载、联网 CLI 或 worker 接入。

`target` 使用本轮已核实的 `deviceId`、`relayKey`、`doorNo`、`expectedModel`、`bindingRevision`、`devIndex`。可额外提供已确认的 `registrationId`，缺省时输出 `registrationIdCheck=NOT_CHECKED`，该项不冒充已验证。真实值由后续受控调用方提供。

reader 接口返回已归一化数组。空数组与读取失败需要明确区分。

| Reader | 入参 | 返回内容 |
| --- | --- | --- |
| `readBindings` | `{deviceId}` | 目标设备绑定全部匹配项，必须唯一，至少保留五个业务绑定字段及 `devIndex`；识别审计释放时还须保留实际设备文档 `_id` |
| `readGatewayDevices` | `{devIndex, registrationId?}` | 当前版本原始 `SearchResult` 响应，保留 `totalMatches/numOfMatches/MatchList[].Device`。完整页总数与实际条数必须一致且最多 20 条，目标 `devIndex` 唯一，`devMode` 与期望型号一致，`protocolType=ehomeV5`，`devStatus=online` 且 `activeStatus===true`。指定注册 ID 时还须与 `EhomeParams.EhomeID` 唯一对应 |
| `readActiveMarkers` | `{deviceId, markerId}` | 设备 active 标记全部匹配项，保留实际 `_id/kind/deviceId/commandId` |
| `readCommands` | `{deviceId, markerCommandId, unresolvedStatuses}` | 引用的旧命令与该设备所有未决命令的去重并集，保留 `kind/commandId/status/revision` 及业务绑定字段。即使标记缺失，也须查询该设备未决命令。审计释放的 UNKNOWN 仍须返回，另保留完整安全投影 `action/deviceDocId/createdAt/executionRevision/receipt`，回执字段缺省状态及 `subStatusCode` 均不得省略或补填 |
| `readJournalPending` | `{relayKey}` | 该 worker 日志的完整 pending 列表。其他设备的旧 pending 也会阻塞同一 worker，因此不能只筛目标门 |
| `readReconciliations`（可选，须与下一项同时提供） | `{deviceId}` | 既有受保护 `door_commands` 中 `kind=door-command-reconciliation` 的完整审计记录，保留全部字段及确定性 `_id` |
| `readReleases`（可选，须与上一项同时提供） | `{deviceId}` | 同一物理集合中 `kind=door-command-active-release` 的完整释放记录，保留全部字段及确定性 `_id` |

`assessDoorReadiness` 可直接核对同结构合成快照 `{target, bindings, gatewaySearch, activeMarkers, commands, journalPending, reconciliations?, releases?}`。返回 `READY` 仅表示这些快照的只读检查清晰，同时固定返回 `dispatchAuthorized=false`、`physicalStateVerified=false`、`retryAllowed=false`。这是瞬时观察，实际新请求仍需正常云端资格和占用事务校验。

这五项读取不核对 Cloud 配置、relay 身份认证或住户资格。`READY` 不能当作完整上线就绪或开门授权。当前 worker 对缺少 `activeStatus` 的响应存在兼容逻辑，本模块的预检采用更严格的显式 `true`，字段缺失也会阻塞。模块仍保持独立，尚未接入生产 worker 或发布流程。

Gateway 输入是 reader 已解析的对象。reader 必须在原始 JSON 解析阶段拒绝重复字段，避免重复键在转为对象时丢失冲突信息。本模块不接收原始 JSON。对根对象、`SearchResult` 和每条 `Device` 均核对可选业务字段的一致性。出现失败或未知的状态码、子码、状态文字、响应状态或进度即阻塞。本接口没有 `errorCode` 成功值依据，`errorCode` 或其他错误字段只要出现便阻塞，包含值为 `0` 的情况。

QUEUED、CLAIMED、EXECUTING 均阻塞。UNKNOWN_NO_RETRY 缺省仍阻塞；只有可信来源取得的唯一独立审计对通过 `../door-reconciliation/reconciliation.mjs` 的 `validateAuditedRelease`，并且当前 active 标记为空时，才能从未决阻塞中排除这一条已审计释放的旧 UNKNOWN。共享校验严格核对 commandId、revision、executionRevision、完整原回执（含 subStatusCode 的存在与取值）、原设备文档及绑定、授权和证据摘要、两份确定性审计记录，以及固定 `physicalStateVerified=false` 等边界。此特例仅适用于该共享模块明确限定的本次历史事件，不把历史 UNKNOWN 改为成功、失败或允许重试。

不提供审计 reader 时维持原逻辑，不能仅凭空 marker 或空 journal 放行 UNKNOWN；只提供一个审计 reader、读取异常、记录缺失、额外或重复记录、投影不符、标记仍在均阻塞。审计记录不能掩盖另一条 QUEUED、CLAIMED、EXECUTING 或未经审计的 UNKNOWN。reader 是可信来源边界，不能从客户端提交的布尔值或自行拼造记录替代独立数据库取件；本模块不验证操作者身份或签名。悬空标记、重复记录、目标或状态不符、读取失败及 journal pending 也阻塞。已明确终态的旧命令仍保留原 active 标记，不在此工具中清理。工具不写历史核查结论、不释放标记、不重排也不授权新请求。

离线回归使用 `node --require ./tests/support/d-network-guard.cjs --test tests/door-readiness.test.cjs`。测试使用合成内存 reader，并以抛错哨兵验证没有写入和设备调用。

本轮原生 CloudBase adapter 的两个审计逻辑 namespace 固定落在既有受保护的 `door_commands`，以独立确定性 ID 及 `kind=door-command-reconciliation`／`door-command-active-release` 区分。可信审计 reader 应从该物理集合按准确设备 ID 和 kind 完整读取；无需新建集合或改变 ACL。

## 原主账户的停机核对

`primary-history.mjs` 单独核对已经过审计释放的 403 任务和另两份仍为 UNKNOWN 的报告。运行端从受控原件清单传入独立固定的原件与执行日志摘要，不能用本次实时查询结果生成预期值。当前任务、请求去重标记和开门审计必须与原备份完整一致。第一类须有唯一未知回执及完整日志，第二类须为领取过期、无执行版本、无回执、无日志的原始形态。两类都需同一用户同一扇门之后有明确受理回执，并且在取样时间之前已过期。真实的历史结果仍然未知。

核对前后各留一次停止和在途证据，网关只查一次设备列表。若列表查询后的原厂代理连接尚未退出，等待自然结束并重新检查，不排除任何连接，也不关闭连接。再次查询云端和执行日志，若有变化、其他未决任务或原审计不完整，停止核对。所有包含住户数据的原件只留在受控主机。

`QUIESCENT` 仅说明核对时没有待执行或在途任务，不会消除通用发布检查的阻塞，也不会跳过云端资格校验、改变历史状态或授权开门。仅在新请求前使用，不能作为常驻执行器的放行凭据。

### 区分已核对的历史异常与当前占用

[独立历史观察审计](history-audit.md)提供严格的 `assessAuditedDoorReadiness` 入口。仅供受控维护端使用，使用完整命令集合、真实事务追加的成对审计、独立留存的原件摘要和新的双次在途检查。旧 UNKNOWN 保持未知和不可重试，任何异常材料或新出现的在途任务都继续阻塞。普通检查不能用该入口的旧输出替代实时检查。此模块不启动执行器。

新云函数候选在排队过期或确认结果时，仅在同一事务中回收精确匹配的占用。历史原件、请求去重与单次试点的消耗记录继续保留。
