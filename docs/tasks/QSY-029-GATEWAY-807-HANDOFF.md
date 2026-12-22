# 栖山苑 0.2.9 住户人脸 Gateway · 807 本地交接

本卡更新旧上传卡和 residentFaceAccess README 的 worker 范围。云端仅完成源码及离线验证。未部署、未授权自动写设备，未证明刷脸开门。独立静态复审后已收紧目标筛选、写前复核、准入库选择和不明结果处置。不要启动旧 102 测试链路或远程开门程序。

## 先核准候选和环境

1. 本地 Codex 核对交接完整提交、干净隔离副本、版本、目标测试环境、当前部署与回滚锚点。保存旧函数版本、授权快照、配置和队列状态，排除其他消费者。不得覆盖未提交文件。核对小程序住户入口与 getDevices 的 canEnrollFace、residentFaceAccess 及其既有身份和租期依赖，分别编译和验证。仅在负责人批准的目标环境部署匹配版本，初始关闭派发。
2. 以服务端现行住户、本人同意、有效合同、807 房与大门绑定为准。只允许本人私有、不可被他人读取或覆盖的照片。核实对象所有权、保留和删除机制、设备侧生物信息授权及撤权流程。文件路径、JPEG 首尾和 200 KiB 检查不能证明本人或图片真实性。缺项停手。
3. 实读 Gateway 唯一在线注册、型号、门号、时区、固件、真正准入人脸库、读回字段和全天计划。历史 devIndex、门号和旧直连指纹不得代填。参考 Device Gateway API Guide V1.8.1 表 5-92～94、5-97、5-103、5-106、5-128/130 和 A.75、A.78/79。需确认该固件支持按员工号查建、人员权限与卡指纹数量读回、图片下发和按 FPID 查回、单人删除与进度查询。不能根据库名称猜测准入用途。
4. 需可信 HTTPS、主机名校验、叶证书绑定与 Digest。历史 HTTP 回环地址不能直接使用。若使用受控 TLS 代理，验证请求目标和 Digest 一致，禁重试、跳转、记录请求体或认证头。不关闭证书校验。确认网络与事务耗时在领取窗口内，不擅自放宽时限。

## 配置与开关

- devices 补齐 devIndex、registrationId、gatewayFaceLibType，与 resident_device_bindings、有效租期及本机快照一致。核实 resident_face_workers 对应 workerId 的 enabled、revision、独立 tokenHash、仅一台设备的 deviceIds、gatewayIndex。限制集合和函数权限，禁止客户端写任务、回执、授权和配置。
- resident_face_config/main 核对 enabled、revision、storageNamespace、taskTtlMs、claimTtlMs（上限 60000）。dispatchEnabled 控制登记，gatewayRemovalEnabled 单独控制清退。核查 resident_face_tasks 查询索引覆盖 status + gatewayIndex + device.deviceId 及 gatewayIndex + gatewayPerson + _id 分页。旧任务不重放，不迁移旧绑定。
- 独立受控主机 Node >=20，批准后在仓库根执行 npm ci --ignore-scripts --prefix tools/resident-face-access。真实依赖安装、CloudBase 调用身份与存储下载待本机验证。服务安全环境提供 RESIDENT_GATEWAY_USERNAME、RESIDENT_GATEWAY_PASSWORD、RESIDENT_FACE_WORKER_TOKEN、TENCENTCLOUD_SECRETID、TENCENTCLOUD_SECRETKEY。配置放仓库外，限制读取，不回传值、照片或请求体。
- 私有 JSON 核对 origin、certificatePath、envId、storageNamespace、workerId、deviceId、devIndex、registrationId、relayKey、bindingRevision、expectedModel、doorNo、planTemplateNo（字符串）、timeZoneOffsetMinutes、accessPlanFingerprint、faceLibType、pollMs（1000～300000 整数）。allowDeviceOperations 仅在授权期间为 true。privacyChecksConfirmed、libraryVerified 经独立核实后才能置 true。enrollmentEnabled 为布尔值，false 仍可能执行删除。

## 分段验收

在仓库根使用 node tools/resident-face-access/bin.mjs MODE --config ABSOLUTE_JSON_PATH，替换模式和绝对路径。禁止直接复制执行未核对的参数。

1. 另获只读许可后使用 --inspect-plan。核对目标与新 Gateway 全天计划指纹，按变更流程绑定云端和本机。不得从旧任务复制。
2. 807 本人授权后上传合规 JPEG，核对 prepare、私有上传、创建新任务、QUEUED 和任务归属。无资格、过期、错房间、他人对象应拒绝。若入口失败，记录脱敏错误和版本后停止。
3. **--run-once 按设备领取，非按房号。先清退再登记，一轮最多处理一项。** 试点必须隔离队列和写入来源，保证只有授权的 807 任务且无其他待清退人员，无法隔离则不运行。核对云端开关、设备写入与可能清退的授权。逐次授权后才运行。禁止复用旧 claim。核对建人、租期和全天计划、图片、读回、云端回执和客户端刷新。DEVICE_ENROLLMENT_CONFIRMED 仍需本人现场刷脸、观察通行和回锁，分开记录。
4. 仅以获批测试租期验到期、撤销、单人清退及现场拒绝。严禁撤销真实合同模拟测试。UNKNOWN_NO_RETRY、回执丢失、部分写入或清退不明均停手，按原员工号人工对账，不盲重试。REMOVAL_BINDING_BLOCKED 需找旧绑定，不得宣称已撤权。禁止清库。仅在单轮和撤权验证后另批 --serve 串行轮询，监测积压与失联。
5. 回退先停新增登记和派发，保全未决记录。仅在已授权且绑定无误时保留清退能力，否则停 worker 并由现场负责人逐项处置。核对设备残留后恢复已验证版本，不能只回退函数就认定设备已恢复。回传脱敏版本、各阶段时间、状态、错误码及现场结论，不发布正式版。
