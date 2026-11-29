# 人工合成输入窗口与阶段事件关联

本阶段从 `8cf7a144b7ec89e6708b9d217e8026287aaaad44` 建立，仅补公开引用、输入窗口身份与Load/Submit阶段的合成离线证据。实际 `admin-web/face-readonly.mjs` 继续锁定；不连接设备、不运行E1/E2、不自动批准、不重跑M1/M2或其他人工场景。

## 引用与入口

manual-synthetic启动器仍只接收固定case和新的本地证据目录。每轮内部生成一个公开reference，将它同时交给输入适配器、证据接收器和后续确认视图。输入窗口标题和只读引用控件显示该reference；应在点击Load前核对它，不能只看固定的INPUT标题。

新代码入口为 `createReferencedWindowsManualSyntheticInputAdapter({seedBytes, reference})`；独立隐藏合成测试入口为 `createReferencedSyntheticWindowsInteractiveInputAdapter({seedBytes, reference, action})`。旧factory及旧协议默认行为保留。测试入口不经CLI开放，manual路径不接受action、批准标记或传输注入；同一case标签不能选择批准动作。旧实际CLI不接入这些端口。

本轮只运行隐藏合成控件或协议副本测试。隐藏测试中的固定动作不是负责人操作；人工场景和真人身份仍未验证。

## 记录内容与含义

新事件通过私有IPC解析，只有通过精确白名单、引用、序号、阶段、窗口身份与大小门禁的元数据进入公开结果。原始IPC、seed、输入字节、字段值、证书内容、账号、密码、SID、个人路径、命令行和原始异常均不作为trace日志保存。

允许的关联元数据包括公开reference、阶段与序号、UTC/单调耗时、实际辅助进程PID与启动时间、会话号、窗口句柄、窗口所属PID/线程、可见/前台状态，以及控件是否包含本轮引用的布尔值。Node父进程关联来自实际启动上下文，不是调用方填入的身份。会话号不是账号或SID。

| 阶段 | 只表示 |
| --- | --- |
| input-shown | 窗体显示事件及窗口元数据已采到 |
| load-click | Load按钮的事件处理器被触发 |
| load-complete | 固定公开合成卡赋值步骤完成 |
| submit-click | Submit事件处理器被触发 |
| submit-accepted / submit-rejected | 本次提交通过或未通过本地输入门禁 |
| input-timeout / input-cancel | 捕获阶段超时或取消 |
| input-fault | 捕获窗体的内部固定错误阶段，不包含异常文本 |
| input-closed | 输入窗体关闭；不是辅助进程实际退出 |

这些阶段不证明操作者是谁。`referenceDisplayed`仅说明被检查的标题/引用控件与本轮reference一致，visible/foreground也不等于负责人已看见或确认。隐藏合成模式有独立标识，不记为人工通过；桌面归属和真人身份不作推断。

成功返回输入前，必须有同引用、同窗口身份的有效提交及闭窗事件；进入review时再次核对引用。未知字段、错引用/PID/窗口、乱序、重放、迟到帧或溢出均停止，不通过容忍字段来继续。元数据失败不压过更早的终止错误，也不将已出现的失败覆盖为PASS。

事件最多32个，单帧最多4096字节、总计最多65536字节。缺事件仅能说“未观测到”，不能说用户没有点击。`captureTraceComplete`只表示窗体事件序列到达CLOSED（可包含超时/取消），不表示输入成功；仍须分别看terminalOutcome、输入结果与实际helper退出。辅助进程是否实际退出、退出码和signal与窗体关闭分开，null不补0。部分trace仍应保留，但不能作为完整运行或人工通过。

## 工件与原边界

经筛选的trace随输入适配器快照进入既有候选记录和最终公开stdout；不另行转储私有管道。磁盘候选继续保持候选语义，不能凭 `artifactSet=COMPLETE` 或外层driver退出0记场景通过。仍须核对实际case退出、目录lease、原生接收器、候选哈希、守卫及人工陈述。

旧基线的公开合成卡、fixture和源码副本继续作为明确的合成测试材料保留；它们不是本轮新增事件字段，更不是真实设备材料。SDK、ACL/文件身份、只读策略、私有快照和单次批准门禁不放宽。同信任域、管理员/内核、非原子TOCTOU、不可变字符串及未知辅助退出等既有边界保留。

M1/M2均继续保留实际退出5、WINDOWS_INPUT_TIMEOUT、未完成capture/review的事实。用户原陈述、M2结构化摘要纠正及原件分别保存；新事件功能不回填历史窗口/PID/阶段，不将两次失败改记通过。

## 停止点

本阶段提交推送后交独立复审。后续人工操作须另行安排，使用新目录和新引用；本轮没有打开人工窗口、代勾选或批准，也没有继续尝试MC01。只有同轮真实运行证据与负责人具体陈述均齐全，才能评估某个人工场景；本功能本身不作人工、真实TLS、实机或E1/E2放行。
