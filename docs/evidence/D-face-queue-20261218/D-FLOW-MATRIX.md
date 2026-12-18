# D-FLOW-MATRIX.md · 807 人脸登记全链路矩阵（退修版）

分支：`fix/qsy-face-enrollment-queue-20261218`
图例：S=静态代码推断 · R=可复现离线错误/测试 · E=已有现场证据 · U=真实云状态未核实 · **✗中断**

| # | 链路层 | 关键实现（文件） | 证据级 | 判定 | 说明 |
|---|---|---|---|---|---|
| 1 | 微信手机号可信注册 | `cloudfunctions/phoneLogin` | S | 通过 | 注册复用/建档，**不授予任何门禁/人脸资格** |
| 2 | 服务端住户身份 | `residentFaceAccess/lib/service.js#tenant/boundUser`；`access-policy.js#trustedUser` | S/R | 通过 | 只认 SDK `APPID+OPENID` + `users` 唯一行 + `wechatAppId` 匹配 + `phoneBoundAt` |
| 3 | 有效租赁事实 | `access-policy.js#authorizeAccess/activeLease` | S/R | 通过 | 点读 lease/contract/room/head/binding；`validFrom<=now<validTo`、`qualification in {signed,checked_in}`、`status=confirmed` |
| 4 | 上传许可（服务端确认） | `getDevices/lib/service.js#canEnrollFace`；`service.js#cfg` | S | 通过 | `canEnrollFace = main(hikvision) && resident_face_config/main.enabled===true`；非无条件开放 |
| 5 | 照片上传 | `api.js#uploadResidentFace`；`pages/resident-face/index.js#upload` | S/R | **U（fileID 形态未核实）** | 上传路径由服务端下发；返回 fileID 需精确等于 `cloud://<ns>/<path>`，真实腾讯形态（含编码）未核实 |
| 6 | fileID 归属核验 | `service.js#create`（`FILE_OWNERSHIP_INVALID`）；客户端 `uploadResidentFace` | S/R | 通过 | 双端校验；**轮换路径后旧 fileId 天然不匹配** |
| 7 | 服务端提交 → 登记任务创建 | `service.js#create`（AWAITING_UPLOAD→QUEUED） | S/R | 通过（含本次修复前置重试） | 首次合法上传→首次建任务 OK；重复提交/同任务幂等 OK |
| 7a | **上传窗口过期后的重试（含路径轮换）** | `service.js#prepare`（EXPIRED 处理） | **R（本次修复）** | **修复前 ✗ → 修复后通过** | 仅 `EXPIRED+expiryRecorded+无撤权/执行/认领/消费+无时间倒退+租期有效` 时重开，轮换首段路径，拒绝旧 fileId |
| 8 | 入队 | `service.js`（status=QUEUED） | S/R | 通过 | QUEUED 后仅 `claim` 可领取 |
| 9 | 派发资格 | `service.js#claim/begin/consumeExecution/verifyExecution`；`tools/resident-face-access/bridge.mjs` | S | **U（缺 worker）✗** | 服务端契约+库桥齐备，但**无 worker/CLI 调用** |
| 10 | 回执 | `service.js#report`（三终态） | S/R | 通过（契约）/ U（真实回执） | 终态与“不重发”已实现；真实设备回执未实测 |
| 11 | 页面状态展示 | `pages/resident-face/index.js`；`api.js#residentFaceView` | S/R | 通过 | 各状态文案/`canUpload`/撤权提示已实现；`siteVerification:PENDING` |

## 三类故障的明确区分（退修新增）

| 类别 | 触发点 | 表现 / 结果 | 归属层 |
|---|---|---|---|
| **已关闭入口** | `allowDeviceOperations=false` / `allowResidentFaceOperations=false` / `faceConfig.enabled!==true` / 非海康主门 | `canEnrollFace=false`，不展示入口；`prepare` 报 `FACE_DISABLED` | 第 4 层 |
| **上传/提交故障** | 上传失败、fileID 不符、`create` 非 0、`create` 持久化失败、上传窗口过期 | 停留 `AWAITING_UPLOAD` 或返回 `EXPIRED`；可重开 + 轮换路径重试 | 第 5–7a 层 |
| **队列后续派发** | `claim/begin/consume/verify/report` 无 worker 驱动 | 已 `QUEUED` 但永不派发、无回执，页面停在「登记任务已入队」 | 第 9 层 |

## 业务要求核对

| 要求 | 结论 | 依据 |
|---|---|---|
| 注册本身不授予门禁权限 | 满足 | `phoneLogin` 不写授权；`authorizeAccess` 以租约/绑定为准 |
| 人脸上传资格由服务端确认 | 满足 | `getDevices.canEnrollFace` + `prepare.cfg(enabled)` |
| 未上传人脸不阻止已授权住户远程开门 | 满足 | `getDevices.supportRemote` 与人脸解耦；`authorizeAccess` 不要求 face 材料 |
| 人脸有效期跟随租期，每天24小时 | 满足 | `grant.validFrom/validTo`=租约区间；`dailyHours:'24x7'`、`validityMode:'fixed'` |
| 不向所有登录用户无条件开放上传 | 满足 | 需有效租约+海康主门绑定+config.enabled+plan 指纹/门号/型号 |
| 不得未经确认扩大家庭成员权限 | 满足（范围外未改动） | 本包仅改 `residentFaceAccess` prepare 重试 |
| 历史 UNKNOWN_NO_RETRY 不得自动重发 | 满足 | `report` 终态；`claim` 只认 QUEUED；测试覆盖不重开 |

## 离线测试覆盖（任务卡 13 项 + 退修新增）

| 场景 | 覆盖位置 |
|---|---|
| 合法上传后首次创建任务 | resident-face-access.test.cjs（create retry idempotent） |
| 重复提交 | 同上 |
| 相同任务幂等 | 同上 + resident-face-retry.test.cjs（重开窗口并发/重复 prepare 幂等） |
| 新合法登记请求 | **resident-face-retry.test.cjs（过期后重开窗口→轮换路径→建新任务）** |
| 错误文件归属 | resident-face-access.test.cjs（FILE_OWNERSHIP_INVALID）+ retry（旧 fileId 拒绝） |
| 无效租期 | resident-face-access.test.cjs（LEASE_REQUIRED）+ retry（租期结束不重开） |
| 住户与房间不符 | access-policy.js lease/room/binding 校验（journey/model 套件） |
| 上传完成但任务创建失败 | **resident-face-retry.test.cjs（任务创建持久化失败→回滚→重试恢复）** |
| 任务创建成功但客户端回调失败 | 服务端幂等 create（resident-face-access.test.cjs「create retry is idempotent」）；客户端 resident-access-client.test.cjs「face prepare cannot be reused across logout, cancellation or consumed submit」 |
| 网络结果未知 | UNKNOWN_NO_RETRY 终态不重发 |
| 历史任务已消费 | EXECUTION_ALREADY_CONSUMED / FACE_EXECUTION_CONSUMED |
| 既有人员权限保护 | cleanup 按旧代 FDID/faceLibType/employeeNo 定向，不别名新代 |
| **撤权/执行/认领/消费/时间倒退/无过期证据不重开（退修）** | **resident-face-retry.test.cjs「带撤权/执行/认领/消费标记或无可信过期证据的 EXPIRED 任务不重开」「时间倒退不重开」** |
| **过期 QUEUED 重开（退修）** | **resident-face-retry.test.cjs「过期 QUEUED 任务重开后同样轮换路径并拒绝旧 fileId」** |

## 结论

- 已闭环（离线可验证）：第 7a 层过期阻断重试缺陷（含路径轮换、明确字段、撤权/执行/认领/消费/时间倒退守卫）。
- 未闭环（需真实环境/集成）：第 5 层 fileID 形态、第 9 层派发 worker 缺失、真实事务/配置/设备验收。
