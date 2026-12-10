# 多门禁机人脸存放与同步设计

面向：栖山苑多台海康门禁机（AccessControl，`platform=hikvision`、`type=main`、`houseId=public`）的人脸通行。目标：住户只登记一次人脸，自动同步到所有有权限的门禁机。

## 一、现状与问题

现有 `residentFaceAccess` 云函数是**单设备模型**：

- 任务 `resident_face_tasks` 的粒度是「用户 × 设备」（`taskId = hash(user + lease + … + device._id)`）；
- 照片上传路径 `resident-face/<user hash>/<taskId>/portrait.jpg` 每个任务一份，住户对每台门禁机都要传一次；
- `employeeNo = R + hash(taskId)` 按任务（设备）生成，同一住户在不同设备号码不同；
- worker（`tools/resident-face-access/bridge.mjs` + `residentFaceAccess` 的 claim/begin/execute/report）只处理单设备 job。

多台门禁机时这套模型会让住户重复上传、号码分散、无法统一撤权。

## 二、目标架构

**存一份，下发多台**：

1. **人脸主记录（源）** —— 住户只上传一次，照片在云存储存一份，数据库存一条「人脸档案」。
2. **设备下发任务（派生）** —— 每台有权限的门禁机一条独立任务，各自跟踪「是否已写入该设备」。
3. **统一员工号** —— 按住户生成稳定 `employeeNo`，跨设备一致，便于统一新增/撤权。

## 三、数据模型

新增/调整集合：

| 集合 | 作用 | 关键字段 |
| --- | --- | --- |
| `resident_face_profiles` | 人脸档案（单源） | `_id=pf_<userId>`, `userId`, `fileId`(云存储源照片), `sourceSha256`, `employeeNo`, `status`, `revision` |
| `resident_face_enrollments` | 设备下发任务（派生） | `_id=fe_<profileId>_<deviceId>`, `profileId`, `userId`, `deviceDocId`, `device`(快照), `employeeNo`, `status`, `FDID`/`faceLibType`(设备回执), `revision`, `claimId`/`executionPermitId` |
| `resident_face_config/main` | 全局配置 | `enabled`, `dispatchEnabled`, `revision`, `storageNamespace`, `taskTtlMs`, `claimTtlMs` |
| `resident_face_workers/<id>` | worker 注册 | `enabled`, `revision`, `tokenHash`, `deviceIds` |
| 云存储 | 人脸照片存一份 | `resident-face/<user hash>/portrait.jpg` |

`devices` 每台门禁机补人脸计划字段：`planTemplateNo`、`accessPlanFingerprint`(64 hex)、`timeZoneOffsetMinutes`（需从海康设备只读查询）。

## 四、同步流程

### 触发点 1：住户上传人脸
1. 住户在小程序上传一次照片 → 写 `resident_face_profiles`（源照片 fileID + sha256）。
2. 枚举该住户「当前有租约授权」的所有 `main` 门禁机。
3. 每台生成一条 `resident_face_enrollments`（`PENDING`）。
4. worker 逐台领取 → 下发到设备 → 上报 `DEVICE_ENROLLMENT_CONFIRMED`（记录 FDID/faceLibType）。
5. 每台独立成功/失败；部分失败不影响已成功的设备，失败设备标记待重试/人工核查。

### 触发点 2：新增门禁机
1. 新增 `devices` 记录 + 绑定 + 人脸计划字段。
2. 枚举所有 `resident_face_profiles` 中对该机有租约授权的住户。
3. 为这些住户生成该机的 `enrollment`，worker 补发。

### 触发点 3：撤权 / 租约变更
1. `resident_access_outbox` 产生 face-revoke。
2. 按 `enrollment` 里保存的设备快照（FDID/faceLibType/employeeNo）删除对应设备的人脸，不 alias 新代际。

## 五、设备下发状态机（每台独立）

```
PENDING → CLAIMED → EXECUTING → DEVICE_ENROLLMENT_CONFIRMED
              │            └→ FAILED / UNKNOWN_NO_RETRY（不自动重发）
              └→ EXPIRED / INVALIDATED（租约或绑定变化）
```

## 六、对现有代码的改动

1. `residentFaceAccess/lib/service.js`：从「用户×设备单任务」拆成「profile + enrollment」两层；`prepare` 改返回 profile 上传路径（与设备解耦）；新增「枚举有权限门禁机」逻辑。
2. `getDevices/lib/service.js`：`canEnrollFace` 从「单 main」改为「任一已授权 main 且设备有人脸计划字段」。
3. 小程序 `resident-face` 页：改为「上传一次 → 显示各设备同步状态列表」。
4. worker（`bridge.mjs`）：job 结构从 task 改为 enrollment（`device` 快照 + `employeeNo` 稳定）。
5. 新增「设备加入时补发」的后台路径（复用 openSlots/worker 类似的受控入口）。

## 七、已确认决策

1. **照片只上传一次**：住户上传一次 → 存一条 `resident_face_profiles` → 同步所有设备。
2. **同步范围 = 所有有权限门禁机**：上传后枚举该住户所有有租约授权的 `main` 门禁机，每台一条 `enrollment`。
3. **员工号统一**：`employeeNo = R + hash(userId).slice(0,31)`，跨设备一致（按 userId 稳定生成，不再按 taskId/设备生成）。
4. **部分失败自动重试**，但严格区分结果类型（安全红线）：

| 结果 | 是否自动重试 | 说明 |
| --- | --- | --- |
| `FAILED`（确定性失败，设备明确未写入） | ✅ 自动重试，上限 3 次，间隔递增（30s/5min/30min），超过转 `FAILED_MANUAL` | 重试安全 |
| `UNKNOWN_NO_RETRY`（结果未知） | ❌ 绝不自动重试 | 可能已写入设备，盲目重试会重复下发人脸 |
| `DEVICE_REJECTED`（设备明确拒绝） | ❌ 不重试 | 重试不改变结果，转人工 |
| `EXPIRED`/`INVALIDATED`（租约/绑定变化） | ❌ 不重试 | 走撤权清理，不补发 |

重试状态：`FAILED → RETRY_PENDING → CLAIMED → EXECUTING → …`；重试次数与下次时间写入 enrollment，worker 按「到期且次数未超上限」的 RETRY_PENDING 任务领取。

## 八、分阶段实施

1. **阶段一（纯代码，可先做）**：`residentFaceAccess` 拆成 profile + enrollment 两层；小程序 `resident-face` 页改为「一次上传 + 各设备同步状态」；`getDevices` 的 `canEnrollFace` 改为任一已授权 main；补测试。
2. **阶段二（设备参数）**：从海康设备只读查询每台门禁机的 `planTemplateNo`/`accessPlanFingerprint`/`timeZoneOffsetMinutes`，写回 `devices`。
3. **阶段三（worker 部署）**：把 `bridge.mjs` 组装成 face worker（参考 door-command-worker），部署到 CVM，接入 claim/begin/execute/report 与自动重试。
4. **阶段四（安全准入 + 上线）**：满足 README 安全准入（存储 ACL、本人照片、生物核验），再做真实下发。

## 九、前置条件（与代码无关，但上线必需）

- 从海康设备只读查询每台门禁机的人脸计划字段；
- 组装并部署 face worker（当前 `bridge.mjs` 只是库，未做成 worker CLI）；
- 满足 README 明确的安全准入：存储 ACL 归属、照片为本人、生物身份核验，否则不启用真实下发。
