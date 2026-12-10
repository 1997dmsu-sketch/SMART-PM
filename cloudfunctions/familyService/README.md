# 家庭成员资料审核

本入口只受理家庭成员资料，不创建微信账号、不写 `users.houses`、不改变门锁授权，也不调用门禁设备。

## 接口

- `list`：返回本人 `rooms`、脱敏 `members`、`uploadConfigured`、`reviewConfigured`。
- `prepare { houseId }`：仅接受当前用户 `users.houses` 中唯一匹配 `rooms` 的房屋；返回 `applicationId`、毫秒时间戳 `expiresAt`、服务端配置的 `storageNamespace`、`frontCloudPath`、`backCloudPath`。路径严格为 `family-id/<64位owner哈希>/<32位applicationId>/front.jpg` 和对应 `back.jpg`；有效期为签发后 30 分钟。owner 只由服务端 `getWXContext()` 的 APPID/OPENID 计算。
- `submit { applicationId, name, relationship, idNumber, frontFileID, backFileID, consent:true }`：一次提交；同一申请完成后重复提交返回既有结果，不重新识别或创建成员。客户端不得传审批、归属或 OCR 结果。

小程序调用顺序为 `prepareFamilyUpload({houseId})` → 两次 `uploadFamilyDocument({applicationId,side,filePath,cloudPath})`（`side` 分别为 `front`、`back`）→ `submitFamily(...)`。API 在内存中绑定本次登录代际、房屋、申请、精确正反面路径、可信 namespace 与期限；不接受调用方自报 namespace，也不从 `cloudEnv` 猜存储 namespace。上传返回值必须逐字等于 `cloud://<prepare下发的storageNamespace>/<对应side的cloudPath>`，只有同一申请在本次登录中实际上传成功的各自两面文件才能提交。前后路径、申请、namespace 或期限不符均失败关闭。登录、注销、换号及服务端明确返回 `AUTH_REQUIRED` 会使旧申请失效，迟到回包不会恢复旧账号申请或注销新账号。页面到期后清除两面引用，用户重新选择时重新申请；期限与房屋归属仍由服务端事务复核。

真机平台注入的 `userInfo`、`tcbContext` 保留字段仅忽略，不能提供身份或房屋权限；其余字段继续按动作白名单拒绝。房屋显示兼容后台实际的 `name/community/buildingName/floorName/roomNo` 与既有字段；提交快照同时绑定这些字段、对应项目/楼栋/楼层 ID 与地址，变更后旧申请被拒绝。

`family_applications`、`family_members` 必须预建并设为仅云函数可读写，禁止小程序直读证件引用。索引：`family_members(owner)`。云存储必须使用认证用户私有读写规则（上传者归属约束），不能开放匿名读写或允许其他用户覆盖对象；客户端只上传服务端本次签发的路径。本提交没有修改线上规则、创建集合或运行初始化。

## 部署配置与边界

- `FAMILY_STORAGE_NAMESPACE`：精确的 `cloud://` 文件 namespace；缺失时拒绝 `prepare`，不猜环境或 bucket。
- `FAMILY_OCR_ENABLED=true`：明确开启自动识别；默认关闭。函数角色须已有 `ocr:IDCardOCR` 调用能力及 OCR 服务额度，不能用前端密钥。
- OCR 适配仅使用云函数现有短期角色注入的 `TENCENTCLOUD_SECRETID`、`TENCENTCLOUD_SECRETKEY`、`TENCENTCLOUD_SESSIONTOKEN`，仅进程内存使用，不接受客户端凭据，不生成新密钥。
- 官方单产品 SDK 固定声明 `tencentcloud-sdk-nodejs-ocr@4.1.353`（2026-12-01 公开 registry 元数据确认），仅在服务端需要时加载；本轮未安装、未调用真实 OCR。
- 未启用、依赖加载或构造失败、识别或图片下载失败一律 `pending_review`，不能因已上传两张图片记为通过。
- 自动通过要求人像面 `Name/IdNum` 与填写值严格一致、证号格式/校验位/出生日期合法、国徽面有签发机关和当前有效日期，两面 OCR 质量信息完整且无告警。国徽面没有姓名/证号，不能声称双面均有这两个字段。身份证 OCR 不等于公安实名核验、亲属关系核验或真人验证。
- 图片下载有上限及超时，识别使用下载到内存的字节；存储摘要和长度供后续人工复核。原始证件号不落库、不回传列表，图片引用仅保留于服务端集合，列表不含引用或 OCR 原文。
- 提交前后在事务中重核同一用户房屋授权及房屋快照；处理期间撤权/变化会拒绝完成，保留处理中申请供核查，无自动重发/清理。客户端必须刷新后重新申请，不能把未知结果当作成功。

## 官方资料

- [身份证识别参数与 FRONT/BACK 字段](https://cloud.tencent.com/document/api/866/33524)
- [官方 Node SDK 单产品包及 Client 用法](https://github.com/TencentCloud/tencentcloud-sdk-nodejs/blob/master/README.md)

本轮证据仅来自合成输入、内存数据库、假下载器及假 OCR；真实 OCR、云角色/存储规则和真人材料均未验证。

离线回归（预载原 D 网络守卫）：

```sh
node --require ./tests/support/d-network-guard.cjs --test tests/family-service.test.cjs tests/family-api-integration.test.cjs
```

联调正控使用真实 `createMain.prepare` 与真实小程序 API，将模拟上传的两面合成字节放入内存对象存储，再由真实 `submit` 下载同一字节交给假 OCR；负控覆盖精确路径/namespace/正反面归属、申请及登录到期、换号迟到回包、后台房屋快照变化与页面入口。
