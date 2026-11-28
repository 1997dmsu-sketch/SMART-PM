# 本机人工合成启动器：实施与自动化证据

本次为实施方交付，不是独立验收。固定起点/直接父提交为 `1480e1d709a29193a7b1f156e9eac1101d116dcb`；独立分支为 `feat/hk-face-readonly-manual-synthetic-2026-11-29`。实际执行日期为2026-11-29（Asia/Shanghai），未回填旧日期。

原1318项＋新增45项启动器/原生路径与故障检查＋18项协议副本绑定检查＋10项公共输出故障检查，实测 1391/1391 通过。两项源码副本负控各为1项、0通过、1失败、实际退出1，验证指定断言能捕获门禁移除，单独计数。verify-import仍退出1，不计为通过。

**8项负责人亲自操作的人工场景均未执行，人工观察PENDING，manualPass=false。** 自动测试没有操作真实manual表单，也没有代替负责人批准。实际CLI保持锁定；真实身份、TLS、设备、真实9人名单及F03FF8DA7299CE148“可见光已入库”均未验证，不作E1/E2放行。

## 环境与文件范围

本机Windows注册表ProductName=Windows 10 Home China，DisplayVersion=23H2，build=22631.6199（保留实际读取值）；Node v24.16.0；协调PowerShell 7.6.9；原生辅助程序使用Windows PowerShell Desktop 5.1.22621.6133，固定程序路径为 C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe。未安装/升级依赖、运行时，未绕过执行策略或提权。环境实读时间 2026-11-29T04:41:41.0889117+08:00。

仅修改2个既有源码：`admin-web/lib/face-readonly-windows-input.mjs`与`tools/hikvision-readonly-interactive/WindowsReadonlyInteractive.cs`。新增6个manual工具文件、3个测试文件和3个fixture文件，以及说明、用例卡、人工记录、此报告4份文档，共18个Git路径。旧CLI、SDK、策略、业务、原生receiver、旧报告/日志/引用等均不变；固定父对象的65个已选文件中，排除上述2个修改文件的63个逐字节保持。主工作树未移动或清理。

## 实现与门禁

manual-synthetic可见输入模式初始为空。只有负责人点击Load public synthetic card才加载固定公开13字段；manual分支不调用自动驱动、PerformClick、自动勾选/批准。合成卡固定synthetic-cli.invalid、9人、SYNTHFACE9，不是实机目标。C#提交前逐字段Ordinal比较；Node再以私有seed解析/规范化同一输入与六项独立expectation，拒绝变化、重复键、非法UTF8，审批前零返回字节。新factory保持WeakMap品牌、单次上下文和私有副本。

启动器不接收真实配置、动作/批准参数、helper/transport注入或环境变量解锁。先装独立deny守卫，再装固定假TLS/HTTPS，才打开新本地目录和输入。守卫拒绝socket/TCP、TLS、HTTP/HTTPS、HTTP2、DNS、UDP、fetch/WebSocket；函数身份变化或出站企图同步熔断。关闭假传输只恢复deny函数，无恢复真实网络入口。守卫自检使用无OS句柄的惰性接收者和数值测试地址，在任何底层调用前先检查deny函数身份；其有意拒绝计数不冒充实际发送。设备请求0。

新目录lease先确认fixed NTFS及无reparse父链并持有句柄，再相对held父句柄NtCreateFile(FILE_CREATE)原子创建并持有新根；ACL仅当前用户/SYSTEM，继承标志用于新候选文件。旧原生receiver的ACL/文件身份门禁不变。固定本地系统TEMP/PSModulePath及环境白名单，避免远程环境路径。新旧合成对象、junction及失败引用全部保留，不删除、不修改旧ACL。

证据目录内仅保存候选：candidate record的exitCode=null、runtimeExpectationMet=false、artifactSet=CANDIDATE_AWAITING_LEASE_EXIT。所有写入完成、lease关闭ACK且实际exit0后，不再访问case目录，仅最终stdout给出COMPLETE及候选SHA；外层真实进程退出才是最终权威。写/关闭错误压过runtime旧0，返回5/INCOMPLETE，不重写旧候选。stdout/stderr永久error监听和1秒写回调等待，固定错误码、同步throw/延迟EPIPE均非零，避免Node默认raw堆栈。

独立协议副本的18项只替换副本PS helper为capture/close stub；不复制C#、不显示Forms、不调用review。测试副本manifest核对原/副本模块、原helper/stub SHA。它证明Node绑定，不证明C#人工交互。45项集合含factory、独立守卫、隐藏synthetic-ui、原生目录/候选失败与CLI参数检查，不能将45项全部表述为Forms或人工用例。10项输出子进程只使用公开--card或非法参数，无capture/审批/传输。

## 实际命令、结果与保留失败

下表命令均由日志中的实际args生成；stdout/stderr与退出码先保存，再解析统计。默认Node测试隔离，worker相关行仅为离线单元/守卫测试；未启动真实worker领取任务、派发或设备操作。

| 工件阶段/命令标签 | 开始～结束（+08:00） | 实际退出码 | 实际计数 |
| --- | --- | --- | --- |
| focused-r4/manual-launcher-focused | 2026-11-29T05:14:37+08:00 ～ 2026-11-29T05:15:38+08:00 | 0 | 45/45，fail=0，skip=0 |
| binding-focused-r2/manual-binding-focused | 2026-11-29T05:14:37+08:00 ～ 2026-11-29T05:14:54+08:00 | 0 | 18/18，fail=0，skip=0 |
| output-focused-r2/manual-output-focused | 2026-11-29T05:17:29+08:00 ～ 2026-11-29T05:17:32+08:00 | 0 | 10/10，fail=0，skip=0 |
| regression-r2/admin-final | 2026-11-29T05:14:37+08:00 ～ 2026-11-29T05:15:32+08:00 | 0 | 918/918，fail=0，skip=0 |
| regression-r2/tenant-final | 2026-11-29T05:15:32+08:00 ～ 2026-11-29T05:15:32+08:00 | 0 | 6/6，fail=0，skip=0 |
| regression-r2/root-final | 2026-11-29T05:15:32+08:00 ～ 2026-11-29T05:15:58+08:00 | 0 | 297/297，fail=0，skip=0 |
| regression-r2/worker-final | 2026-11-29T05:15:58+08:00 ～ 2026-11-29T05:15:58+08:00 | 0 | 35/35，fail=0，skip=0 |
| regression-r2/worker-guard-selfcheck-final | 2026-11-29T05:15:58+08:00 ～ 2026-11-29T05:15:59+08:00 | 0 | 2/2，fail=0，skip=0 |
| regression-r2/check-miniprogram-final | 2026-11-29T05:15:59+08:00 ～ 2026-11-29T05:16:00+08:00 | 0 | 非测试检查 |
| regression-r2/checkin-face-static-final | 2026-11-29T05:16:00+08:00 ～ 2026-11-29T05:16:00+08:00 | 0 | 非测试检查 |
| regression-r2/verify-face-sources-final | 2026-11-29T05:16:00+08:00 ～ 2026-11-29T05:16:00+08:00 | 0 | 非测试检查 |
| regression-r2/verify-import-final | 2026-11-29T05:16:00+08:00 ～ 2026-11-29T05:16:01+08:00 | 1 | 非测试检查 |
| regression-r2/interactive-baseline | 2026-11-29T05:16:01+08:00 ～ 2026-11-29T05:16:51+08:00 | 0 | 60/60，fail=0，skip=0 |

实际命令（focused-r4/manual-launcher-focused）：

```powershell
node --test --test-reporter=tap admin-web/tests/face-readonly-manual-synthetic.test.mjs
```

实际命令（binding-focused-r2/manual-binding-focused）：

```powershell
node --test --test-reporter=tap admin-web/tests/face-readonly-manual-binding.test.mjs
```

实际命令（output-focused-r2/manual-output-focused）：

```powershell
node --test --test-reporter=tap admin-web/tests/face-readonly-manual-output.test.mjs
```

实际命令（regression-r2/admin-final）：

```powershell
node --test --test-reporter=tap admin-web/tests/auto-fill.test.mjs admin-web/tests/checkin-face-config.test.mjs admin-web/tests/checkin-face-worker.test.mjs admin-web/tests/face-access-plan.test.mjs admin-web/tests/face-enroll-cli.test.mjs admin-web/tests/face-enroll-powershell.test.mjs admin-web/tests/face-enrollment-command.test.mjs admin-web/tests/face-enrollment.test.mjs admin-web/tests/face-management-ui.test.mjs admin-web/tests/face-management.test.mjs admin-web/tests/face-readonly-host.test.mjs admin-web/tests/face-readonly-policy.test.mjs admin-web/tests/face-server.test.mjs admin-web/tests/face-ui.test.mjs admin-web/tests/hikvision-client.test.mjs admin-web/tests/layout-batches.test.mjs admin-web/tests/local-cloud-database.test.mjs admin-web/tests/property.test.mjs admin-web/tests/qishanyuan-test-data.test.mjs admin-web/tests/sdk-database-adapter.test.mjs admin-web/tests/server.test.mjs admin-web/tests/static-path.test.mjs admin-web/tests/tenant-password-accounts.test.mjs admin-web/tests/vr.test.mjs admin-web/tests/face-readonly-cli.test.mjs admin-web/tests/face-readonly-session.test.mjs admin-web/tests/face-readonly-local-bootstrap.test.mjs admin-web/tests/face-readonly-promise-observation.test.mjs admin-web/tests/face-readonly-windows-evidence.test.mjs admin-web/tests/face-readonly-windows-evidence-faults.test.mjs admin-web/tests/face-readonly-windows-input.test.mjs
```

实际命令（regression-r2/tenant-final）：

```powershell
node --require ./tests/support/d-network-guard.cjs --test --test-reporter=tap admin-web/tests/tenant-password-routes.test.mjs
```

实际命令（regression-r2/root-final）：

```powershell
node --require ./tests/support/d-network-guard.cjs --test --test-reporter=tap tests/account-login-api.test.cjs tests/account-login-cloud.test.cjs tests/account-login-pages.test.cjs tests/action-login-checkin-pages.test.cjs tests/action-login-gate.test.cjs tests/action-login-private-pages.test.cjs tests/action-login-public-pages.test.cjs tests/checkin-face-api.test.cjs tests/checkin-face-cloud-workflow.test.cjs tests/checkin-face-cross-module.test.cjs tests/checkin-face-pages.test.cjs tests/checkin-face-qa-gates.test.cjs tests/cloud-bootstrap.test.cjs tests/frontend.test.cjs tests/identity.test.cjs tests/layout.test.cjs tests/phone-login.test.cjs tests/public-houses.test.cjs tests/qishanyuan-pages.test.cjs tests/qishanyuan-test-preset.test.cjs tests/tenant-password-gates.test.cjs tests/wechat-modules.test.cjs tests/wxml.test.cjs
```

实际命令（regression-r2/worker-final）：

```powershell
node --require ./tools/checkin-face-worker/tests/network-guard.cjs --test --test-reporter=tap tools/checkin-face-worker/tests/rework-r05-r06.test.mjs tools/checkin-face-worker/tests/rework-r08-r09.test.mjs tools/checkin-face-worker/tests/sdk-resolution.test.mjs
```

实际命令（regression-r2/worker-guard-selfcheck-final）：

```powershell
node --require ./tools/checkin-face-worker/tests/network-guard.cjs --test --test-reporter=tap tools/checkin-face-worker/tests/network-guard-selfcheck.test.mjs
```

实际命令（regression-r2/check-miniprogram-final）：

```powershell
node scripts/check-miniprogram.mjs
```

实际命令（regression-r2/checkin-face-static-final）：

```powershell
node scripts/checkin-face-static-check.mjs
```

实际命令（regression-r2/verify-face-sources-final）：

```powershell
node scripts/verify-checkin-face-sources.mjs
```

实际命令（regression-r2/verify-import-final）：

```powershell
node scripts/verify-import.mjs
```

实际命令（regression-r2/interactive-baseline）：

```powershell
node --test --test-reporter=tap admin-web/tests/face-readonly-windows-interactive.test.mjs
```

首次focused为44/45、退出1：junction合成路径耗尽155长度预算，工厂在junction门禁前拒绝。只缩短新夹具J/T/R名称。第二轮focused-r2为26/45、退出1：更长phase目录与MANUAL_SYNTHETIC_RUN叶名触发相同长度门禁；只将新夹具叶名改R。focused-r3随后45/45通过，输出修复后的focused-r4同为45/45。生产155限制未放宽。所有失败原stdout/stderr、源码副本、退出码及新建对象保留。

公共输出定向首轮output-focused为9/10、退出1：测试路径正则把公开https://中的s:/误判为盘符。只为测试正则加词边界；最终output-focused-r2为10/10。focused-r4/binding-focused-r2/regression-r2与最后输出阶段的唯一已选文件差异是该测试断言，前者实际命令未加载此测试文件；全部生产及其他受测源码相同，各阶段内部before/after均不变。差异的完整SHA及唯一文本变更由regression-verification.json记录/校验，未声称各阶段63个快照全都相同。

最早regression为1318项全通过、binding-focused为18/18，均保留；最终选择输出修复后的regression-r2和binding-focused-r2。verify-import基线继续报actual aaaca9a93deaf1a608f958a2c44301ee117baec0a66d7977c619d827892662c6 / expected ca3664cc370f406d81b3d260e643ac226b52d2322ca8df6346b6476796bf6fc8；没有读取或改写本地配置来凑通过。历史首次33/34、38/39、辅助核验及其他既有失败保持原记录，不改记。

负控1：仅在副本去掉Node manual seed比较，input-password变更材料错误返回；原metadata/hash检查通过，指定拒绝断言失败，reviewCalls=0、外层deny=0。负控2：仅在副本让已关闭fake错误报告ready，指定closedReady=false断言失败；直接探测仍被deny拦截、fake HTTP/TLS=0、外层deny=0。每处固定替换计数=1，plan记录原/变异SHA，原worktree源码hash与全树metadata前后不变。协调脚本exit0只表示观测到两项预期失败，两个受测进程真实exit1。

## 源码哈希与工件

63个已选受测源码每阶段前后SHA及原字节副本均保存在各phase的source-before.json/source-after.json/source/；63个父对象保护文件完整SHA在source-pre-edit.json与regression-verification.json。实际锁定CLI SHA-256为 a5f9d431e3cb9669a7174ad6d13ca3d58bb0c392db5aad8f356aff92533e539d。提交后将逐一核对81个选定Git index/commit blob与受测/文档原字节，结果存git-delivery/index-byte-verification.json及result.json。

下表为2个修改及12个新增源码。新增文件“测试前”取最后输出阶段快照；“测试后”为同阶段after/当前字节，二者一致。既有文件另列固定父SHA。

| Git路径 | 父对象SHA-256（新增为NEW） | 最后测试前＝后SHA-256 |
| --- | --- | --- |
| admin-web/lib/face-readonly-windows-input.mjs | 1ad5c7186ac0cf7441ed880dc01632e8aeab9c5f48d04797a5c30f19f4d73c87 | efc2ae813f219f43364ecc7c29686fcaa6550bb65e200884d12eeb269b4ba2a7 |
| tools/hikvision-readonly-interactive/WindowsReadonlyInteractive.cs | d214626bbb175b7794280354ace4684a4a4ecc8c72d28964b80d1cc4453a5e44 | 52adfc34986ca50ec69c2e457d8073748eaf2a1c9f41ec49ae7e09890d8497f9 |
| tools/hikvision-readonly-manual/Invoke-ManualLocalDirectory.ps1 | NEW | f9f27bd80d126e80f56f4c438090fd68b3465b7980ab726fd0d046e0c25fd67c |
| tools/hikvision-readonly-manual/manual-local-directory.mjs | NEW | 9d1129d4ab5a1dd3504b70deb6e2c59e6bed806b7c5e8fa20ae85251d4f1ef23 |
| tools/hikvision-readonly-manual/manual-network-guard.mjs | NEW | 9cbfdae2d458654fb10b93dd43ab50cb8d24a21e1feb600a336f6f7d3b052ed9 |
| tools/hikvision-readonly-manual/manual-synthetic-core.mjs | NEW | 2c9bf427fa103182333a92ee4685a8c262507cc8c744f58b2183fe44cffa4942 |
| tools/hikvision-readonly-manual/manual-synthetic.mjs | NEW | e84ce42658fd11c64b0c2bb06921e46ce46b88615a8fdf96d4340ccca6c8dc8a |
| tools/hikvision-readonly-manual/ManualLocalDirectory.cs | NEW | 521fcbe7d362786631b9e19eb9e1da98f54826227982b00e7b50462a3e1ef5d1 |
| admin-web/tests/face-readonly-manual-binding.test.mjs | NEW | ad64c40829be506a065ea85a08339d799906402c9cd8e657fc85e856b8e24bbe |
| admin-web/tests/face-readonly-manual-output.test.mjs | NEW | 9e0b4fca6eff107e36586a21bba4b0e4e02db5984252373dc239e9e17ebe5d7a |
| admin-web/tests/face-readonly-manual-synthetic.test.mjs | NEW | 8ef4bc85085e625a559e5decded13ec45c456aa9371347fc98a8d3bfbdce443e |
| admin-web/tests/fixtures/face-readonly-manual-binding-child.mjs | NEW | 06791a037608132e3d4b2adfbd3e216f067179d954bf434d6880a6ff9f9767f2 |
| admin-web/tests/fixtures/face-readonly-manual-synthetic-child.mjs | NEW | 5e759e3c9b88838d06011c5de8e6fa8530bbf83a5ffc8f36bb6646e3acb0f984 |
| admin-web/tests/fixtures/face-readonly-manual-synthetic-fixture.mjs | NEW | eacafceef7e55af99d0cda91f7470f2b1a5896202e5ecc6fba85ef3cb0fd2168 |

本机独立证据根目录名：`FACE-READONLY-MANUAL-SYNTHETIC-20261129T044140-dade7b89`，位于项目负责人本机 `D:\chatgpt\smart` 下，与仓库分离。以下均相对此证据根；不是云端附件，未伪造附件ID。原日志留本地，脱敏副本移除个人profile路径/SID；公开合成卡/合成证书字段是明确的非机密测试例外。private helper管道不采集为日志。其他机器需由负责人显式复制本机review-bundle-<commit前12位>.zip；交付后可按真实本机文件链接取件，包清单/结果含SHA及逐条CRC/SHA核验。

| 清单/结果相对工件 | 字节 | SHA-256 |
| --- | ---: | --- |
| source-pre-edit.json | 8706 | fb70d301c328e62b4912d760536c6db465b3070bf9be8aa9d4d642392f42b379 |
| regression-verification.json | 17088 | 5c448379f599057f05395f1fe2d9fd15d8a469af2b7fee42d836e09c0f3bbe69 |
| log-manifest.json | 239419 | 0c52ffef795ef12fc0092dba1e28cc146618134fdd2a93726693f4c388168539 |
| negative-controls/summary.json | 1901 | b016fe182eac0f42c7fd517afe4d4d03647826d6f50dfb30d970abec9480ae1a |
| focused-r4/source-before.json | 8167 | 267b683a59706a94fb7a9eeacb09657ad58576d4cf9299391d5014387f7279d8 |
| focused-r4/source-after.json | 8188 | ba107ba4ab973f39d9ddf760d5d16ce8c197f4b0457f0baf13f130a78249c1a5 |
| focused-r4/summary.json | 736 | 6acde798858f7b459aab27aceb762ce7d7a795f6cc3a5cc32b81067ca7d9c143 |
| binding-focused-r2/source-before.json | 8167 | 267b683a59706a94fb7a9eeacb09657ad58576d4cf9299391d5014387f7279d8 |
| binding-focused-r2/source-after.json | 8188 | 3881deac8bcfc2956c78af92b01b45a4e06d669886c1c819a2cbd0b000049044 |
| binding-focused-r2/summary.json | 741 | af9856c52a7dc971b6ad6f68b844a15cfdd54bed8daadbc9bd77a88cf3c9c506 |
| output-focused-r2/source-before.json | 8167 | 1dd555032a481e6db4f8eccd507bceab16f794eb3f34efe30ed8fc2686423030 |
| output-focused-r2/source-after.json | 8188 | 4c72728e0965bfbad59bd6bac702671ea3ec6b814ebc658a53b5486a434c87fb |
| output-focused-r2/summary.json | 738 | 8fcdc5146d543a1f99e39b40a93a4fdbb129040f36e2ce070d0925a8a7b0ea3d |
| regression-r2/source-before.json | 8167 | 267b683a59706a94fb7a9eeacb09657ad58576d4cf9299391d5014387f7279d8 |
| regression-r2/source-after.json | 8188 | 007c0342a9342eacb66e9b77d75d8b34b6fa4f0d8edd3688927298f6d418a636 |
| regression-r2/summary.json | 8188 | 1b3ef8fbb3f5a0bb19a45244d345cd094423ecab35fedcbc72dd1ec876408ea6 |

原始与脱敏日志完整清单为log-manifest.json（541个文件对，逐项bytes/SHA-256）；git交付日志及收尾辅助日志由delivery-log-manifest.json补列。下表列正式阶段/关键失败/负控的真实stdout与stderr；每个脱敏副本定位为原工件名后追加.redacted.log，完整脱敏bytes/SHA见清单，不用聊天粘贴原件。

| 原始相对工件 | 字节 | 原始SHA-256 |
| --- | ---: | --- |
| binding-focused-r2/manual-binding-focused.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| binding-focused-r2/manual-binding-focused.stdout.log | 4118 | 06ff9f368e3ecaf9ebf2d640c6e92e391df968723797fb4d7003ab4eb94cc486 |
| focused/manual-launcher-focused.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| focused/manual-launcher-focused.stdout.log | 16087 | 289773d364985dd7280a166400a449dc9fd4b96fbd47af74867dfb1eda20f0a9 |
| focused-r2/manual-launcher-focused.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| focused-r2/manual-launcher-focused.stdout.log | 85697 | 7e20db78f2b2fc93e824d35a1bdd51b4fd11fc449bdf3e2352c2cb7e06a858c9 |
| focused-r4/manual-launcher-focused.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| focused-r4/manual-launcher-focused.stdout.log | 11974 | 853ed408a884c65bf16b67b740e5e3ac611c3c62fa29154079fa21b749ae1780 |
| NC/N_7297e582939e/B/E/actual-stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| NC/N_7297e582939e/B/E/actual-stdout.log | 1289 | 132201ec1ddc5b5c0f36c048dd1bc0ffc786554df2accf5b5f6b8d5e4c8cdd49 |
| NC/N_7297e582939e/G/E/actual-stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| NC/N_7297e582939e/G/E/actual-stdout.log | 1313 | 7767ae26972141b7184be52856369d2104176c54b09ba24c86138ee3e52d4a5e |
| output-focused/manual-output-focused.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| output-focused/manual-output-focused.stdout.log | 2736 | 7ef618ac030d130ccc7bfde606236766c87496f78a9f7958508fc68a6febb80c |
| output-focused-r2/manual-output-focused.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| output-focused-r2/manual-output-focused.stdout.log | 1633 | 115f38da61cffedc3548881003d9989e54542b6d71443a5035c33e91052a11e7 |
| regression-r2/admin-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression-r2/admin-final.stdout.log | 215210 | defd951b07796d09c5fe2ca6524a7e2e5fe9bafcdc3b1fc4323d7cda98b2200c |
| regression-r2/check-miniprogram-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression-r2/check-miniprogram-final.stdout.log | 185 | 89535f0f900b0398830261e5ff0bddccdc309c859b94c34154d63f5a3994a2e0 |
| regression-r2/checkin-face-static-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression-r2/checkin-face-static-final.stdout.log | 73 | d3acf855ec25633177b8dfd2e04b93d122d66e0cdd7dc17fadde902208d790ad |
| regression-r2/interactive-baseline.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression-r2/interactive-baseline.stdout.log | 14991 | 93ece204ef65dbb9af93a07a9732820016efbd68676fe1f773199b757f17908e |
| regression-r2/root-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression-r2/root-final.stdout.log | 98296 | 805cb9657a99ae91f66f839e6b12bf7e3c877f838a7750d175f2a5b6993d0e80 |
| regression-r2/tenant-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression-r2/tenant-final.stdout.log | 1452 | 4bc8b2c4cab791404c06645ddbc883e0674e8ad65ecd9176679b6ce2e25508bf |
| regression-r2/verify-face-sources-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression-r2/verify-face-sources-final.stdout.log | 28289 | 8f870ecadb3604229733cc8d592e52c7aab89429f86327a888decc6b1b8ac5d3 |
| regression-r2/verify-import-final.stderr.log | 950 | eef6af1cd814fa9506f82acca1f15a2549e888a57c8eacdfc94694c547bc71d4 |
| regression-r2/verify-import-final.stdout.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression-r2/worker-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression-r2/worker-final.stdout.log | 17403 | 0aa016202465f69b455421b688cdcdf59a02ebdbc6cfb3dff1076c4205a8f799 |
| regression-r2/worker-guard-selfcheck-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression-r2/worker-guard-selfcheck-final.stdout.log | 500 | 41337b850243dda8a1b9276d9fe99514a9bfc102c396e399186cc8ac1b1c9580 |

## 人工记录、限制与下一步

人工用例卡与验证记录已新增，8项全部NOT_EXECUTED/PENDING。本次没有真人载入、粘贴、勾选、批准、拒绝、取消或等待自然超时的实录；隐藏合成驱动和协议stub不可替代。MC05未勾选/Enter与MC06撤回的视觉事实必须由本人分别陈述；runtime拒绝/取消不自动证明这些动作发生。

正常MC01预期36次假HTTP、0真实网络；其他case按卡检查零假HTTP，取消/超时非零是预期门禁，不能改为进程0。输入页240秒、确认页25秒；MC08必须自然超时，Esc/X不计。程序永不把PENDING提升为manualPass。

保留边界：守卫不是任意JavaScript/已缓存函数、原生代码、管理员/内核的通用沙箱；相同信任域及构造器/原型、不可变字符串擦除、非原子TOCTOU/lease释放后、异常杀进程和未知辅助退出等边界不扩大。SIGINT/SIGTERM终端中断未新增优雅取消适配，不据此声称有界正常收尾；应保留未知/不完整证据，不直接按已完成处理。

按照负责人“完成后继续自行复核和派发任务”，提交及远端核对后派发另一个代理只读复核本提交/证据，并安排人工用例准备核对；未授权代理代替本人操作。下一实际动作是负责人按卡逐项操作本机合成表单；通过后仍需独立复核再制定真实只读接入。实机CLI不解锁、不读真实凭据或照片、不连接设备、不改路由、不删除人员或开门、不运行E1/E2，全部证据保留。
