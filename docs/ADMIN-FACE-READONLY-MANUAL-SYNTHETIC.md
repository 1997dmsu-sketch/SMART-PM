# 本机人工合成专用启动器

固定起点为 `1480e1d709a29193a7b1f156e9eac1101d116dcb`。此工具只使用仓库中的公开合成卡和固定假传输，供负责人亲自操作可见表单。实际 `admin-web/face-readonly.mjs` 继续锁定；工具不读取旧连接配置、凭据环境变量、证书文件或照片，不连接设备，不启动 worker 或派发，不删除人员或开门，不运行 E1/E2。

## 固定入口

在本工作树根目录执行：

```powershell
node .\tools\hikvision-readonly-manual\manual-synthetic.mjs --card
node .\tools\hikvision-readonly-manual\manual-synthetic.mjs --case=MC01_APPROVE --evidence-root=<本轮尚不存在的新本地目录>
```

`--card` 只输出固定13字段的**公开合成材料**，不启动表单。正常运行仅接受白名单 case 和新的 evidence-root；没有账号、密码、目标地址、配置文件、helper、传输、批准动作、attest或环境变量解锁参数。case ID 是预期和标签，不能代替用户点击。

保存目录必须有现存父目录；原生目录辅助进程先核对 fixed NTFS 和无重解析父链，再原子创建仅当前用户与SYSTEM可访问的新目录，并持有父链/新目录句柄。映射盘、UNC、重解析父链、已存在目录、无法确认的路径均拒绝，不修改ACL以强行通过，不删除任何对象。

## 人工操作

输入窗口标题为 `SMART-PM MANUAL SYNTHETIC - INPUT`。开始时文本框为空、TLS选项未选，**不会自动载入卡或自动提交**。负责人点击 `Load public synthetic card` 才填入公开用例值；也可以按用例卡手动粘贴。密码应始终遮罩，输入不得使用真实设备材料。载入后提交值必须与固定合成卡逐字一致，否则在审批前停止。

确认窗口标题为 `SMART-PM MANUAL SYNTHETIC - CONFIRM`，显示合成目标 `SYNTHFACE9`、人数9等审阅字段和本轮引用；这不是实际人员 `F03FF8DA7299CE148` 或真实9人名单。批准按钮默认禁用，需负责人亲自勾选并点击；启动器不会调用真实人工窗口的自动驱动、勾选或批准。

每场景独立启动一次，使用新的目录、引用和上下文；不自动重试。输入自然超时240秒，手动输入模式的超时码为 `WINDOWS_INPUT_TIMEOUT`；Esc或关闭为取消，不能冒充该超时。确认自然超时25秒。具体步骤见[人工用例卡](./evidence/hk-face-management/MANUAL-SYNTHETIC-CASE-CARD-2026-11-29.md)。

## 零真实出站门禁

启动器先安装独立的TCP/socket、TLS、HTTP/HTTPS、HTTP2、DNS、UDP、fetch/WebSocket拒绝守卫，再安装唯一固定的假TLS/HTTPS传输，最后才打开目录和输入表单。安装状态逐项核对函数身份及失败/关闭状态，不以 `mode=offline` 或返回true的回调当作隔离证明。函数被替换、真实出站企图或失去目录lease会立即取消并停止后续流程。

守卫为单进程独占，没有restore入口；假传输关闭后只恢复拒绝函数，不能恢复真实网络。一次进程只能执行一次run。其保护范围是固定启动器及受信任依赖，不是任意JavaScript、原生代码、管理员/内核或已缓存网络函数的通用沙箱。

## 候选工件与真实退出

目录lease保持期间保存 `launch-ready.json`、`public-synthetic-card.json`、`candidate-public-output.json`、`source-version.json`、`candidate-runtime-exit.txt`、`candidate-run-result.json` 及原生runtime证据子目录。公开合成卡是唯一可以保存固定合成凭据/证书字段的明确例外；private helper pipe永不作为日志保存。

**磁盘工件全部是候选，不是最终通过标志。** 候选record的 `exitCode=null`、`runtimeExpectationMet=false`、`artifactSet=CANDIDATE_AWAITING_LEASE_EXIT`；原观测值另存 `candidateExitCode` 和 `candidateRuntimeExpectationMet`。候选runtime退出码0不能代替外层进程退出，也不能压过后续写入/关闭错误。

候选全部保存后，辅助进程释放目录句柄并返回关闭ACK/实际exit0；启动器此后不再访问该目录，只通过最终stdout返回 `artifactSet=COMPLETE` 与候选record的SHA。写入或关闭异常返回5、INCOMPLETE及固定停止结果，不重写/删除已留候选。调用方必须另行保存实际stdout、stderr、进程退出码，核对候选哈希和正常关闭；少一项即不完整。

人工记录的 `operatorObservation` 始终先为PENDING、`manualPass=false`。程序只能记录 `runtimeExpectationMet`，人工观察须由负责人在独立记录中补充。自动化测试使用单独代码入口与隐藏合成控件，明确标为automated-synthetic-test/NOT_APPLICABLE，不得计成人工通过。

## 记录与停止

每场景保存真实运行结果及人工陈述，见[人工验证记录](./evidence/hk-face-management/MANUAL-SYNTHETIC-OBSERVATIONS-2026-11-29.md)。未做的步骤标为NOT_EXECUTED，未收到人工观察的标为PENDING，不填PASS。拒绝/取消/超时场景的实际进程非零是预期门禁结果，不改写为进程0。

全部新旧对象、报告、日志、引用和失败均保留，不清理。原生证据接收器及既有只读策略/ACL门禁不放宽；有界失败不保证异常系统中辅助进程必已退出，未知退出不得补0。同信任域、非原子TOCTOU/句柄释放后和不可变字符串擦除等旧边界保留。本阶段不构成Windows身份认证、真实TLS、实机CLI、9人名单或目标真实人脸验收，不作E1/E2放行。
