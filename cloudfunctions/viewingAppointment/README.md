# viewingAppointment — 预约看房与临时门锁密码

供物业开放看房时段、访客选择时间预约，并在预约窗口内为房间 TTLock 门锁下发一次性临时密码。本函数不连接海康大门，不替代住户租约门禁。

## 公开接口

所有调用只信任平台 `getWXContext()` 的 APPID/OPENID；CLI/控制台直调仅在不存在 WX 身份时按受信操作者处理。管理员动作（openSlots/disableSlot/adminList/adminCancel/cleanup）要求 `users.role='admin'`。预约动作要求唯一、启用且已绑定手机号的用户。

| action | 允许字段 | 说明 |
| --- | --- | --- |
| openSlots | roomId、slots[{startAt,endAt,capacity?}] | 物业开放时段；startAt/endAt 为 UTC 毫秒，必须整点对齐，15 分钟–4 小时，容量 1–10 |
| disableSlot | slotId | 关闭时段 |
| listSlots | houseId | 列出未来可用时段（公开） |
| book | slotId、requestId | 访客预约；同一用户同一房间仅一个有效预约 |
| myAppointments | — | 本人预约列表（不含明文密码） |
| cancel | appointmentId、requestId | 取消本人预约并删除密码 |
| reissuePin | appointmentId、requestId | 重新生成密码（仅预约有效期内） |
| adminList | roomId? | 管理员查看预约 |
| adminCancel | appointmentId、requestId | 管理员取消 |
| cleanup | — | 过期预约标记并尝试删除密码 |

## 临时密码

- TTLock 云端算法密码：`POST https://api.sciener.com/v3/keyboardPwd/get`（`keyboardPwdType=3` 限期密码，`startDate`/`endDate` 为整点毫秒）。该接口**不需要网关**，锁端离线校验；有效期严格等于预约时段。
- 密码由 TTLock 生成并返回，服务端不再自造 PIN；取消/重发对应 `keyboardPwd/delete`。无网关时删除可能无法即时到达锁端，密码仍会在时段结束后自动失效。
- 凭据从既有 `sys_config` 记录运行时读取（`ttlock_client_id`、`ttlock_client_secret`、`ttlock_username`、`ttlock_password_md5`、`ttlock_token` 缓存），与 `listTtlockLocks` 使用同一套配置；凭据、密码明文、token 均不写入预约/审计记录或日志。
- 明文密码只在 `book`/`reissuePin` 的成功响应中返回一次；预约详情只显示掩码、有效期与状态。

## 集合

- `viewing_slots`：`_id=slot_<roomId>_<startAt>`，房间/房屋/社区、起止、容量、已约数、启用。
- `viewing_appointments`：`_id=appt_<sha256(userId+slotId)>`，用户、手机号、时段、状态（BOOKED/CANCELLED/EXPIRED）、锁快照、密码元数据（不含明文）。
- `viewing_access_audit`：预约/取消/重发的结果与 keyboardPwdId。

## 前置条件与限制

- 需要 `sys_config` 中有效的 TTLock 开放平台配置；缺失时预约仍创建，但密码状态为 `FAILED`，可重发。
- 房间必须且仅有一条启用的 TTLock 单户门锁设备记录（`devices`，`platform=ttlock,type=unit`）。A102 为 `dev-36141641`（lockId 36141641）。
- `COMMAND_ACCEPTED`/`ACCEPTED` 仅表示 TTLock 接口受理并生成了离线密码，不证明锁端已同步；未知结果不自动重发。
- 离线密码按整点生效，预约时段必须整点对齐（如 10:00–11:00）。
- 未接入短信/订阅消息，密码默认在小程序预约页展示。
