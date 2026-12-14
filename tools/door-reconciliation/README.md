# 精确旧占用的审计释放

`reconciliation.mjs` 是本次旧命令的维护原语。导入无副作用，没有命令行入口、SDK、联网、环境变量、凭据加载或默认执行。它不部署代码、不停服务，也不发送门禁请求。

仅支持 `EXPECTED_TARGET` 声明的旧命令、设备、relay、门、型号及 revision=4 / executionRevision=3 / bindingRevision=1。旧 command、完整 receipt、request marker、unlockRecords 和 journal 保持原状。原厂日志只能登记 `CORRELATED / STILL_UNKNOWN`；释放占用并不确认物理结果，也不授权新请求或重放。

由受控调用方显式调用 `releaseExactActiveMarker({store,snapshot,authorization,evidence,now})`。本模块不验证调用者身份或签名，不替代真实授权与实测取证；调用方必须保存用户本轮明确授权及证据原件，不能填造证明。

`store.transaction(callback)` 必须是真实的隔离数据库事务。callback 的 `tx` 只提供 `get(collection,id)`、`create(collection,id,value)`、`remove(collection,id)`；不存在返回 null，读取错误必须抛错。`create` 必须仅创建，不覆盖；可以在同一数据库事务内先检查不存在后 set。事务必须跟踪所有读取的冲突、原子提交全部写入、callback 抛错则全部回滚。禁止把普通 get/set/remove 包装成伪事务。下文的 CloudBase adapter 由 root 显式注入既有受控会话中的原生数据库实例；不会自动初始化云或读取凭据。

输入约定如下，时间均为 epoch 毫秒：

- `snapshot={observedAt,command,binding,activeMarker}`。`command` 可由 `projectCommandForReconciliation` 产生安全投影，需要 kind、commandId、五个业务绑定字段、action、deviceDocId、createdAt、status、revision、executionRevision 和完整 receipt。receipt 允许当前契约的 outcome/httpStatus/deviceStatusCode/subStatusCode，缺省与显式值不同，未知字段拒绝。`binding` 是准确 `deviceDocId` 的设备文档，至少含 `_id` 和五个业务绑定字段。`activeMarker` 必须是完整四字段 `_id/kind/deviceId/commandId`，与确定性的 active ID 精确一致。
- `authorization={schemaVersion:1,reference,actor,granted:true,operation:'RELEASE_EXACT_ACTIVE_MARKER',issuedAt,expiresAt,target:EXPECTED_TARGET,preserveOriginal:true,dispatchAuthorized:false}`。reference 是实际本轮授权的受控引用；actor 是操作者登记标识。有效期最多一小时，不使用历史 R6/R7。
- `evidence.preservation={reference,sha256,observedAt,originalCommandPreserved:true,originalReceiptPreserved:true,originalRequestMarkerPreserved:true,originalUnlockAuditPreserved:true,originalJournalPreserved:true}`。sha256 仅是受控安全证据清单摘要，不是密码、token 或其摘要。
- `evidence.nativeDiagnosis={reference,sha256,relation:'CORRELATED',conclusion:'STILL_UNKNOWN'}`。
- `evidence.workerStop={reference,sha256,scope:{instanceId:'ins-hnngzebq',service:'smart-pm-door-worker.service',deviceId:'qsy-gate-01',relayKey:'qsy-relay-01'},observedAt,expiresAt,mainPID:0,controlGroupEmpty:true,originalProcessExited:true,activeState:'inactive',subState:'dead',inflight:'NONE',journalPending:0}`。这些是调用方真实检查的证明声明，模块不生成 MainPID/进程/在途结果。停止证据有效期最多五分钟。

快照和保存证明须五分钟内取得。授权、worker 停止证据、时钟均在事务前、事务内读取后和写入后再次检查。过期、时钟回退、字段异常或 CAS 不符会抛出仅含固定安全错误码的错误。保存证明与 worker 退场可先后进行，操作方必须在停止后重新确认读取快照没有变化。不要把凭据、Cookie、Authorization 或完整敏感配置放入引用或证明。

单事务只读取当前原 command、准确设备绑定、准确 active marker，以及两条确定性审计 ID；只追加 `door_command_reconciliations` 和 `door_command_releases`，再删除该 active marker。任何异常必须由 adapter 回滚。没有按设备批量删除、旧任务修改或重排路径。已完成且原 command/绑定不变的重复调用返回 `ALREADY_RELEASED`，不会删除后来出现的其他 command 占用；同一旧 marker 再现、审计缺一条或不匹配均拒绝。

`auditedReleaseIds(commandId,revision,executionRevision)` 给出唯一审计 ID。审计根字段含 commandId/deviceId、target、完整安全投影/receipt/绑定/marker 的规范化 SHA-256、intentSha256、recordedAt；reconciliation 另含授权、证据、snapshotObservedAt、`STILL_UNKNOWN / CORRELATED`。release 引用 reconciliation ID、releasedMarkerId、markerRemoved、授权引用和证据摘要。两者固定 physicalStateVerified/retryAllowed/requeueAuthorized/dispatchAuthorized 为 false。

只读 readiness 可复用 `validateAuditedRelease({command,binding,reconciliation,release})`。必须提供可信 reader 取得的完整唯一审计对和原 command 投影；helper 返回 `{ok,code,...}`，不读写数据库。helper 用审计当时的时间验证原授权/证据，不要求已完成事实的授权今天仍有效。它不允许缺件、重复、不符或未经审计释放的 UNKNOWN 绕过阻塞。读者仍需检查所有其他未决命令、当前 marker、服务/配置/relay/资格及在线情况。

离线回归：`node --require ./tests/support/d-network-guard.cjs --test tests/door-reconciliation.test.cjs`。仅使用事务内存替身与合成身份数据，不能证明真实 CloudBase 事务语义或实际 worker 已退场。

## 原生 CloudBase 适配器的物理落点

`cloudbase-adapter.mjs` 新增 `createCloudBaseReconciliationStore({db,expectedDeviceDocId,assertQuiescent})`，返回仅含 `transaction` 的 store。由 root 传入已认证的原生数据库实例；不加载 SDK、环境变量或凭据。`assertQuiescent({phase,scope})` 必须在实际进程/在途核验通过后明确返回 `true`，错误、false 或缺省均拒绝。每次原生 callback（包括 SDK 冲突重试）开始和结束均调用；结束核验失败时原生事务必须回滚全部写入。

core 的 `door_command_reconciliations`、`door_command_releases` 是逻辑 namespace。**实际 adapter 将两者固定映射到现有受保护的 `door_commands` 集合**，分别使用既定 `reconcile_…` / `release_…` 文档 ID 和独立 `kind`。普通命令/active 仍读 `door_commands`，准确设备文档仍读 `devices`。没有新集合、ACL 调整或可自定义映射。readiness 的受控 reader 从同一物理集合按两个审计 kind/确定性 ID 获取记录，再交给共享纯 helper。`kind:'command'` 的既有任务筛选不会把审计文档当作可执行任务。

adapter 只允许五个精确 point 读、两个审计 create 和准确旧 active 删除。所有原生 get 在第一次 set/remove 前完成，create 使用同事务已读取的缺件缓存，不在写后追加 get；新增文档的 `_id` 从原生 `set(data)` 的直接参数中剥除。**实际 CVM 使用 `@cloudbase/node-sdk 3.18.7`，原生 `TransactionDocument.set(data)` 会直接序列化参数，不能传 wx 风格的 `{data}` 包装。** 本轮由 root 在 CVM 只读取得方法源码确认；旧版 fake 所用包装语义已作废并修正。

set 的正常回执必须无 code/其他未知字段，`updated===0`、`upserted` 为唯一条目且 `_id` 精确等于新增审计 ID，并带合法 requestId。remove 的正常回执必须无 code/其他未知字段，`deleted===1` 并带合法 requestId。SDK 返回 `{code:...}` 而未抛异常也必须中止。已有文档不允许覆盖；部分审计或缺少删除不能提交。只有原生 `db.runTransaction`，不会调用普通 `db.collection` 模拟事务。

work 完成后立刻关闭外部 points，然后才 await 最终 quiescence；结束核验后再查 fault、pending 和完整性。延迟回调在最终核验期间尝试追加 create/get/remove 会被拒绝，并使当前事务回滚，不能借这段等待提交部分审计。

本账号 2026-12-14 受控只读探针显示：真正 `tx.collection.doc.get()` 已存在文档的 `data` 是对象，不存在是 `data:null`；普通数据库 get 则是数组。adapter 仅支持实测的原生事务对象/null 形状，并将三个已知文档不存在错误码视为 null；缺少 data、undefined、数组、网络/权限/集合错误及其他异常一律固定安全错误码拒绝。探针原件由 root 保存在本轮受控证据目录，本地 fake-SDK 测试不替代该实读。

适配器回归：`node --require ./tests/support/d-network-guard.cjs --test tests/door-reconciliation-adapter.test.cjs`，fake 直接序列化 set 参数并返回实读源码中的回执形状，涵盖原生冲突重试、零普通数据库操作、起止 quiescence、物理落点、失败对象/异常回执/零删除回滚、延迟 points 负控及真实 core 的幂等集成。fake 仅依据本轮已取源码建模，不能替代实际 SDK 事务行为及真实停止证明。
