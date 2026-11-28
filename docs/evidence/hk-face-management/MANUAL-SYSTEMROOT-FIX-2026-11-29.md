# 人工合成宿主SystemRoot最小修复与合成补证

本次为实施方交付，不是独立验收。独立修复分支`fix/hk-face-manual-systemroot-2026-11-29`，固定直接父`5afe7666eafd85e8d9b99a08f69de55a0c37c4ca`。其全部18路径、报告、原始/脱敏日志、4623条目脱敏包及新旧对象/引用均保留。父提交的1318＋73＝1391项证据独立复核通过；代码独立复核发现P2-MANUAL-SYSTEMROOT，本轮仅处理这一项，未重写原结论。

P2机制：manual分支由继承SystemRoot拼成PowerShell程序及TEMP/PSModulePath，映射盘形状输入可能在系统加载阶段经SMB访问，Node守卫和证据base目录lease不覆盖该路径。原本机实际值C:\Windows，既有1391实测未触发该风险；没有进行真实映射盘或网络实验。

唯一生产变更：input.start的manual-synthetic选择固定C:\Windows，与local-directory现有固定宿主假设一致；其他private、interactive、synthetic-ui分支保持。新增1个测试文件和本报告，共3个Git路径。旧CLI、SDK、策略、ACL、业务配置、全部旧报告/日志不变。

新增5项：映射盘形状、UNC、空、缺失SystemRoot的manual输入，以及旧synthetic-ui继承行为对照。子进程先以本地固定环境启动，然后仅在内存污染环境；spawn在真实adapter导入前被拦截，比较实际exe/env和精确白名单键后抛WINDOWS_INPUT_START，不保留/调用原spawn。断言私有管道、无shell、captureCalls=1、reviewCalls=0、closed=true、processExit=null。这里null表示没有PowerShell进程，不冒充实际exit0。外层deny0，无Forms/审批/HTTP/设备。

实测日期2026-11-29，Asia/Shanghai；Windows build22631.6199，Node v24.16.0，协调PS7.6.9，原生旧回归使用已安装Windows PowerShell Desktop5.1.22621.6133（固定C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe）。未安装/升级/提权/绕过策略。

| 阶段 | 开始～结束(+08:00) | 实际退出码 | 实际计数 |
| --- | --- | --- | --- |
| focused/manual-systemroot | 2026-11-29T05:26:42+08:00 ～ 2026-11-29T05:26:44+08:00 | 0 | 5/5 fail=0 skip=0 |
| regression/admin-final | 2026-11-29T05:26:42+08:00 ～ 2026-11-29T05:27:30+08:00 | 0 | 918/918 fail=0 skip=0 |
| regression/tenant-final | 2026-11-29T05:27:30+08:00 ～ 2026-11-29T05:27:30+08:00 | 0 | 6/6 fail=0 skip=0 |
| regression/root-final | 2026-11-29T05:27:30+08:00 ～ 2026-11-29T05:27:56+08:00 | 0 | 297/297 fail=0 skip=0 |
| regression/worker-final | 2026-11-29T05:27:56+08:00 ～ 2026-11-29T05:27:57+08:00 | 0 | 35/35 fail=0 skip=0 |
| regression/worker-guard-selfcheck-final | 2026-11-29T05:27:57+08:00 ～ 2026-11-29T05:27:57+08:00 | 0 | 2/2 fail=0 skip=0 |
| regression/check-miniprogram-final | 2026-11-29T05:27:57+08:00 ～ 2026-11-29T05:27:58+08:00 | 0 | 非测试检查 |
| regression/checkin-face-static-final | 2026-11-29T05:27:58+08:00 ～ 2026-11-29T05:27:58+08:00 | 0 | 非测试检查 |
| regression/verify-face-sources-final | 2026-11-29T05:27:58+08:00 ～ 2026-11-29T05:27:58+08:00 | 0 | 非测试检查 |
| regression/verify-import-final | 2026-11-29T05:27:58+08:00 ～ 2026-11-29T05:27:59+08:00 | 1 | 非测试检查 |
| regression/interactive-baseline | 2026-11-29T05:27:59+08:00 ～ 2026-11-29T05:28:49+08:00 | 0 | 60/60 fail=0 skip=0 |
| regression/manual-launcher-focused | 2026-11-29T05:28:49+08:00 ～ 2026-11-29T05:29:35+08:00 | 0 | 45/45 fail=0 skip=0 |
| regression/manual-binding-focused | 2026-11-29T05:29:35+08:00 ～ 2026-11-29T05:29:44+08:00 | 0 | 18/18 fail=0 skip=0 |
| regression/manual-output-focused | 2026-11-29T05:29:44+08:00 ～ 2026-11-29T05:29:47+08:00 | 0 | 10/10 fail=0 skip=0 |

实测原1391项＋新增5项＝1396/1396通过；三项静态检查0。verify-import仍退出1，actual aaaca9a93deaf1a608f958a2c44301ee117baec0a66d7977c619d827892662c6 / expected ca3664cc370f406d81b3d260e643ac226b52d2322ca8df6346b6476796bf6fc8，保留基线失败，不计通过、不改配置。worker行仅离线单元/守卫检查，未启动真实worker。

旧源码负控只在独立副本换回直接父input原字节，单选mapped-drive SystemRoot。真实exit1、1项0通过1失败，指定断言“Manual helper executable must remain fixed and local”被触发；实际metadata为非固定exe，spawn被拦截一次，review0、外层deny0，无真实helper。原worktree源码hash不变。协调脚本0只表示正确观察到失败，不改写受测进程结果；副本、plan父/现SHA、真实日志保留。

实际命令（逐条真实args和时间亦存summary.json；默认测试隔离，先保存stdout/stderr/exit再解析）：

```powershell
node --test --test-reporter=tap admin-web/tests/face-readonly-manual-systemroot.test.mjs
```

```powershell
node --test --test-reporter=tap admin-web/tests/auto-fill.test.mjs admin-web/tests/checkin-face-config.test.mjs admin-web/tests/checkin-face-worker.test.mjs admin-web/tests/face-access-plan.test.mjs admin-web/tests/face-enroll-cli.test.mjs admin-web/tests/face-enroll-powershell.test.mjs admin-web/tests/face-enrollment-command.test.mjs admin-web/tests/face-enrollment.test.mjs admin-web/tests/face-management-ui.test.mjs admin-web/tests/face-management.test.mjs admin-web/tests/face-readonly-host.test.mjs admin-web/tests/face-readonly-policy.test.mjs admin-web/tests/face-server.test.mjs admin-web/tests/face-ui.test.mjs admin-web/tests/hikvision-client.test.mjs admin-web/tests/layout-batches.test.mjs admin-web/tests/local-cloud-database.test.mjs admin-web/tests/property.test.mjs admin-web/tests/qishanyuan-test-data.test.mjs admin-web/tests/sdk-database-adapter.test.mjs admin-web/tests/server.test.mjs admin-web/tests/static-path.test.mjs admin-web/tests/tenant-password-accounts.test.mjs admin-web/tests/vr.test.mjs admin-web/tests/face-readonly-cli.test.mjs admin-web/tests/face-readonly-session.test.mjs admin-web/tests/face-readonly-local-bootstrap.test.mjs admin-web/tests/face-readonly-promise-observation.test.mjs admin-web/tests/face-readonly-windows-evidence.test.mjs admin-web/tests/face-readonly-windows-evidence-faults.test.mjs admin-web/tests/face-readonly-windows-input.test.mjs
```

```powershell
node --require ./tests/support/d-network-guard.cjs --test --test-reporter=tap admin-web/tests/tenant-password-routes.test.mjs
```

```powershell
node --require ./tests/support/d-network-guard.cjs --test --test-reporter=tap tests/account-login-api.test.cjs tests/account-login-cloud.test.cjs tests/account-login-pages.test.cjs tests/action-login-checkin-pages.test.cjs tests/action-login-gate.test.cjs tests/action-login-private-pages.test.cjs tests/action-login-public-pages.test.cjs tests/checkin-face-api.test.cjs tests/checkin-face-cloud-workflow.test.cjs tests/checkin-face-cross-module.test.cjs tests/checkin-face-pages.test.cjs tests/checkin-face-qa-gates.test.cjs tests/cloud-bootstrap.test.cjs tests/frontend.test.cjs tests/identity.test.cjs tests/layout.test.cjs tests/phone-login.test.cjs tests/public-houses.test.cjs tests/qishanyuan-pages.test.cjs tests/qishanyuan-test-preset.test.cjs tests/tenant-password-gates.test.cjs tests/wechat-modules.test.cjs tests/wxml.test.cjs
```

```powershell
node --require ./tools/checkin-face-worker/tests/network-guard.cjs --test --test-reporter=tap tools/checkin-face-worker/tests/rework-r05-r06.test.mjs tools/checkin-face-worker/tests/rework-r08-r09.test.mjs tools/checkin-face-worker/tests/sdk-resolution.test.mjs
```

```powershell
node --require ./tools/checkin-face-worker/tests/network-guard.cjs --test --test-reporter=tap tools/checkin-face-worker/tests/network-guard-selfcheck.test.mjs
```

```powershell
node scripts/check-miniprogram.mjs
```

```powershell
node scripts/checkin-face-static-check.mjs
```

```powershell
node scripts/verify-checkin-face-sources.mjs
```

```powershell
node scripts/verify-import.mjs
```

```powershell
node --test --test-reporter=tap admin-web/tests/face-readonly-windows-interactive.test.mjs
```

```powershell
node --test --test-reporter=tap admin-web/tests/face-readonly-manual-synthetic.test.mjs
```

```powershell
node --test --test-reporter=tap admin-web/tests/face-readonly-manual-binding.test.mjs
```

```powershell
node --test --test-reporter=tap admin-web/tests/face-readonly-manual-output.test.mjs
```

负控在独立副本的命令：

```powershell
node --test --test-reporter=tap "--test-name-pattern=mapped-drive SystemRoot" admin-web/tests/face-readonly-manual-systemroot.test.mjs
```

64个受测源码在focused/regression前后全部相同，128个原字节副本逐项核对；80个父保护文件不变。提交后83个index/commit blob与受测/文档原字节核对，交付结果在git-delivery/index-byte-verification.json/result.json。锁定CLI SHA=a5f9d431e3cb9669a7174ad6d13ca3d58bb0c392db5aad8f356aff92533e539d。

| 路径 | 父SHA-256 | 测试前＝后SHA-256 |
| --- | --- | --- |
| admin-web/lib/face-readonly-windows-input.mjs | efc2ae813f219f43364ecc7c29686fcaa6550bb65e200884d12eeb269b4ba2a7 | de06ff2ab8c13a12323bb4b8e0040b547cfaa3067091bf710a9fc4a479d97e80 |
| admin-web/tests/face-readonly-manual-systemroot.test.mjs | NEW | bf570ed1d77107b8473743400d62b3141bb03b50f3455e28c24e802d89ba6142 |

证据相对根目录为`FACE-MANUAL-SYSTEMROOT-20261129T052417-f1562377`，位于本机D:\chatgpt\smart，与仓库分开。不是云可读附件；交付真实本机review-bundle-<commit前12位>.zip/链接，跨机需显式复制脱敏包。private helper管道不记录。原日志本机留存，脱敏名为原名追加.redacted.log；log-manifest列全部274对的定位/bytes/SHA，git及辅助收尾日志由delivery-log-manifest补列。

| 相对工件 | 字节 | SHA-256 |
| --- | ---: | --- |
| source-pre-edit.json | 10883 | 40fff969867eaf88f8f94c2d720ed51480b8325a7844ed50939163cd8a8c1389 |
| focused/source-before.json | 8299 | a9ce75c87f5bddb79c0a6c2e823d172089aec0475caaf2bfb2c27f0e3a73caff |
| focused/source-after.json | 8320 | 2dbd61f058e8ee066a217a8164434f43544e9d2544a5a314035b93ccb2a6411f |
| focused/summary.json | 587 | 61b71dca3cba697678eb98eea9d5cfb7f59abd3c2e9c7456a7a86456429d30c2 |
| regression/source-before.json | 8299 | a9ce75c87f5bddb79c0a6c2e823d172089aec0475caaf2bfb2c27f0e3a73caff |
| regression/source-after.json | 8320 | 264b2d2c45aa21d8759cad5633d699420796c427a1df46a15cc94a5b7eedda46 |
| regression/summary.json | 9319 | 4c6fb0bddf6478d46cdc72e7a7671b382dea00d41fdde7a520d4a1d66c5a4ef7 |
| negative-control/plan.json | 2401 | 11eae0c293d636578c229dc5689f79a7cdd1a730c7c9c4fd8c1a4b0eb854421e |
| negative-control/result.json | 650 | 927d293cfba4bec7cfd50d02d5bb61d8c397dacae4cd90db4d80a689a06e7328 |
| log-manifest.json | 125240 | 1fea0a94220b8c4849ab4fe4e418c6d32be85987b95a426a0b24a4e6da60a691 |
| regression-verification.json | 11880 | a0ba332405479c673af968c33d5fe65e3c69d606b4dc2f026c84699687c2d8cf |
| auxiliary-history.json | 365 | b0075f7724cf5e69dade6335e989d1e9d07352b39885926ac3f6697909618a06 |

| 原始日志相对工件 | 字节 | SHA-256 |
| --- | ---: | --- |
| focused/manual-systemroot.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| focused/manual-systemroot.stdout.log | 1391 | 1e06699ba6fbbce632806ab085e541dd311e3d773cfc396b7a962dad82caabef |
| negative-control/stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| negative-control/stdout.log | 1799 | 1761ba9569952b4a00526ec2151bfa490cdd78b87efa73a097fb322654e99ff0 |
| regression/admin-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/admin-final.stdout.log | 215158 | 57211c8b78f4dcccda069d9326adbc780cfe10eb7b4d8b5d8c61bb872b400c6c |
| regression/check-miniprogram-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/check-miniprogram-final.stdout.log | 185 | 89535f0f900b0398830261e5ff0bddccdc309c859b94c34154d63f5a3994a2e0 |
| regression/checkin-face-static-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/checkin-face-static-final.stdout.log | 73 | d3acf855ec25633177b8dfd2e04b93d122d66e0cdd7dc17fadde902208d790ad |
| regression/interactive-baseline.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/interactive-baseline.stdout.log | 14993 | 406bb58ad6015376c63c27e91609a15ce16af9e76186b8fc3d9bccdac4907011 |
| regression/manual-binding-focused.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/manual-binding-focused.stdout.log | 4112 | 1c577d2ebdf661d98e0aad09a17689eb2d9eeeb390d08b49b197b0482811ff23 |
| regression/manual-launcher-focused.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/manual-launcher-focused.stdout.log | 11972 | dcf40d20330e74cc7a4fb2736fc738ba20ef4c3b0633c8058e9180398ec18d19 |
| regression/manual-output-focused.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/manual-output-focused.stdout.log | 1632 | 237d8b9d9445cde26c5ad870b73b08967dfd58c8a1cb96731793c8f968286e24 |
| regression/root-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/root-final.stdout.log | 98302 | f77d9554b5217a7f373c49d1028ba433faf466d68a3a6013546fb9ebf74f97e4 |
| regression/tenant-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/tenant-final.stdout.log | 1451 | 34152eac42edab598ffef41da8fcda2c24291595302a963902d3debab1038b4b |
| regression/verify-face-sources-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/verify-face-sources-final.stdout.log | 28289 | 8f870ecadb3604229733cc8d592e52c7aab89429f86327a888decc6b1b8ac5d3 |
| regression/verify-import-final.stderr.log | 946 | aa90d2e882a83559f5ea9a4e5e95c77c2fa26fde7fc378fcf7126af0c7c4117a |
| regression/verify-import-final.stdout.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/worker-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/worker-final.stdout.log | 17405 | 862836cd924181e092fbb54d98f411f1cb9864e73b6b7f02b6cd6254e3c27559 |
| regression/worker-guard-selfcheck-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/worker-guard-selfcheck-final.stdout.log | 499 | b66545eade128f40c63d881e1bba79cc381b1a2284904041813eed9bedda5b22 |

辅助报告脚本首次写入工具调用在dispatch前发生SyntaxError，未启动进程/未写文件，无可报告进程退出码；原始响应只在当前工具转录，没有冒称独立stdout原件。auxiliary-history.json保存该边界。后续实际辅助进程日志与退出码另存。测试计数未因此改写。

8项人工仍NOT_EXECUTED/PENDING，manualPass=false，未启动可见manual表单，不能由自动化代本人载入/勾选/批准。父阶段44/45、26/45、输出9/10、历史33/34、38/39及辅助失败均保留。全部新旧对象、报告、日志、junction及引用不清理。

修复仅关闭受控manual模式的环境路径选择缺项，不证明系统目录抗管理员/内核篡改；固定C盘宿主不代表其他安装位置支持。旧同信任域、构造器/原型、不可变字符串、非原子TOCTOU/释放后、终端SIGINT/TERM及未知辅助退出边界保留。实际CLI锁定，不读真实凭据或照片、不连接设备、不改路由、不删除人员或开门、不运行E1/E2。按负责人授权提交推送核对后交未参与修改代理只读复核；下一步仅准备负责人亲自执行8项人工合成交互，不作真人、真实身份、TLS、实机或E1/E2放行。
