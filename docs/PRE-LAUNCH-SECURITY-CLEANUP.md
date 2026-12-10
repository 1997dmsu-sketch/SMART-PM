# 上线前安全收尾清单

适用：SMART-PM 栖山苑 生产上线前。以下各项均与「预约看房临时密码」和「海康大门远程开门」两条已交付链路相关，属于上线前必须处理的安全事项，不改变现有功能行为。

## 1. 清理本机明文凭据（高优先级）

| 文件 | 内容 | 处理 |
| --- | --- | --- |
| `D:\chatgpt\smart\SMART-PM-GATE-RELAY-20261209\relay-token.txt` | 中继 worker token 明文 | 确认已写入 CVM `worker.env` 后删除 |
| `D:\chatgpt\smart\TTLOCK-ACCOUNT-2\通通锁新账号资料.txt` | 新通通锁账号登录密码明文 | 保留 `password_md5` 行，清空/删除明文密码行 |
| `D:\chatgpt\smart\TTLOCK-ACCOUNT-2\门锁对应关系.txt` | 锁号/房号（非密，但含归属信息） | 可选保留或归档 |
| Gateway 管理员密码 handoff 文件（`gateway-admin-known-history.txt`） | Gateway admin 明文密码 | 已存入 KeePassXC 后删除 |

原则：任何明文密码/SecretKey/token 只允许存在于 KeePassXC 或 CVM 受控文件（600 权限），不留在 Windows 聊天/桌面/明文文件。

## 2. 腾讯云 API 密钥最小权限（高优先级）

现状：worker 用 `TENCENTCLOUD_SECRETID/SECRETKEY` 调用 CloudBase `doorCommand`，当前可能是主账号密钥。

- 新建**子账号**，仅授予 `doorCommand` 云函数调用所需的最小权限（建议 `QcloudTCBFullAccess` 或更窄的自定义策略，只允许 `tcb:InvokeFunction` 目标函数）。
- 在控制台把旧主账号/高权限密钥**禁用或删除**，用子账号密钥替换 CVM 的 `/home/ubuntu/smart-pm-door/worker.env`。
- 密钥轮换后重启 worker：`sudo systemctl restart smart-pm-door-worker`。

## 3. Gateway 受控运行（高优先级）

现状：生产 CVM 上为**手工常驻**方案，绕过了一次性窗口机制（`prepare-admin.py`/`supervise-admin.py` 硬编码旧窗口且无新窗口入口）。

上线前需要二选一：
1. **恢复受控窗口机制**：重新设计/复核一套带时间窗口、授权 ID、自动清理的启动脚本，替代当前的 `smart-pm-gateway.sh`。
2. **接受常驻方案并固化**：若短期上线，至少补充以下加固——
   - 18080 仅 loopback（已做，iptables）；
   - 定期轮换 Gateway admin 密码与中继 token；
   - 将启动脚本纳入版本控制/运维手册；
   - 记录绕过原因与负责人。

## 4. 端口与网络（中优先级）

- `18080`（Gateway 管理员 REST）已由 `smart-pm-gateway-firewall.service` 限制为 loopback，**保持该规则**。
- `18443`（TLS 桥）仅监听 `127.0.0.1`，无需外网暴露。
- `7661`（设备注册/ISUP）保留给设备；确认安全组不需要对外放行额外端口。

## 5. 数据与审计（中优先级）

- 之前按用户确认删除的旧 `active_*` 槽位属一次性运维操作；上线后若再出现 `DEVICE_COMMAND_UNRESOLVED`，走运维流程确认后清除，不做隐式自动清。
- 检查 `unlockRecords` / `door_commands` 是否满足审计留存要求；确认开门记录带 `commandId`、结果、时间。
- 预约临时密码明文只在小程序成功响应里出现一次，确认不落日志、不入审计（当前实现已保证）。

## 6. 通通锁新账号（低优先级，功能完整性）

- 新账号 5 把锁（36927429/36927361/36927289/36809053/36808831）均 `hasGateway:false`，只能离线临时密码，不能远程开门。
- 如需远程开门，需安装并绑定通通锁网关；之后再扩展 `devices` 账号归属与适配器按设备选择账号。

## 7. 上线检查自检表

- [ ] 明文凭据文件已删除/清空
- [ ] 腾讯云 API 密钥已换最小权限子账号
- [ ] Gateway admin 密码、中继 token 已入 KeePassXC
- [ ] CVM `worker.env` / `worker.local.json` / `tls.*` 均为 600
- [ ] 18080 仅 loopback（`sudo iptables -C INPUT -p tcp --dport 18080 ! -i lo -j DROP`）
- [ ] worker 服务开机自启（`systemctl is-enabled smart-pm-door-worker`）
- [ ] 真实开门 / 临时密码各复测一次
