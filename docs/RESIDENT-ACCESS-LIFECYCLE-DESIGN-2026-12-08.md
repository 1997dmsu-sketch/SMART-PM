# 入住资格、房门、大门、门锁密码与人脸：本轮设计

基线：`d1928eaad4d2a8a1049d3add865baf3e75a4174f`。本轮仅设计、代码及离线验证；未提交、部署、连接设备或验证现场通行。本地演示后台 `.data/` 不参加本模型，也不迁移或回填其测试房号。负责人本轮最新决定不做涂鸦线产品：本候选仅支持TTLock房门和海康大门；历史Tuya执行入口关闭，不将Tuya产品适配列为阻碍。

## 现有能力与改动影响

- `phoneLogin` 已通过微信服务端手机号接口注册／复用用户，本轮沿用，不增加开户码或注册即授予权限。
- `unlock` 已有 TTLock／Tuya 调用。旧授权只检查用户房产，需改为有效租期及服务端绑定，并在真正发出 mutation 前再验证一次。
- `doorCommand` 已有 request／claim／begin／report 和未知结果不重试。沿用状态机、relay鉴权和原claim，新增租期快照，不重置历史未知／已耗用命令。
- `getDevices` 必须与执行授权一致，公共大门不能因注册成功或 `houseId=public` 而自动列为已授权。
- 旧 `getLockKey` 导出离线钥匙后无法保证租期结束立即回收，本轮关闭这条住户钥匙导出路径。旧 `openTuyaLock` 不得绕过统一入口；账号级 inventory 必须受服务端管理员授权并去除 raw／lockData。
- 旧 `getTuyaDynamicPassword` 的独立临时密码、`addTuyaDevice` 的签名凭据链接、`syncDevices` 的固定设备写入及公开 `dbInit` 均关闭，避免绕过新资格模型导出凭据或覆写绑定。它们不执行初始化，不从环境读取或生成秘密。受控部署另需独立运维入口，本轮不提供生产初始化。
- 旧 `houseAdmin.bind/unbind` 以及管理后台 live 模式的直接 `users.houses` 写入关闭；不能把房产投影“解绑”误报为已撤销真实租约。demo 模式仍可维护演示数据；新资格必须调用 residentAccess 的确认／撤销／结束接口。
- 新增 `residentAccess` 资格／绑定管理、`lockCredentials` 门锁PIN管理、`residentFaceAccess` 租期人脸任务。账号登录密码接口不变。

## A：服务端权威记录

`tenancy_contracts` 是本轮技术资格事实，不生成可签署合同、不给法律生效结论。只有可信、启用的管理员可记录负责人已确认的 signed／checked_in、签署时间和证据引用；用户不能自报成功。

`resident_leases` 记录 userId、roomId、houseId、communityId、contractId／revision、qualification、status、validFrom、validTo、revision。时间为明确 UTC 毫秒区间 `[validFrom,validTo)`；自然日租期应由后续业务入口按已裁定的时区规则转换，不能猜测日末、租金、押金或法律生效时点。

`resident_access_heads` 按用户ID点读，保存有界 leaseIds 和 revision，避免事务内 collection query。`users.houses` 仅为兼容投影；它不能单独授权。确认／撤销租约同时更新投影、head和审计。多租约并存时不得撤销另一条仍有效的房屋资格。

`resident_device_bindings` 按真实设备文档ID点读：TTLock unit 关联真实 room／house；海康 main 关联真实 community。绑定包含 revision 和原平台目标快照；TTLock lockId、海康 relayKey／门号／型号变化使旧授权失效。人脸计划资料缺失只阻人脸，不阻已成立的远程开门资格。

公共策略 `authorizeAccess` 每次点读用户、设备、head、binding、租约、合同和房间；校验可信手机号注册事实、启用状态、同住户／房屋／小区与有效区间。不以 admin 角色绕过住户租期。不因人脸未上传拒绝合法远程开门。

授权快照含 user/device/room/house/community、lease/head/binding/contract revisions 与租期。request→claim→begin，以及PIN派发和人脸派发，均必须验证同一快照；更新后不能悄悄换到另一条租约。确认资格直接形成有效期内的权限，不另设住户开门申请。

## B：门锁开锁PIN

住户仅能对本人有效租期内的 unit 门锁操作 add/change/delete/list/getStatus。目标、租期、平台ID均从服务端获取，客户端只提供设备展示ID、请求ID及本人PIN／凭证ID。此功能与 accountLogin 的账号密码不同。

请求先在事务内保留幂等标记、版本和每设备未决槽，再复核资格、进入一次性执行阶段。外部调用不放在可自动重试的数据库事务内；平台写入后只记录真实回执。未知、超时或回执落盘失败不能自动重发，也不改记成功。

PIN不进入日志、公开DTO或明文数据库；确需暂存时采用本机配置的AEAD密钥封装，缺密钥即失败关闭，终态清除封装。设备PIN长度／字符约束是适配契约，需与实际锁型号核对，不借此变更账号密码政策。

TTLock gateway keyboardPwd 的增改删由显式配置的transport处理。撤权清理由可信管理员凭精确旧代outbox发起，允许在原租期已结束时删除原凭据；供应商明确受理并保存回执后才标记REVOKED。通用outbox仍为PENDING_EXTERNAL，不冒称其他人脸或未知效果已清理。Tuya不在本轮产品范围，输入保持拒绝。

## C：人脸与撤权闭环

一般住户人脸任务与历史102体验专用任务分离。prepare 的路径、身份、设备、租期和计划均由服务端确定；create验证本人同任务fileID及同意，worker在claim和begin复核资格。复用既有人脸登记客户端与计划核验逻辑，不新增绕过TLS的网络实现。

人脸有效期为同一租期起止，每日24小时；任务成功仅表示设备接口确认／待现场核验，不能等同于现场刷脸成功。缺已核验全天计划指纹或可信设备资料时不派发。

撤销／结束租约立即关闭新授权；到期即便清理调度尚未执行也由时间判断拒绝。`resident_access_outbox` 持久记录设备侧人脸／PIN清理待办，幂等处理，不以新增待办冒充已删除设备资料。设备离线或结果未知保持待核／未知，禁止回滚真实合同作为部署回退。

任何外部动作在资格最后复核和实际发送间仍存在分布式竞态窗口；本轮保证每个软件提交点的复核、租期内凭证及待清理事实，不承诺设备物理执行瞬间的跨系统原子性。该窗口及实际锁的有效期／删除能力须真机验证。

## 默认关闭与缺件

客户端 `allowDeviceOperations=false` 保持。服务端新执行开关缺失时关闭；未写入实际配置、不注入凭据、不启动worker、不运行真实云。

所需外部材料：真实房间／合同证据、设备绑定、租期及时区、TTLock网关能力与凭据、海康可信证书／型号／全天计划、CloudBase集合／索引／安全规则及SDK部署版本、调度执行身份和现场验收条件。人脸实际删除适配器仍未实现，不能仅凭清理记录宣称设备已撤权。

离线测试使用注入内存事务、平台替身及预载网络guard。源码有实现不代表已部署；替身成功不代表平台接受或现场开锁／人脸通行。
