# 同一公开引用绑定输入窗口与Load/Submit事件：合成离线交付

本次为实施方交付，不是独立验收。固定起点与直接父提交：`8cf7a144b7ec89e6708b9d217e8026287aaaad44`；独立分支`feat/hk-face-input-window-events-2026-11-29`。执行日期2026-11-29，Asia/Shanghai；主工作树和其他工作树未移动、清理或切换。

实测原1396项＋新增52项＝**1448/1448**合成验证通过。两个独立源码副本负控各为1项0通过1失败、受测退出1，指定断言捕获门禁缺失，单独报告而不计入通过数。首轮聚焦49/52及原生启动超时保留，verify-import基线退出1未改记。

**本阶段未运行任何真实manual人工场景、未代负责人勾选/批准、未连接设备。** 隐藏合成控件的固定动作与协议stub均NOT_APPLICABLE/manualPass=false，不扩大为真人操作、真实身份、桌面可见、TLS、实机CLI或E1/E2放行。M1/M2原有48份文件、退出5/超时失败、用户原陈述和结构化纠正记录前后逐字节不变，未回填新trace或改PASS。

## 范围与实际环境

只修改3个既有源码：input适配器、WindowsReadonlyInteractive.cs、manual-synthetic-core.mjs；新增测试及child fixture2个、使用说明及本报告2个，共7个Git路径。固定父83个选定文件中，排除3个修改文件的80个原字节全部保持。SDK、业务、只读策略、ACL/原生receiver、实际CLI和旧测试文件不修改。

本机Windows registry build 22631.6199；Node v24.16.0；协调PowerShell 7.6.9；原生Windows PowerShell Desktop 5.1.22621.6133，程序固定为`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`。原生版本查询真实exit0，stdout/stderr/exit已留存；未安装/升级运行时或依赖、未提权、未绕过执行策略。

## 关联与隐私设计

新factory将私有合成seed与公开reference复制绑定，不新增调用方批准/传输参数。manual-synthetic-core给输入、原生证据接收器及确认视图传同一个内部生成reference；程序版本及失败fallback均为manual-synthetic-v2-input-events。输入标题和只读ref控件显示本轮引用，referenceDisplayed根据实际控件/标题计算，不是无条件true；该bool不证明文字像素可见或负责人已看见。

旧factory默认及旧wire协议保持。两种新增traced路径均固定本机C:\Windows及白名单子环境，避免重开已关闭的SystemRoot映射盘路径缺项；旧untraced synthetic-ui继承行为不扩大为新门禁验收。manual路径无自动驱动或action；隐藏synthetic-test路径只在代码级测试入口可用，真实CLI继续锁定，环境变量/ARGV不解锁。

Node只在新factory的capture pending期间接收私有trace平帧，校验精确字段/重复键、公开ref、实际spawn child PID、窗口所属PID、同一HWND/启动时间/session/thread、seq/FSM/单调耗时及frame预算。每次最多32事件、单帧4096字节、总65536字节。成功返回输入前必须同引用submit-accepted且input-closed；review再次核对引用。成功响应后同chunk晚帧及迟到错误也会持续压过旧成功，helper正常exit0不抵消缺闭窗事件。

事件仅含公开ref/枚举阶段/UTC和耗时、窗口/进程身份及visible/foreground/referenceDisplayed布尔；不记字段值、seed、证书、账号密码、SID、路径、命令行、私有nonce或异常原文。raw helper IPC包含输入材料但始终是私有管道，从不转储为日志；公开结果只保存白名单元数据。旧固定公开合成卡、fixture源代码是合成测试材料的明确例外，不是真实设备资料。

父PID来自Node上下文，helper PID由实际spawn核对；窗口身份来自本轮helper原生观测。它们用于同轮关联，不是Windows用户认证或抗任意同信任域代码伪造的通用沙箱；桌面归属未比较，不由session/foreground/visible推断用户看见或真人操作。input-closed/captureTraceComplete只表示窗体事件序列关闭（含取消/超时），terminalOutcome、helperExit.observed/code/signal及人工观察另判，null不补0。缺事件只说未观测，不断言用户没点击。

## 实际验证

| 阶段/标签 | 开始～结束(+08:00) | 实际退出码 | 实际计数 |
| --- | --- | --- | --- |
| focused-r2/input-window-events | 2026-11-29T12:41:53+08:00 ～ 2026-11-29T12:42:39+08:00 | 0 | 52/52 fail=0 skip=0 |
| regression/admin-final | 2026-11-29T12:43:15+08:00 ～ 2026-11-29T12:44:23+08:00 | 0 | 918/918 fail=0 skip=0 |
| regression/tenant-final | 2026-11-29T12:44:23+08:00 ～ 2026-11-29T12:44:24+08:00 | 0 | 6/6 fail=0 skip=0 |
| regression/root-final | 2026-11-29T12:44:24+08:00 ～ 2026-11-29T12:45:02+08:00 | 0 | 297/297 fail=0 skip=0 |
| regression/worker-final | 2026-11-29T12:45:02+08:00 ～ 2026-11-29T12:45:03+08:00 | 0 | 35/35 fail=0 skip=0 |
| regression/worker-guard-selfcheck-final | 2026-11-29T12:45:03+08:00 ～ 2026-11-29T12:45:03+08:00 | 0 | 2/2 fail=0 skip=0 |
| regression/check-miniprogram-final | 2026-11-29T12:45:03+08:00 ～ 2026-11-29T12:45:05+08:00 | 0 | 非测试检查 |
| regression/checkin-face-static-final | 2026-11-29T12:45:05+08:00 ～ 2026-11-29T12:45:05+08:00 | 0 | 非测试检查 |
| regression/verify-face-sources-final | 2026-11-29T12:45:05+08:00 ～ 2026-11-29T12:45:05+08:00 | 0 | 非测试检查 |
| regression/verify-import-final | 2026-11-29T12:45:05+08:00 ～ 2026-11-29T12:45:06+08:00 | 1 | 非测试检查 |
| regression/interactive-baseline | 2026-11-29T12:45:06+08:00 ～ 2026-11-29T12:46:02+08:00 | 0 | 60/60 fail=0 skip=0 |
| regression/manual-launcher-focused | 2026-11-29T12:46:02+08:00 ～ 2026-11-29T12:46:51+08:00 | 0 | 45/45 fail=0 skip=0 |
| regression/manual-binding-focused | 2026-11-29T12:46:51+08:00 ～ 2026-11-29T12:47:01+08:00 | 0 | 18/18 fail=0 skip=0 |
| regression/manual-output-focused | 2026-11-29T12:47:01+08:00 ～ 2026-11-29T12:47:05+08:00 | 0 | 10/10 fail=0 skip=0 |
| regression/manual-systemroot | 2026-11-29T12:47:05+08:00 ～ 2026-11-29T12:47:05+08:00 | 0 | 5/5 fail=0 skip=0 |

新增52项集合为8项factory/品牌拒参、2项纯spawn拦截固定宿主、35项独立协议stub、4项隐藏原生capture/review、2项完整固定假传输接入及1项实际CLI锁定。只有隐藏原生/完整fake组驱动真实Forms控件；不把52项全表述为原生或人工。stub仅在源码副本替换PS helper，未复制C#/无GUI/无审批，manifest核对原/副本/stub哈希。纯spawn拦截不调用原spawn，不实际访问Z盘/UNC。

成功隐藏合成输入事件顺序为input-shown → load-click → load-complete → submit-click → submit-accepted → input-closed；另覆盖直接合成typed路径（无Load）、timeout/cancel/fault/submit-rejected、错ref/PID/owner/HWND/start/session/thread、重放/乱序/大小/数量、敏感字段、晚错误和缺闭窗。完整fake批准分支36次假HTTP，拒绝与身份异常为零；独立出站守卫保持，未发送真实设备请求。

事件输出独立审计检查了44份公开输出，其中41份trace、145个阶段事件；精确白名单及已知合成敏感marker检查均通过。以下是实际隐藏原生结果的元数据例子，不是人工结果，也未包含输入字段：

```json
{
  "kind": "HIDDEN_SYNTHETIC_NATIVE_METADATA_EXAMPLE",
  "operatorObservation": "NOT_APPLICABLE",
  "manualPass": false,
  "sourcePhase": "focused-r2",
  "trace": {
    "schemaVersion": 1,
    "reference": "SYNTH_EVENT_NATIVE_APPROVE",
    "presentation": "synthetic-test",
    "parentPid": 40968,
    "helperPid": 41024,
    "phase": "CLOSED",
    "terminalOutcome": "ACCEPTED",
    "captureTraceComplete": true,
    "identity": {
      "helperPid": 41024,
      "helperStartedAtUtc": "2026-11-29T04:42:23.298Z",
      "sessionId": 1,
      "hwnd": "0x45806ec",
      "windowPid": 41024,
      "windowThreadId": 264
    },
    "events": [
      {
        "seq": 1,
        "event": "input-shown",
        "utc": "2026-11-29T04:42:25.147Z",
        "elapsedMs": 520,
        "visible": true,
        "foreground": false,
        "referenceDisplayed": true
      },
      {
        "seq": 2,
        "event": "load-click",
        "utc": "2026-11-29T04:42:25.156Z",
        "elapsedMs": 530,
        "visible": true,
        "foreground": false,
        "referenceDisplayed": true
      },
      {
        "seq": 3,
        "event": "load-complete",
        "utc": "2026-11-29T04:42:25.163Z",
        "elapsedMs": 536,
        "visible": true,
        "foreground": false,
        "referenceDisplayed": true
      },
      {
        "seq": 4,
        "event": "submit-click",
        "utc": "2026-11-29T04:42:25.164Z",
        "elapsedMs": 538,
        "visible": true,
        "foreground": false,
        "referenceDisplayed": true
      },
      {
        "seq": 5,
        "event": "submit-accepted",
        "utc": "2026-11-29T04:42:25.166Z",
        "elapsedMs": 539,
        "visible": true,
        "foreground": false,
        "referenceDisplayed": true
      },
      {
        "seq": 6,
        "event": "input-closed",
        "utc": "2026-11-29T04:42:25.167Z",
        "elapsedMs": 540,
        "visible": true,
        "foreground": false,
        "referenceDisplayed": true
      }
    ],
    "helperExit": {
      "observed": true,
      "code": 0,
      "signal": null
    },
    "rawIpcRecorded": false,
    "humanIdentity": "NOT_VERIFIED"
  }
}
```

实际命令（由执行日志args生成，默认Node测试隔离；先保存真实stdout/stderr和exit，再解析计数）：

```powershell
node --test --test-reporter=tap admin-web/tests/face-readonly-input-events.test.mjs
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

```powershell
node --test --test-reporter=tap admin-web/tests/face-readonly-manual-systemroot.test.mjs
```

原1396条数及每条命令/参数均与父证据相同；worker相关行只为离线单元/守卫测试，未启动worker领取任务。三项静态检查0；verify-import仍exit1，actual aaaca9a93deaf1a608f958a2c44301ee117baec0a66d7977c619d827892662c6 / expected ca3664cc370f406d81b3d260e643ac226b52d2322ca8df6346b6476796bf6fc8，未读取或修改本地配置凑通过。

## 首次失败及负控完整保留

首轮focused实际52项49通过3失败、exit1、无skip。wrong-reference夹具的替换常量恰与该scenario生成的预期reference相同，未真正变异；改为FOREIGN_REFERENCE。missing-closed的通用测试误将helper实际exit0推断成CLOSED，现单独核对ACCEPTED/trace未闭合/helper0但Node TRACE_PROTOCOL持续拒绝。只修改2个新增测试/fixture文件，其余64份受测代码（含3个生产修改文件）在两轮间没有变化。首轮before/after、原字节副本和日志全部保留。

首轮native-approve另有一次4500ms启动预算超时：未收到input-shown，trace.phase=NEW、events=[]；实际helperExit observed=true、code=null、signal=SIGTERM。第二轮同生产源码/同顺序/同时限通过，不推断冷启动原因已修复，也不把本机一次成功扩大为启动稳定性保证。未延长时限或跳过断言。

负控只改独立副本，原worktree source hashes不变，外层deny完整保留，每处精确替换=1并记录前/后SHA。两项受测进程都在指定安全断言exit1，协调器exit0只表示已观察到预期失败：

| 负控 | 受测结果 | 实际路径与断言 |
| --- | --- | --- |
| reference | exit1，1项/0通过/1失败 | assert.equal(report.code, 'WINDOWS_INPUT_TRACE_BINDING') for wrong-reference；INPUT_EVENT_METADATA_MUST_BE_REJECTED_BEFORE_CAPTURE |
| display | exit1，1项/0通过/1失败 | assert.equal(out.runtimeExpectationMet, true) for integration-approve；INPUT_EVENT_NATIVE_REFERENCE_DISPLAY_MUST_ALLOW_CORE |

reference负控仅去掉Node ref比较，错误ref的合成bytes被错误返回，原拒绝断言捕获，metadata/hash先通过、review0。native-display负控仅在副本input title省略ref，referenceDisplayed=false触发TRACE_BINDING，Node未接受首帧、fake HTTP/TLS及真实出站均0；原成功断言捕获，并核对mutated C# provenance SHA。编译/夹具/超时不会冒充有效负控。具体命令和actual-exit及stdout/stderr在NC plan/logs中。

## 哈希、工件与取件

66份选定受测源码在focused-r2/regression前后完全相同，132份原字节副本逐项核对；80个父保护文件不变。M1/M2前后48份原件的文件集合、bytes、SHA及exit5/超时/manualPass=false保持；包含两次失败、人工作用陈述、原摘要及纠正摘要，不回填新事件。实际CLI SHA仍为a5f9d431e3cb9669a7174ad6d13ca3d58bb0c392db5aad8f356aff92533e539d。

| 修改/新增源码 | 固定父SHA-256 | 最后测试前＝后SHA-256 |
| --- | --- | --- |
| admin-web/lib/face-readonly-windows-input.mjs | de06ff2ab8c13a12323bb4b8e0040b547cfaa3067091bf710a9fc4a479d97e80 | d7010836da72c0d562b00d8e7a4befeeca8874205c76118812cada500b3c33e0 |
| tools/hikvision-readonly-interactive/WindowsReadonlyInteractive.cs | 52adfc34986ca50ec69c2e457d8073748eaf2a1c9f41ec49ae7e09890d8497f9 | cd753a0978c14bbe00b2629c5a9d2faca1c28a95a93e9767db902f6b6a3ba965 |
| tools/hikvision-readonly-manual/manual-synthetic-core.mjs | 2c9bf427fa103182333a92ee4685a8c262507cc8c744f58b2183fe44cffa4942 | 621fb60a180258a37201fb75885acd5350e59bc01532a54346f44f5c2d8d1bca |
| admin-web/tests/face-readonly-input-events.test.mjs | NEW | c66155702f67c3dc65a4eca66dabd2fd41efe95f3b08c71f061f6b52fbb6e152 |
| admin-web/tests/fixtures/face-readonly-input-events-child.mjs | NEW | d7fce0a4fd569632e8bed2253ae171e04929a18296131352375e22823a6e69c0 |

其余完整前后哈希与副本在各source-before.json/source-after.json/source目录。提交后核对全部87个选定index/commit blob与受测/文档字节，结果另存git-delivery/index-byte-verification.json和result.json，不用远端最新tip代替本次固定父。

证据根目录名：`FACE-INPUT-EVENTS-20261129T122729-3c2d118f`，位于负责人本机D:\chatgpt\smart，与仓库分离。以下均相对此目录；不是云端附件，未伪造附件ID。本机可取真实review-bundle-<commit前12位>.zip，跨机须由负责人显式复制；包清单/结果记录SHA及逐项SHA/CRC复核。原日志留本地，对外只用脱敏副本和相对定位。

| 清单/结果工件 | 字节 | SHA-256 |
| --- | ---: | --- |
| source-pre-edit.json | 11159 | 1933d54d0ebdb883d3dd1ffe78822255f4485b748b6fda1496118c4e1c635e61 |
| focused/source-before.json | 8563 | c266c3fa8367acf4a16d165f2dbfb5758bf289c5a699b1457ae4c1b1305150bf |
| focused/source-after.json | 8584 | 8cbb6db3830abdbcde26318a78eeab65230aee74d6b52e0c2eb9059584818cf5 |
| focused/summary.json | 644 | 468327f550c58cd93b87a1ac0ff5b05cbbc30e4c22596cfc0d0ec2ee9b996ced |
| focused-r2/source-before.json | 8563 | 9e1772a6efea78fd92f4cd3830f600e8293084533f9d5f6df8bb15d706e4ed91 |
| focused-r2/source-after.json | 8584 | 43b6d06728794126f15616021803a6e00f227aa98d4cad4aff230aecdec76d88 |
| focused-r2/summary.json | 647 | 72f34a1564e332690af61d0c157cae5883e890c900cc283a5799b0c654010bdf |
| regression/source-before.json | 8563 | d8c06f85199cd7fccc21c69cda1eadab8c28dafe985bf64bed44bc6dea13ddb4 |
| regression/source-after.json | 8584 | a94874faf9f286cd03a5e88d7c816f74b8d67330c2cd9c3be082e294f2064cbc |
| regression/summary.json | 9923 | 071703a5eafa64b1551cc7e3685da5d7c0f7f99279587b2ec105352469ec80ff |
| native-runtime.json | 228 | 6c65c756cee79127ae6094ce9958566d3604cff9c82cec3cca6d6b70a584c065 |
| trace-output-audit.json | 19242 | cdbe5f95e15e942770945c35e5d474972b31c4353ee77c2b8e84acb5de19d605 |
| trace-example-hidden-native.json | 2164 | e9c8eff82faf1c220dfdadf4dce073be5b099eb2efa61ce194d3096318567d87 |
| prior-manual-before.json | 9131 | a3733803191c7f55473091127f3cfebc9bbb809fcbe8bfa6256eac274795bb65 |
| prior-manual-after.json | 9130 | b5e428cf48fbb37f8337148b7249629a2a921a785bf67598887a9e65c2a754b0 |
| regression-verification.json | 15068 | 283086abd5cd2896c085d7fb48ab9edae4488cfaecb977f73fa8c1efc775b808 |
| log-manifest.json | 213896 | 6f26d43fe92c79454ce299fa42b574671a9c774e1993f6306d8b00625f9ff3c3 |

完整log-manifest列472对原始/脱敏日志的相对名、bytes及SHA；脱敏名为原名追加.redacted.log，移除个人profile/SID。git及后续辅助收尾日志由delivery-log-manifest补列。下表为正式/初始失败/负控核心日志：

| 原始相对日志 | 字节 | SHA-256 |
| --- | ---: | --- |
| focused/input-window-events.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| focused/input-window-events.stdout.log | 11973 | 92bbc14ddd6f96d82d74cacdc930bbafdedd3de1da8cbea2926f63929b4d8fb6 |
| focused-r2/input-window-events.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| focused-r2/input-window-events.stdout.log | 8620 | b7010c0d4354c59b545111c1d679354876402638c696a3d285699d1511aca0fc |
| NC/N_13920f46/A/L/actual-stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| NC/N_13920f46/A/L/actual-stdout.log | 1784 | 3e1a565e415beb11fa0db787438a02bfcd18782cb82fdb352d60db2a2a61000a |
| NC/N_13920f46/B/L/actual-stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| NC/N_13920f46/B/L/actual-stdout.log | 1723 | 99c92315870717b9a2a78bbcb90f9f87f0e1e9041e02b94f82ba6ba4d3eeb679 |
| regression/admin-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/admin-final.stdout.log | 215251 | 9d23c1af36d7024843243a89fd7027a3d4a013ebb57ac70db97ee091b4756d8e |
| regression/check-miniprogram-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/check-miniprogram-final.stdout.log | 185 | 89535f0f900b0398830261e5ff0bddccdc309c859b94c34154d63f5a3994a2e0 |
| regression/checkin-face-static-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/checkin-face-static-final.stdout.log | 73 | d3acf855ec25633177b8dfd2e04b93d122d66e0cdd7dc17fadde902208d790ad |
| regression/interactive-baseline.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/interactive-baseline.stdout.log | 14996 | 01959ee0ac62f6bb94b9cb8e0eab79c94bf0ba81557f3f71dbf93f9df52fd0aa |
| regression/manual-binding-focused.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/manual-binding-focused.stdout.log | 4111 | 8dd20e0e386156d09f1993b4312114e8f6c64f52b316bac643c6765c6a1fe550 |
| regression/manual-launcher-focused.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/manual-launcher-focused.stdout.log | 11976 | 8174676ddbf484af1e99cf87ff824ed69bd2205362f7dbb20b8fb11380ac4a65 |
| regression/manual-output-focused.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/manual-output-focused.stdout.log | 1633 | c1af96e5072bd1d333a84e96252e4af2643c0bfc518cd22540b8f08488463477 |
| regression/manual-systemroot.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/manual-systemroot.stdout.log | 1389 | ed1b5762985df1301effa5c77d4985a6a4dc730293a704fd04f6f1d904248ddd |
| regression/root-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/root-final.stdout.log | 98342 | 7c218bb1ee7aab96c93fc6e877995003826a5aac35f0dc9d1fb421d15d3a377e |
| regression/tenant-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/tenant-final.stdout.log | 1451 | ed77a523cda655b9579e5306154c59cdd389770a6b389d58786a098be6857e3c |
| regression/verify-face-sources-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/verify-face-sources-final.stdout.log | 28289 | 8f870ecadb3604229733cc8d592e52c7aab89429f86327a888decc6b1b8ac5d3 |
| regression/verify-import-final.stderr.log | 937 | d0602fddf7526a34b666227a035ccc55d4fb663ecae762e7b106327d29f26736 |
| regression/verify-import-final.stdout.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/worker-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/worker-final.stdout.log | 17408 | fa2bd7514fa9a06cb19d64899e8b228be4082aa4ef3860cecb65462365e22bde |
| regression/worker-guard-selfcheck-final.stderr.log | 0 | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| regression/worker-guard-selfcheck-final.stdout.log | 501 | e137a7022e7b48e15e5947260ba86c7adb498f54f4082463e26b6baeae48bb0c |

## 停止点

源码及文档追加提交、普通显式refspec推送、ls-remote完整SHA与工作树干净核对后交独立复审。本阶段不进行人工场景、不代载入/勾选/批准、不删除或清理旧对象、不读真实凭据/照片、不连接设备、不改路由、不删除人员或开门、不运行E1/E2。M1/M2继续未通过且关联待核实；新功能不能关闭其人工验收。既有同信任域、构造器/原型、字符串擦除、非原子TOCTOU/释放后、终端中断及未知辅助退出边界保留。
