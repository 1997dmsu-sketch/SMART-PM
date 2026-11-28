# 人工合成用例卡（非设备资料）

本卡只适用于人工合成专用启动器，生产CLI保持锁定。所有值来自固定公开fixture：origin为 `https://synthetic-cli.invalid:8443`，型号 `DS-K1T671BM`，计划1，合成人数9，目标 `SYNTHFACE9`、库1。完整13字段可用固定入口 `node tools/hikvision-readonly-manual/manual-synthetic.mjs --card` 读取，或由负责人点击输入页的 `Load public synthetic card` 载入。

这不是当前设备连接信息、实测计划指纹或真实人员资料；不可回填102绑定、worker或云开关。不要在窗口输入真实账号、密码、证书、地址或照片。

## 每次开始前

确认是 `SMART-PM MANUAL SYNTHETIC - INPUT` 窗口，初始为空且无自动操作。使用新的保存目录；只在本次窗口操作。确认页应为合成9人及SYNTHFACE9，引用必须对应本轮。外层记录真实网络企图必须0，假HTTP次数单列。

| case | 负责人亲自操作 | 预期运行门禁 | 必须另外记录的人工观察 |
| --- | --- | --- | --- |
| MC01_APPROVE | 检查初始空白，点击载入；检查密码遮罩，可手动重粘贴同一公开合成密码；Submit后核对确认页，勾选并点击Approve | 单次假流程，原生runtime证据完整、正常关闭；36次假HTTP，0真实出站 | 可见布局、密码遮罩、原文粘贴、核对字段及确由本人勾选点击 |
| MC02_REJECT | 载入并Submit，在确认页点击Reject | 非零退出、0假HTTP | 确由本人拒绝 |
| MC03_INPUT_CANCEL | 在输入页按Esc或关闭窗口，不提交 | 取消、0审批、0假HTTP | 具体使用Esc还是关闭 |
| MC04_REVIEW_CANCEL | 载入并Submit，在确认页按Esc或关闭窗口 | 取消、0假HTTP | 具体取消动作 |
| MC05_UNCHECKED | 载入并Submit，保持未勾选，检查Approve禁用并尝试Enter；仍不批准后点击Reject或Cancel结束 | 0假HTTP | 未勾选/禁用/Enter未批准均需本人确认，不能仅从最终拒绝推断 |
| MC06_REVOKED | 载入并Submit，先勾选再撤回，检查Approve重新禁用；点击Reject或Cancel结束 | 0假HTTP | 本人确认勾选与撤回及按钮状态 |
| MC07_REVIEW_TIMEOUT | 载入并Submit，不操作确认页，等待其25秒自然超时 | 无决定、非零退出、0假HTTP | 本人确认等待自然超时而非点击取消 |
| MC08_INPUT_TIMEOUT | 不载入、不输入、不取消，等待输入页240秒自然超时 | WINDOWS_INPUT_TIMEOUT，非零退出、0假HTTP | 本人确认等待自然超时；Esc/X取消不能算该case通过 |

每个case都需要独立单次上下文和新引用。不能用测试脚本、PerformClick、键盘自动化或假确认事件代替这些人工动作。自动隐藏控件用例单独计数，不能混记为上述人工结果。

提交与审批前后的Tab/焦点、Enter/Esc、遮罩、文本粘贴等观察只按实际执行记录；没有做的不要勾为已验。任何意外自动填充/批准、真实出站、证据或退出异常立即停止，保留结果，不自动重试。

人工合成通过只补本机人工操作证据；不证明Windows身份、真实TLS、设备身份、真实9人或F03FF8DA7299CE148入库，不解锁实际CLI，不作E1/E2放行。
