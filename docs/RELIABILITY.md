# 稳定性与可运维性

## 启动与健康检查

- 插件由 OpenCode server 按 location 加载；`opencode plugin list` 可确认本地插件已被识别。
- 交互 RPC 可用性可用 `POST /api/rpc/ocu-auth/listPending` 做只读检查；管理 RPC 已移除（`listPolicies`/`revokePolicy` 返回 `rpc.method_not_found` 属于预期）。
- 共享状态文件位于 `~/.local/share/opencode/ocu-auth/state.json`，可通过 `OCU_AUTH_STATE_DIR`/`OCU_AUTH_STATE_FILE` 覆盖路径。
- server 日志位于 `~/.local/share/opencode/log/opencode.log`，插件错误前缀为 `[ocu-auth]`；客户端错误前缀为 `[ocu-auth:gui]` / `[ocu-auth:tui]`。

## 超时、重试与故障策略

| 场景 | 默认值 | 行为 |
| --- | --- | --- |
| 客户端 claim 超时 | 5s | fail closed，`settled(outcome=unavailable)` |
| 用户响应超时 | 5min | 拒绝，`settled(outcome=timeout)` |
| 客户端心跳 lease | 25s | 过期后 `settled(claim_expired)` 并重新广播 |
| 客户端心跳间隔 | 8s | 心跳失效立即关闭本地弹窗；连续 3 次网络失败视为丢失 |
| 排队超时 | 10min | 拒绝并广播 `settled(timeout)` |
| 客户端轮询补拉 | 2s | 弥补 live-only 事件丢失与 server 重启后的订阅空白 |
| OCU CLI 调用超时 | 15s | canonical 解析失败，fail closed |
| 允许操作 PIN 错误 | 5 次 | 自动拒绝当前调用，防止暴力尝试；拒绝类决策无需 PIN |
| Windows Hello 等待 | 120s | 超时视为验证失败，不关闭 PIN 认证 |
| 状态文件锁等待 | 3s | 超时返回错误 / 鉴权 fail closed；陈旧锁 15s 后可清理 |

## 并发与生命周期

- coordinator 全局串行队列保证同时最多一个待认领弹窗；排队请求获得弹窗权前重新检查策略和 PIN 启用状态。
- `FileStateStore` 使用跨进程锁文件和原子 rename，串行化 server/Desktop 主进程/TUI 的策略与 PIN 写入。
- 插件 setup cleanup 取消所有 pending 请求、清计时器、释放 session 允许、注销 RPC；避免 reload 时工具调用永久挂起。
- 客户端在 `ctx.client` 变化时重建 RPC 订阅；轮询始终用最新 client。
- 客户端卸载时调用 `release`，让其他客户端接管尚未回答的请求。
- GUI 弹窗被关闭或 response 失败时调用 `cancel`（仅拒绝，无需 PIN），避免请求悬挂到超时；拒绝类决策同样无需 PIN。
- TUI 收到 `settled` 时仅清理自己的状态并使用 `dialog.clear()`；对重新广播的请求排队处理。
- 状态文件损坏（JSON 无效或 PIN 配置损坏）时 server 拒绝相关调用并记录日志；需要修复/删除状态文件恢复。

## 本地验证

```bash
npm run typecheck
npm test
npm run build
```

测试使用 Vitest `node` 环境：6 个测试文件、38 个用例，覆盖 canonical、策略、队列/超时/lease、PIN 校验/锁定/取消、拒绝类决策免 PIN、文件锁与原子写、admin PIN 管理、关闭 PIN 的当前 PIN / Windows Hello 两条路径（mock）、策略直接撤销和 RPC agent。

实机验证步骤：

1. 在全局 `opencode.json(c)` 注册本目录并重载；若新增或重命名了 Desktop 主进程 Ipc 方法，需完全退出并重新打开 OpenCode Desktop，或在 Settings → Extensions → Plugins 中关闭再启用插件。
2. `list_apps` / `list_windows` 直接返回；`get_app_state` 弹出五选项授权界面。
3. 未启用 PIN 时验证五选项、理由回传、session/全局持久、设置页/TUI 撤销。
4. 在 Desktop 设置页启用 PIN，验证允许操作需输入 PIN、拒绝类操作无需 PIN；验证修改 PIN；打开“关闭 PIN 认证”对话框，分别验证输入当前 PIN 关闭、点击“使用 Windows Hello 验证关闭”通过系统验证关闭，以及 Hello 取消/失败时 PIN 仍保持启用。
5. PIN 启用后，在授权弹窗关闭/取消，验证工具调用被拒绝且请求未悬挂；确认弹窗标题与正文都显示请求应用名。
6. PIN 启用后，在设置页或 TUI `/ocu-auth` 撤销策略，验证直接撤销、不要求 PIN 也不触发 Windows Hello。
7. 管理 RPC 检查：调用 `/api/rpc/ocu-auth/listPolicies` 应返回 `rpc.method_not_found`。
8. TUI 全流程与 Desktop/TUI 双客户端 claim 竞争建议在独立测试会话验收。

当前验收状态（2026-12-14）：Desktop 端步骤 1–7 的主流程已人工验收通过（含关闭 PIN 的当前 PIN 与 Windows Hello 两条路径、PIN 启用时策略直接撤销、拒绝类免 PIN）；步骤 8 的 TUI 全流程与双客户端竞争尚未完整人工验收，相关逻辑由单元测试覆盖。

## 常见故障排查

- **所有带 app 的 OCU 调用立即报“无法唯一确定目标应用身份”**：确认本机 `open-computer-use` 可用且应用正在 `list_apps` 中；必要时设置 `ocuBin`。
- **5 秒后报“没有可用的授权界面认领请求”**：确认 Desktop 已加载 GUI 或 TUI 已启用插件，并检查 `listPending`。
- **启用 PIN 后设置页看不到按钮/一直加载**：确认 Desktop 已重新加载最新 `dist/gui-experimental.cjs`，主进程 Ipc 无报错。
- **关闭 PIN 认证时提示主进程缺少 `disablePinWithHello` / Ipc 方法不可用**：说明 Electron 主进程仍在运行旧版插件（窗口 UI 已更新但 `main(ctx)` 尚未重新注册新 Ipc 方法）。请完全退出并重新打开 OpenCode Desktop，或在 Settings → Extensions → Plugins 中关闭再启用本插件；重载后 `ctx.provide` 会注册新方法。当前也可改用输入当前 PIN 关闭 PIN 认证。
- **关闭 PIN 认证时 Windows 安全验证失败**：确认当前 Windows 用户已配置 Windows Hello/PIN，查看错误提示；非 Windows 环境不支持该验证方式，可改用输入当前 PIN 关闭。撤销全局策略不受影响。
- **修改/关闭 PIN 提示当前 PIN 不正确**：PIN 大小写与空格敏感；忘记 PIN 时可在关闭 PIN 对话框中选择 Windows 安全验证，或手动修复/删除状态文件（会同时清空策略）。撤销策略本身不需要 PIN。
- **状态文件锁超时**：确认没有异常残留的 `state.json.lock`；超过 15 秒的陈旧锁会被自动清理。
- **更新 GUI 后旧弹窗仍出现**：重新执行 `npm run build`，必要时重载配置；仅构建 GUI 不会重启 server 部分。
