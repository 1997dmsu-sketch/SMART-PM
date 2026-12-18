# 住户门锁开锁密码（与账号登录密码分开）

代码支持住户对自己当前有效租期内、服务端绑定的单户门锁增／改／删 PIN。手机号注册本身不授予本接口权限；不要求人脸上传；公共大门不进入本接口。

## 公开接口

云函数 `lockCredentials` 仅信任平台 `getWXContext()` 的 APPID／OPENID，点查 canonical identity 并匹配用户 wechatAppId；拒绝客户端 userId／houseId／leaseId、日期、供应商 ID 或凭据。

| action | 允许的业务字段 |
| --- | --- |
| add | deviceId、requestId、pin |
| change | deviceId、credentialId、revision、requestId、pin |
| delete | deviceId、credentialId、revision、requestId |
| list | deviceId |
| getStatus | commandId |
| revokeCredential（仅管理员） | outboxId、credentialId、revision、requestId |

`action` 也是必需字段。标识为1–128位字母／数字／下划线／连字符；revision为正整数。平台保留 userInfo/tcbContext 仅忽略、不作为身份依据。PIN 为6–10位数字。本功能只支持 TTLock 单户门锁。

命令响应仅 `{commandId,credentialId,revision,commandRevision,status,retryAllowed:false,physicalStateVerified:false,expiresAt}`。其中 revision 是凭据的版本（新增失败可为0），commandRevision 是命令状态机版本。列表仅返回 `{credentials:[{credentialId,revision,status,validFrom,validTo}],retryAllowed:false}`。凭据状态为 ACTIVE／REVOKED／REVOCATION_PENDING。

`COMMAND_ACCEPTED` 仅表示明确的供应商接口受理，不证明锁内 PIN 已生效或现场已开门。UNKNOWN_NO_RETRY 不自动重发；相同 requestId 返回已有状态，不再次调用供应商；不同内容复用相同 requestId 拒绝。每台设备一个未解决操作槽，UNKNOWN 阻断后续修改，留待外部核对。

## 默认关闭与配置

无任何默认凭据、设备 ID、密钥或启用种子。`resident_access_config/main` 必须显式具备 `enabled:true`、`passwordDispatchEnabled:true`、正整数 revision、`passwordContracts.ttlock:'ttlock-keyboardpwd-v3-gateway-v1'`。命令TTL为 passwordCommandTtlMs（技术默认30000ms，允许1000–60000ms），始终受租期上界裁剪。该配置不是修改设备的授权记录；本轮未创建或开启。

住户改密频率限制：`passwordRateLimitMax`（默认 5，允许 1–60）、`passwordRateLimitWindowMs`（默认 600000ms 即 10 分钟，允许 60000–86400000ms）。按「每住户 × 每绑定门锁」固定窗口计数，键为 `lock_credential_rate/rate_<hash(userId\0deviceDocId)>`，在 prepare 事务内与命令创建同原子。新命令（add/change/delete）无论最终成功/被拒/未知都在准备期计一次；幂等重放不重复计次；时钟回退不重置窗口（不会绕过限制，仅可能保守延长），真实时间越过 `windowStart+windowMs` 自动恢复；并发跨实例由事务提交隔离保证。超限返回 `PASSWORD_RATE_LIMIT`，不产生命令/审计/设备调用。既有计数行必须与当前身份/绑定一致且 windowStart/count 为合法非负整数，异常行在重置/写入前拒绝并返回 `RATE_STATE_INVALID`（fail-closed）。限流配置仅在改密路径（cleanup=false）校验；`gate(..., cleanup=true)` 不读取/不校验限流字段，独立撤权流程不受无效限流配置影响。撤权（revokeCredential/cleanup）不计频、不受限。

默认入口的 TTLock 写传输只接受显式「第二账号 · keyboardPwd 写」凭据命名空间 `TTLOCK_SECONDARY_KEYBOARDPWD_CLIENT_ID`、`TTLOCK_SECONDARY_KEYBOARDPWD_ACCESS_TOKEN`；与只读 listTtlockLocks 使用的 sys_config `ttlock_secondary_client_id/client_secret/username/password_md5/token` 完全隔离——配置了只读账号绝不等于可写；不读取、也不回落通用/第一账号（`TTLOCK_CLIENT_ID`/`TTLOCK_ACCESS_TOKEN`）。在未确证第二账号 `keyboardPwd` 写能力并显式配置前，`runtimeProviders` 返回空，生产改密在 `gate()` 报 `PROVIDER_CONFIGURATION_REQUIRED` 保持不可用；只读拉锁独立。撤权不受频控预算限制，但仍需要有效的独立写配置和撤权授权。不重用账号登录密码，不将 token 放入小程序、数据库命令、日志或响应。本实现不自动获取或刷新 OAuth token，不失败后自动重试。认证生命周期及实际权限由部署负责人配置核实。

必须配置 `LOCK_CREDENTIALS_AEAD_KEY_BASE64`，为32字节随机主密钥的规范Base64；代码没有回退密钥。这里只声明环境变量名，未读取真实环境或生成／注入部署密钥。密钥遗失或轮换未迁移时失败关闭，不恢复旧命令。

负责人已明确不做涂鸦产品线；本轮没有 Tuya 密码适配器或可启用的生产分支。对 Tuya 设备的操作和列表请求失败关闭，即使注入同名适配器也不能启用。Tuya 不列为本功能缺件或验收阻断。

## 事务、安全与边界

- `residentAccess` 的同字节 policy 作为本函数内部 `lib/access-policy.js` 随包部署，不依赖兄弟函数相对导入。租期以UTC毫秒 `[validFrom,validTo)` 精确判断，逐次读取用户、房屋、合同、租期head和设备绑定。
- prepare和execute事务使用点读写；授权、命令、idempotency marker、设备操作槽及审计同事务。provider执行前再次读取配置／用户／完整授权快照，并在异步读取／认证准备后检查新鲜时钟。无需管理员额外审批，但不能省略有效服务端资格。
- PIN仅存于内存及短时AES-256-GCM密文命令信封；使用 commandId 作AAD，防止跨命令替换。幂等摘要为带密钥HMAC，不存可离线穷举的裸PIN哈希。公开列表／审计不含PIN或供应商凭据。所有已持久化终态均移除信封；DB不可用时无法保证立即清除，必须按保留的EXECUTING记录及TTL核对，不能宣称已完成清理。
- 设备变更不可能与数据库撤权原子提交。最终发送前的新鲜复核限制窗口；已在途调用可能仍被设备受理。若受理后资格已变，凭据写为 REVOCATION_PENDING，并生成持久的PENDING_EXTERNAL撤销事项，不谎报设备已撤权。结果未知生成PENDING_EXTERNAL核对事项；未知新增可能还没有可用供应商凭据ID，需要外部查询核对，不能靠重新新增解决。
- 真实设备受理后最终数据库提交失败，返回 UNKNOWN_NO_RETRY／persistenceVerified:false；已保留的EXECUTING槽禁止重放。后续应人工/受控外部核对，不自动恢复或清理旧槽。
- 住户租期到期／撤销后，住户管理接口立即拒绝，包括删除。管理员可通过 `revokeCredential` 对一个已知旧代凭据执行受控清理，无需有效租期；必须单独显式启用 `passwordCleanupDispatchEnabled:true`，与普通密码派发开关独立。该操作不需要PIN密文主密钥，不接收PIN或目标地址。
- 清理只接受 `resident-access-revocation` 的 userId／leaseId／revokedGrantRevision，或 `resident-device-revocation` 的 deviceDocId／revokedBindingRevision，与凭据不可变grant／旧目标快照精确匹配。旧outbox不能删除续租后新代凭据；设备已重绑定时仍用凭据保存的旧lockId／providerCredentialId，绝不从当前设备推断清理目标。发出前再次点读管理员、outbox、凭据代次和开关；未知操作槽不能重置或重试。
- 只有供应商明确受理删除且最终事务保存了清理回执，才把该凭据标为REVOKED。回执仅证明这一项接口事实，physicalStateVerified仍false；通用outbox仍保持PENDING_EXTERNAL，避免把一个密码删除当成全部密码／人脸／未知效果已清理。没有批量枚举、后台定时器或实际设备执行记录；本轮只验证注入的合成传输，外部真机撤权仍待验收。

## 离线验证与外部缺件

定向命令（沙箱内以进程内直跑，`--test` 隔离模式受 `spawn EPERM` 限制）：`node --require ./tests/support/d-network-guard.cjs tests/lock-credentials.test.cjs`（34 项）与 `node --require ./tests/support/d-network-guard.cjs tests/lock-credentials-rate-limit.test.cjs`（频控、异常计数、并发、撤权与第二账号保护）。测试使用合成账号／密钥、memory store及注入的假传输，不加载真实云SDK、不访问设备。

待负责人提供并另案验收：TTLock网关可达、实际锁支持远程PIN增改删及有效期、token范围／续期、云端规则与索引、保密密钥管理、未知结果核对和撤权事项的受控外部处理、现场密码生效／删除结果。没有凭据与真机时只交代码／离线结果，不标端到端通过。
