# 两条历史 UNKNOWN 的独立观察审计

这是离线模块，无命令行入口、默认适配器、凭据读取或网络调用。合成测试无法证明真实授权、原厂请求退出或数据库隔离。本模块未接入发布、执行器或开门链路，不会启动服务。

## 审计与复核

- `assessAuditedDoorReadiness(snapshot, pins, at)` 在独立完整复核通过后区分历史未知与当前在途。仅当通用预检唯一的阻塞原因是已逐项核对的这组历史，才在只读结果中标为 `READY`。它每次读取完整快照重新计算，不接受上轮报告、缓存结论或客户端标识。缺少审计、原件不符或新增未决记录仍阻塞。该结果不授予执行、重发或发布权限。

- `appendHistoryObservations({ store, snapshot, pins, authorization, now })` 在注入的单个事务中，向已有 `door_commands` 各追加一条 `kind=door-command-history-observation`。ID 为 `history_observation_` 加 `JSON.stringify([commandId, revision])` 的 SHA-256。成功返回 `RECORDED`。存在任一记录、证据超期、回执异常或读写冲突均拒绝。原任务、请求去重标记、回执、开门审计、执行日志和 active 标记没有写入或删除路径。
- `reviewAuditedHistory(snapshot, pins, at)` 使用提交后独立实读的完整快照和受控清单。先复用 `reviewStoppedPrimary` 和既有精确释放校验，再按留存的记录时间核对当时授权和双次证据，重建两条完整审计并逐字段匹配。两条顺序不限。新鲜证据通过才报告 `QUIESCENT`，当前待处理数为 0，历史未知数为 3。其中 1 条有独立的原占用释放审计，另 2 条只有观察审计。缺件、额外记录、后到回执、绑定变化或新活动均返回 `BLOCKED`，不报告未经确认的数量。

结果固定保留 `UNKNOWN_NO_RETRY`。物理结果、重发、重排和派发许可均为 false。通用 `assessDoorReadiness` 对这两条历史仍返回 `BLOCKED`。观察结论不证明当前云端资格、relay 身份、现场开门或回锁。任何后续操作仍需另行确认。

## 证据与授权

- `snapshot` 沿用 [停机核对](README.md) 的完整快照，所有命令带真实 `_id`，包含同一住户的后续受理凭证。另加该设备全部 `historyAudits`，写前必须为空数组，复核必须恰有两条。禁止分页遗漏、按期望 ID 预先过滤审计或只读 active 所指命令。所有时间均为 Unix 毫秒，`at` 和 `now()` 由可信时钟提供。
- `pins` 是由受控原始备份独立固定的两项清单，每项为 `{commandId, revision, createdAt, archiveSha256, journal}`。清单不由当前查询结果生成。原件摘要覆盖完整命令、唯一请求标记和开门审计。revision 4 只接受原未知回执、executionRevision 3、非迟到状态和三份日志摘要。revision 3 须原本缺失 executionRevision 与 receipt，日志清单为三个 null。任何字段缺省与显式 null 都有区别。缺失不能证明未执行。
- `authorization` 必须由可信调用方独立核实并留存本轮授权。字段为 `schemaVersion=1`、`operation=OBSERVE_EXACT_HISTORICAL_UNKNOWNS`、`granted=true`、`preserveOriginal=true`、`dispatchAuthorized=false`、`actor`、`reference`、`issuedAt`、`expiresAt`、`target` 和与独立清单顺序一致的 `pins`。target 含 deviceId、relayKey、doorNo、expectedModel、bindingRevision、devIndex、registrationId 和 deviceDocId。授权晚于既有释放，早于或等于首次新取证，有效期最多一小时。禁止复用既有授权。actor 和 reference 只用受控非敏感标识。模块不验签，不能接受客户端自报授权、清单或审计结果。
- `observation.before` 和 `after` 沿用停机证明，增加 `relatedSockets=0` 和 `gatewayExit={devIndex, doorNo, action:'ordinary-open', observedAt, evidenceSha256, state:'ALL_EXITED', inflightCount:0}`。原厂退出证据须覆盖准确门控路径和时间窗，按独立原件登记摘要，采集时间在对应停机采样前 30 秒内。两次采样分列网关列表读取前后，均在五分钟内且未过期。只查必要的请求状态。无法取得原厂退出证明时保留阻塞，不得根据本机连接、日志或后续受理推断。
- 仅将受控授权、证明、摘要及结构化观察写入两条审计。原件、用户标识与日志内容留在受控主机。原件摘要和成对摘要用于发现不一致，不能代替来源真实性。

## 事务适配约定

`store.transaction(work)` 必须提供能对全量范围和精确点读检测并发变更的原生事务，并返回已提交回调的结果。回调异常须整组回滚。禁止用普通查询和写入拼接。如底层无法保证期间新增记录触发冲突，则不能使用此适配约定执行。每次事务重试都要完整复核。

| 方法 | 返回及边界 |
| --- | --- |
| `tx.readScope({deviceId, commandIds})` | 在同一隔离事务内返回目标设备的 `bindingIds, activeMarkerIds, historyAuditIds, reconciliationIds, releaseIds, unknownIds`，两个历史命令的全部 `requestIds`，以及全局 `globalActiveCounts={QUEUED, CLAIMED, EXECUTING}`。所有 ID 数组按字符串升序，保留重复，不漏页。读取不全、状态异常均抛错。 |
| `tx.get(collection, id)` | 返回完整文档或确认不存在的 null。先读设备绑定、确定性 active 及两条新审计 ID，再逐一比较原命令、既有审计对、请求和 unlockRecords。全部读取完成后才追加。 |
| `tx.create(collection, id, document)` | 限定仅新增，禁止覆盖。适配器校验原生回执唯一新增准确 ID 后，严格返回 `{created:true, _id:id}`。不能把未知 SDK 回执归一为成功。 |
| `store.observe(phase)` | 在 `BEGIN` 和 `BEFORE_COMMIT` 重新实测，返回 `{proof, journals}`。proof 与上面的单次停机证明相同，原厂取证时间不得早于此次调用。journals 按 pins 顺序重读，结构为两项 `{commandId, journal}`。过期、时钟回退或内容变化须回滚。 |

提交状态不明时，保持阻塞并独立核对原件和审计记录。不得自动重试。

## 离线回归

`node --require ./tests/support/d-network-guard.cjs --test tests/door-readiness.test.cjs tests/door-reconciliation.test.cjs tests/door-reconciliation-adapter.test.cjs`

使用合成数据和内存事务替身。未调用任何真实服务、云数据库或门控接口。
