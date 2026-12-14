# opencode-ocu-authorization

为 OpenCode Desktop 与 TUI 提供 Open Computer Use（OCU）MCP 工具的**应用级鉴权**插件。

## 核心行为

- 按应用程序授权，应用身份规范化为进程名；PID、大小写、别名不能绕过持久策略。
- 五个授权选项：完全允许、本session允许、本次允许、拒绝（可附理由）、以后都拒绝（可附理由）。
- 全局策略与 PIN 配置保存在共享状态文件，通过跨进程文件锁与原子写保证一致性。
- 可选 **PIN 认证**：Desktop 设置页启用后，每次允许操作都必须输入 PIN，拒绝操作无需 PIN；未启用则都不需要。
- PIN 启用后，设置页支持修改 PIN；关闭 PIN 认证时必须完成一次**二选一验证**：输入当前 PIN，或通过 **Windows 安全验证**（Windows PIN / 指纹 / Windows Hello）。撤销全局策略无需 PIN 或 Windows 安全验证。
- **管理类操作不通过 HTTP RPC 暴露**：Desktop 走 Electron 主进程 IPC，TUI 直接调用本地管理服务；交互 RPC 仅保留 claim/respond/cancel/heartbeat 等。
- Desktop 使用五按钮模态弹窗；TUI 使用原生五选项选择列表、理由输入与 PIN 输入；两端弹窗标题与正文都显示请求应用名。
- `list_apps`、`list_windows` 豁免；`get_app_state` 及所有其他带 `app` 的 OCU 操作都需要鉴权。
- 排队后重新检查策略；客户端支持 claim、心跳 lease、超时 fail closed、断线补拉和多 location 路由。

完整设计、架构、状态文件、PIN/Windows 安全验证、RPC 契约、配置选项和验证记录见：

- [`docs/ocu-authorization.md`](docs/ocu-authorization.md)
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- [`docs/SECURITY.md`](docs/SECURITY.md)
- [`docs/RELIABILITY.md`](docs/RELIABILITY.md)

## 开发与验证

```bash
npm install
npm run typecheck
npm test
npm run build
```

`npm run build` 会生成 `dist/gui-experimental.cjs`。本地插件运行时通过全局 `opencode.json(c)` 的 `plugins` 数组引用本目录绝对路径即可加载全部 server/TUI/GUI 部分：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "C:/path/to/opencode-OCU-autherization"
  ]
}
```

目标运行环境：OpenCode 2.5.1、`@opencode/plugin` 2.5.1、Open Computer Use 1.1.7（当前在 Windows 上验证）。

## 当前状态

- 自动化验证通过：`npm run typecheck`、6 个测试文件共 38 个用例、`npm run build`（`dist/gui-experimental.cjs`，36.43 kB）。
- OpenCode Desktop 实机验收通过：五个授权选项与 canonical 策略、自动放行/拒绝、弹窗显示请求应用名、PIN 启用后允许操作需 PIN 而拒绝操作免 PIN、设置页策略直接撤销、关闭 PIN 认证的当前 PIN / Windows Hello 二选一。
- TUI 完整交互、Desktop/TUI 双客户端 claim 竞争和多 location 场景尚未完成实机验收；相关队列、PIN 与租约逻辑由单元测试覆盖。
- Desktop 主进程新增/重命名 Ipc 方法后，如界面报 `no method`，请完全退出并重新打开 OpenCode Desktop（或在 Settings → Extensions → Plugins 中关闭再启用插件）以重新注册 `main(ctx)`；排查见 `docs/RELIABILITY.md`。

## 目录

- `src/index.ts`：server 插件入口、工具拦截、交互 RPC 注册与清理
- `src/canonical.ts`：canonical app 解析与 OCU CLI 调用
- `src/state-file.ts`：共享状态文件、文件锁、原子写
- `src/pin.ts`：PIN scrypt 哈希与校验
- `src/policy.ts`：全局/会话策略与优先级
- `src/coordinator.ts`：授权队列、claim、心跳、超时、PIN 验证、决策落盘
- `src/admin.ts` / `src/admin-ipc.ts` / `src/windows-hello.ts`：管理服务、桌面 IPC、Windows 安全验证
- `src/agent.ts`：Desktop/TUI 共用 RPC 客户端桥
- `src/gui.tsx`：Desktop 弹窗、设置页与主进程 IPC
- `src/tui.ts`：TUI 选择列表、PIN 输入与 `/ocu-auth` 命令
- `src/rpc.ts`：共享交互 RPC 契约
- `tests/`：单元测试
- `docs/`：项目文档

## 许可

MIT
