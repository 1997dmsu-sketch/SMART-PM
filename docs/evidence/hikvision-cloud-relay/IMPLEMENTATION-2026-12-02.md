# 海康大门云接入离线候选

日期：2026-12-02，Asia/Shanghai。基于3147eae544ff6047f6ee681bcc1d269dbacd8608及原设备适配工作树的60份公开草稿文件，原字节复制到独立分支`feat/hikvision-cloud-relay-2026-12-02`；原工作树和全部旧证据不动。

## 实现范围

- 新增独立`doorCommand`云函数，可信微信身份只从实际SDK上下文取得；独立relay凭据只允许其登记设备。命令、配置、relay集合与人脸链路分开，不复用人脸token或102命名空间。
- `request/getStatus`直达该函数；`claim/begin/report`供独立执行端调用。事务去重、单设备未决槽、CAS及原TTL约束；begin重核用户、配置、relay和设备绑定。默认配置缺失或两个开关不是实际true均拒绝。
- 独立单次worker贯穿权威BEGIN信封、原8字段不可变快照、既有受控adapter和Hikvision普通open provider。每次使用新provider；首设备调用前排他写入并同步永久SEND_STARTED；结果未知不回队、不重开，重启只补报原结果。
- 实际CLI默认LOCKED。只有显式单次执行参数齐全后才读取私密配置/环境、构造SDK和provider；本轮没有以这些参数运行真实配置。
- 客户端保留唯一`unlockDevice`入口及现有总开关、身份、防重复和确认保护。只按服务器DTO的实际platform路由；TTLock/Tuya仍走原接口。状态查询同登录代际，页面离开或换号即停止后续查询，12秒观察截止不改变云端真值。
- 排队/执行/未知与设备接受分别展示，均不声称物理门锁已打开。平台记录仍按本人、miniprogram来源和remote方法过滤。

## 已有保护保持

`allowDeviceOperations`保持false；没有启用真实派发、注入凭据、部署新云函数、建立实际设备绑定、修改路由/安全组、连接设备或开门。CloudBase现有业务、人脸登记、TTLock及Tuya执行通道未迁移。

用户已确认电脑在异地，本轮没有访问本机同名私网地址。2026-12-02本机已有认证通道的实际只读查询确认：`devices`中`houseId="public" AND platform="hikvision"`匹配0条；这是明确条件内的结果，不推断所有环境没有设备。真实大门deviceId/relay归属仍需建立并核对，不能用人脸deviceKey或显示名称代替。

## 验证类型与边界

本轮新增离线测试覆盖云端状态机、受控worker、journal故障/恢复、真实服务到实际adapter/provider的合成组合，以及客户端状态与登录生命周期。具体命令、计数、首次失败、日志、退出码和源码前后哈希保存在本机独立证据目录，按实际结果填报，不在本实现说明预填总数。

组合验证的CloudBase数据库/传输和设备请求均为假实现；目录fsync在Windows正控中显式模拟、journal文件为新建真实合成文件。不能扩大为真实SDK、TLS、Linux崩溃持久性或实机验收。CLI默认锁定的合成验证不等于真实凭据入口已经通过。

云端唯一性为事务外有界查、事务内点读，部署前必须按README建立并核对唯一索引，不能声称并发插入/跨系统TOCTOU原子解决。BEGIN之后、HTTP之前仍不存在与设备或管理员配置的跨系统原子事务。设备ACK只是COMMAND_ACCEPTED，未知结果的设备槽保留，不自动核销。

## 下一阶段缺件

1. 现场常驻VPN网关及可到达门禁LAN的回程。现有G5TS的IPsec/NAT-T、LAN路由及恢复能力尚未确认；ECS不能替代现场网关。
2. 唯一真实海康大门记录与独立relay登记；确认现有用户通行权限、绑定revision和配置revision，不创建演示房屋或放宽权限。
3. 通过本机/服务器受控入口注入独立relay身份和设备连接材料；不从聊天、旧日志或人脸worker取凭据，不写云端设备地址/密码/证书。
4. 云函数部署、索引验证、新ECS上的Linux原生journal/运行验证，以及明确授权下的只读连通与身份核验。保持普通open实际执行关闭，开门测试须另有现场许可。

新接口和配置结构详见`cloudfunctions/doorCommand/README.md`与`tools/door-command-worker/README.md`。本文件不作E1/E2或上线放行。
