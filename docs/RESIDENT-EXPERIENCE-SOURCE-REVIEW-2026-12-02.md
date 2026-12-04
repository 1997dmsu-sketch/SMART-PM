# 七项需求草稿的来源审阅与修复边界

日期：2026-12-02（Asia/Shanghai）。本记录只说明源码登记的依据，不是部署、上线或真实服务验收。

## 固定来源

- 基础提交：`3147eae544ff6047f6ee681bcc1d269dbacd8608`。
- 原分支：`feat/miniprogram-resident-experience-2026-12-01`；本轮在独立修复副本上工作，未提交或推送。
- 用户上传的原始草稿 ZIP：198190 字节，SHA-256 `7b3e997c9a6ae6ef5416e106744b38fb212f2ebe7959dff3dbf52a55b9d39dc1`。
- 原包 30 份草稿与固定提交叠加后，原测试快照覆盖的 228 份文件字节数及 SHA-256 全部吻合；没有用旧 HEAD 代替草稿。原包和原始失败证据保持原字节。

## 来源职责

1. `docs/backend-provenance.json` 的上游原始哈希不改。getDevices、unlock、unlockRecords 保持由 `docs/backend-changes.json` 记录审阅后的覆盖值及原因，不迁入新清单。
2. 新文件与既有体验链路修改由 `docs/checkin-face-experience-source-hashes.json` 登记。所有新增登记沿用 `baselineSha256:null` 的既有含义，不伪造上游原件哈希。
3. 新增 familyService 的完整部署源目录（index、service、ocr、package、README），家庭页面四文件，社区地图配置/工具，布局工具、页面 JS/WXML/WXSS、新测试和检查器均纳入明确范围。共享 API 所需的本地 demo 模块也登记，登记不表示调用或注入演示数据。
4. `verify-checkin-face-sources.mjs` 检查新清单哈希、familyService 目录完整性和相对导入闭包；原 `verify-import.mjs` 继续承担旧来源、依赖加载及资源校验，二者不互相代替。独立的只读旧来源比对不冒称完整 verify-import 通过。

## 已逐项审阅的改动

| 范围 | 来源变化及核对事项 |
|---|---|
| home / life / layout / community-map | 固定公开园区地图，胶囊布局按实际像素预留，多列布局；不读取用户定位。原公开来源说明移入 COMMUNITY-MAP-SOURCE.md，不豁免生产源码中的 URL。 |
| getDevices | 继续由服务端微信身份和既有 users.houses 筛选设备，房号从唯一 rooms 记录读取；显示资料不新授权限，不以 deviceKey 代替 deviceId。 |
| unlock / unlockRecords / API / unlock页 | source、method、结果由服务端写入；仅有明确 HTTP/平台成功回执才能记录接受。投递或响应未确认保留 success:null/result_unknown，前端不压成成功或失败。后续审计失败不覆盖已确认接受，勿重复操作提示保留。 |
| familyService / API / family页 | prepare 由服务端签发申请、命名空间、精确正反面路径和到期事实；客户端按同一登录代际、申请和路径绑定上传/提交，服务端再核归属。平台保留字段不作为身份来源。房屋显示及指纹覆盖现行后台 schema。材料审核不写门禁权限。 |
| 静态检查及测试 | 身份证遮罩仅在已审 input 上精确认可；真实密码、同一行其他秘密及 URL 仍失败。旧家庭占位测试改为真实接口模拟；新增服务到 API 的合成贯通与来源闭包负控。 |

## 不扩大结论

- 真实 CloudBase、存储 ACL、OCR/IAM/索引、微信编译与视觉、设备和物理开门未验证；allowDeviceOperations=false 保持。
- 旧通通锁/涂鸦的真实协议与签名、首个 users 记录选择的旧权限模型未在本轮重构或实测；显式成功回执检查不等于真实平台接通。
- 注册、材料审核、房屋授权和门禁授权保持分开；不新增支付或押金入口，不初始化演示数据库。
- A 台账仍待真实目标基线；MSG-01 仍缺实际报错；FAM 部署证据仍未知。
- 本轮测试结果、运行时差异和可交付工件记录在独立修复证据目录。NO-GO 以及上传、部署、发布、真实云、支付和设备冻结保持。
