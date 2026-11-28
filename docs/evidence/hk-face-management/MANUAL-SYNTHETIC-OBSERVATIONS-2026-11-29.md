# 人工合成交互验证记录

本记录初建于2026-11-29（Asia/Shanghai），固定实现起点为 `1480e1d709a29193a7b1f156e9eac1101d116dcb`。本轮人工动作由负责人亲自操作；程序不会自动批准，自动化测试结果不填入本表。

运行门禁结果与人工观察分别记录。只有原始stdout/stderr、实际进程退出、候选哈希、目录lease关闭和场景运行门禁均可核对，且负责人明确提供了相应人工观察，才可将该人工case记为通过。未运行为NOT_EXECUTED，缺人工观察为PENDING；不能按时间经过、程序返回或其他case推断人工通过。

| case | 实际执行时间 | 运行门禁 | 人工观察来源 | 人工结论 | 相对工件/引用 |
| --- | --- | --- | --- | --- | --- |
| MC01_APPROVE | — | NOT_EXECUTED | PENDING | NOT_EXECUTED | — |
| MC02_REJECT | — | NOT_EXECUTED | PENDING | NOT_EXECUTED | — |
| MC03_INPUT_CANCEL | — | NOT_EXECUTED | PENDING | NOT_EXECUTED | — |
| MC04_REVIEW_CANCEL | — | NOT_EXECUTED | PENDING | NOT_EXECUTED | — |
| MC05_UNCHECKED | — | NOT_EXECUTED | PENDING | NOT_EXECUTED | — |
| MC06_REVOKED | — | NOT_EXECUTED | PENDING | NOT_EXECUTED | — |
| MC07_REVIEW_TIMEOUT | — | NOT_EXECUTED | PENDING | NOT_EXECUTED | — |
| MC08_INPUT_TIMEOUT | — | NOT_EXECUTED | PENDING | NOT_EXECUTED | — |

当前表为真实待执行状态，不是人工验收通过。后续更新需保留实际非零退出、取消、超时和失败，不覆盖旧日志或删除对象。若暂时无法人工操作，应保留NOT_EXECUTED/PENDING并说明，不用隐藏合成控件测试替代。

实际CLI保持锁定。本记录不授予真实身份、TLS或实机验收结论，不连接设备、不改路由、不删除人员或开门、不运行E1/E2；全部新旧证据保留。
