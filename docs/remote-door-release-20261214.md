# SMART-PM 远程开门发布候选

版本为 `0.2.0-remote-door.20261214`，来源基线为 `9f90555161a898118cd6ffdf7559aefed7dd13d4`，发布分支为 `release/remote-door-20261214`。

本候选启用小程序的远程开门请求，沿用服务端可信微信身份、租约、合同、设备绑定和独立 relay 校验。设备列表由 `getDevices` 返回，海康大门使用 `doorCommand.request`，通通锁房门使用既有 `unlock`。用户确认后发起请求，界面只读观察回执，未确认结果继续显示待核查。

## 发布配置

| 字段 | 值 |
| --- | --- |
| mode | live |
| cloudEnv | cloud1-d6gs08jbb8aa7a138 |
| allowDeviceOperations | true |
| allowResidentFaceOperations | false |
| allowLockCredentialOperations | false |
| checkinFaceTestEntry | false |
| testPropertyPreset | false |

人脸和密码写入口通过独立开关控制。人脸开关同时覆盖历史测试申请、上传和提交路径。未配置独立开关的旧调用保留原有行为。

界面包含既有开门记录右对齐、广场圆形入口及响应式排布、文章详情、房源顶部胶囊避让和常见问题右对齐调整。

## 可重复构建

使用干净本地提交执行 `npm run release:remote-door`，对应 `python -X utf8 scripts/package-release.py --live --remote-door`。打包器先核对源码来源和运行配置，再对归档副本执行全部 root 测试、全部 admin 测试、小程序静态检查及归档安全测试。需要预载网络守卫的 admin 路由测试独立启动。

微信开发者工具对同一归档编译、预览和上传后，回执与最终包哈希保存在独立发布证据目录。

## 上线核验

云端 `door_command_config` 派发状态、relay 登记、现有 CVM 持续消费服务、当前 Gateway 设备映射和在线状态需通过受控登录核对。版本上线状态以微信公众平台的审核及发布结果为准。

离线回归验证软件行为。现场锁释放和回锁由独立现场验收记录确认。
