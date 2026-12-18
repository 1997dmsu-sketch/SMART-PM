# D-ROOT-CAUSE.md · 807 住户上传人脸后未产生新登记任务 · 根因分析（退修版）

- 分支：`fix/qsy-face-enrollment-queue-20261218`
- 起点：`release/qsy-phone-houses-20261218 @ 579568296b0853101b674449c4fea9eaf3214398`
- 结论分类严格区分：**静态代码推断 / 可复现的离线错误 / 已有现场证据 / 真实云状态未核实**。
- 本报告不访问真实居民照片、真实云库、门禁或 worker；只做合成离线复现。

---

## 1. 结论摘要（退修后）

在离线可复现范围内定位并修复一处**确定性任务标识 + 上传窗口过期导致永久阻断重试**的缺陷，并按退修意见补强：

- 住户首次 `prepare` 得到 `resident_face_tasks` 任务，在 `taskTtlMs`（1s–1h，可配）窗口内未完成上传→`create` 即进入 `EXPIRED` 后，`prepare` 因确定性 `taskId` 永远命中同一条已过期任务并原样返回 `EXPIRED`，**不再产生新的可上传任务**。
- **修复（退修后）**：当且仅当任务满足「`status=EXPIRED` 且 `expiryRecorded=true`（可信过期证据）、无 `revocationRequested`、无 `executionConsumedAt`/`claimId`/`executionPermitId`/`receipt`/`workerId`、`now>=createdAt`（无时间倒退）、租期仍有效」时，`prepare` 重开同一租期代窗口，**并轮换上传路径首段**（`resident-face/<服务端随机量摘要 64 位小写 hex>/<原 taskId>/portrait.jpg`）。轮换后旧窗口迟到的 `fileId`/提交无法命中新路径，被 `FILE_OWNERSHIP_INVALID` 拒绝。重建对象为**明确字段、不写 undefined**，且不触碰执行/认领/消费标记。

另有两条**只能静态确认、需真实云端证据**的候选中断层（第 5 节），未以离线成功冒充真实修复。

---

## 2. 复现的离线缺陷与退修闭环

### 2.1 缺陷定位

`cloudfunctions/residentFaceAccess/lib/service.js` → `prepare()`。确定性任务标识：

```js
const taskId = `f_${hash(`${user._id}\0${grant.leaseId}\0${grant.leaseRevision}\0${grant.headRevision}\0${grant.contractRevision}\0${grant.bindingRevision}\0${device._id}`)}`;
```

同租约/头/合同/绑定/设备组合只对应一个 `taskId`；旧实现命中已存在任务后对 `EXPIRED` 原样返回，永不新建。

### 2.2 退修指出的原始缺陷

1. **同 cloudPath + 同 taskId → 旧窗口迟到 create 被误收**：原修复保留同一 `cloudPath`、同一 `taskId`，旧窗口迟到的 `create(fileId)` 仍匹配新窗口路径而被当成新上传。
2. **写入多项 `undefined`**：`consentRecordedAt/claimId/.../expiryRecorded` 以 `undefined` 写入，不适合云存储 `.set({data})`。
3. **缺少撤权/执行/认领/消费/时间倒退/无过期证据守卫**：原修复无条件重开 `EXPIRED`，可能重开带执行或认领证据的任务。

### 2.3 退修后修复

```js
if (existing.status === 'EXPIRED' && existing.expiryRecorded === true
    && existing.revocationRequested !== true
    && existing.executionConsumedAt === undefined && existing.claimId === undefined
    && existing.executionPermitId === undefined && existing.receipt === undefined
    && existing.workerId === undefined) {
  const t = time();
  if (t < existing.createdAt) return view(existing);   // 时间倒退不重开
  if (t < grant.validFrom || t >= grant.validTo) fail('LEASE_REQUIRED');
  const cloudPath = `resident-face/${hash(nextId())}/${taskId}/portrait.jpg`; // 轮换首段
  existing = { /* 明确字段，不写 undefined，不含执行/认领/消费标记 */ };
  await save(tx, existing, 'reprepare');
  return { ...view(existing), cloudPath, storageNamespace: existing.storageNamespace };
}
```

关键不变式（`tests/resident-face-retry.test.cjs` 9 项全绿）：

- 租期仍有效 + 窗口过期 → 重开，**路径轮换**、`expiresAt` 未来、taskId 确定。
- 旧窗口迟到 `fileId`/提交 → `FILE_OWNERSHIP_INVALID`。
- 过期 **QUEUED** → 同样重开 + 轮换 + 拒绝旧 fileId。
- 租期结束 → `LEASE_REQUIRED`，不重开。
- `QUEUED/CLAIMED/EXECUTING/DEVICE_ENROLLMENT_CONFIRMED/UNKNOWN_NO_RETRY/FAILED/INVALIDATED` → 不重开。
- 带 `revocationRequested`/`executionConsumedAt`/`claimId`/`executionPermitId`/`receipt`/`workerId` 或 `expiryRecorded=false` → 不重开。
- `now < createdAt`（时间倒退）→ 不重开。
- 同一新窗口并发 prepare → 幂等（同路径）。
- `create` 持久化失败 → 事务回滚（任务仍 AWAITING_UPLOAD），重试幂等恢复为 QUEUED。

---

## 3. 三类故障的明确区分（退修新增）

| 类别 | 触发点 | 表现 / 结果 | 归属层 |
|---|---|---|---|
| **已关闭入口** | `config.allowDeviceOperations=false` / `allowResidentFaceOperations=false` / `resident_face_config/main.enabled!==true` / 非海康主门 | `getDevices.canEnrollFace=false`，页面不展示上传入口；`prepare` 报 `FACE_DISABLED`/客户端拒绝发送 | 第 4 层「上传许可」 |
| **上传/提交故障** | `wx.cloud.uploadFile` 失败、fileID 形态不符、`create` 返回非 0、`create` 持久化失败、上传窗口过期 | 任务停留 `AWAITING_UPLOAD`（或返回 `EXPIRED`）；修复后可在同租期代重开 + 轮换路径重试 | 第 5–7a 层「照片上传/fileID 核验/登记任务创建」 |
| **队列后续派发** | `claim/begin/consumeExecution/verifyExecution/report` 无 worker 驱动 | 任务已 `QUEUED` 但永不派发、无回执，页面停在「登记任务已入队」 | 第 9 层「派发资格」 |

---

## 4. 静态代码推断（已在源码确认、非现场证据）

- 上传资格由服务端确认：`getDevices.canEnrollFace = main && resident_face_config/main.enabled===true`；`prepare` 再经 `cfg()` 复核。
- 注册本身不授予门禁/人脸资格；未上传人脸不阻止远程开门（`supportRemote` 与人脸解耦，`authorizeAccess` 不要求 face 材料）。
- 人脸有效期跟随租期、每日 24 小时：`grant.validFrom/validTo`=租约区间，`dailyHours:'24x7'`、`validityMode:'fixed'`。
- fileID 归属核验：`create` 校验 `fileId === cloud://${storageNamespace}/${cloudPath}`（现因轮换路径，旧 fileId 天然不匹配）。
- 不确定结果禁止重发：`report` 只接受三终态；`UNKNOWN_NO_RETRY` 不 requeue；`claim` 只认 `QUEUED`。

---

## 5. 真实云状态未核实（不得视为已修复）

1. **派发 worker 缺失（静态确定）**：`tools/resident-face-access/bridge.mjs` 是“库，非 worker CLI”；无 CLI/worker 调用 `claim/begin/consumeExecution/verifyExecution/report`。属集成/部署缺件，需主 Codex 派发侧装配。
2. **fileID 形态未核实**：`cloud://<namespace>/<path>` 精确匹配与真实腾讯返回（含 `%` 编码）是否一致，README 明确未核实。
3. 真实 CloudBase 事务点读/写与冲突重试语义；`.set({data})` 对缺失字段的语义。
4. `resident_face_config/main` 与 `resident_face_workers/*` 真实配置是否已写入。
5. 真实设备执行、微信开发者工具上传、真机、CloudBase 实测。

---

## 6. 需要补交的最小非机密字段

仅需同一匿名关联代号下的事件顺序、任务状态和版本、租期是否有效、授权是否匹配、上传路径校验结论、提交返回码、过期与消费标记、派发开关及是否有在册执行器覆盖该大门。请排除原始身份标识、文件路径、照片、令牌和完整日志。

---

## 7. 完成与未完成

- 已完成：过期阻断重试缺陷修复（含路径轮换、明确字段、撤权/执行/认领/消费/时间倒退守卫）+ 9 项复现/回归测试 + 全链路矩阵 + 根因文档 + 持久化失败/回调丢失幂等恢复测试。
- 未完成（交主 Codex）：派发 worker 装配、真实 fileID/事务/配置/设备验收。
