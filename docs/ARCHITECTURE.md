# 架构总览

本仓库是 `opencode-ocu-authorization`：一个同时包含 server、TUI、GUI（experimental）和 RPC 部分的 OpenCode V2 插件包。管理类操作不通过 HTTP RPC，改由 Desktop 主进程 IPC 或 TUI 本地管理服务访问共享状态文件。

## 运行拓扑

```text
OpenCode server (每个 location 一个插件实例)
  ├─ src/index.ts
  │   ├─ tool.execute.before hook
  │   ├─ CanonicalAppResolver ──> 本机 open-computer-use CLI (list_apps / list_windows)
  │   ├─ AuthorizationCoordinator ──> PolicyStore + PinService
  │   ├─ FileStateStore (~/.local/share/opencode/ocu-auth/state.json)
  │   └─ ctx.rpc.register(OcuAuthRpc: listPending/claim/heartbeat/respond/cancel/release)
  └─ 事件广播 requested / settled

OpenCode Desktop 窗口 (ctx.dialogs / ctx.ui / ctx.sessions / ctx.client / ctx.main)
  ├─ gui-experimental.cjs setup ──> AuthAgent ──> 交互 RPC
  │   ├─ 五按钮授权弹窗（标题/正文显示应用名；启用 PIN 时显示 PIN 输入）
  │   └─ SettingsPage：PIN 启用/修改/关闭、全局策略列表与撤销
  └─ Electron main ──> admin.ts
      ├─ getAdminState / enablePin / changePin / disablePin / disablePinWithHello / revokePolicyAsAdmin
      ├─ FileStateStore (共享状态文件)
      └─ windows-hello.ts (WinRT UserConsentVerifier，仅关闭 PIN 认证时二选一验证)

TUI (context.client / context.ui.dialog / context.data / context.keymap)
  └─ src/tui.ts ──> AuthAgent ──> 交互 RPC
      ├─ dialog.select 五选项 + 理由/PIN prompt
      └─ /ocu-auth ──> admin.ts（撤销全局策略直接生效，无需 PIN/Windows 验证）
```

## 包分层与边界

| 模块 | 职责 | 不应承担 |
| --- | --- | --- |
| `src/index.ts` | 注册 hook、交互 RPC handler、插件生命周期清理 | 具体 UI 逻辑 |
| `src/tools.ts` | 工具名识别、豁免规则、app 读取、root session 解析 | 进程启动、存储 |
| `src/canonical.ts` | 把原始 `app` 解析成稳定 `process:<name>` 策略键 | 判断用户策略 |
| `src/state-file.ts` | 共享状态 JSON、跨进程锁、原子替换、状态校验 | 业务决策 |
| `src/pin.ts` | PIN 格式校验、scrypt 哈希/验证 | 文件锁、UI |
| `src/policy.ts` | 全局策略、session 允许内存表、优先级求值 | 弹窗与 RPC 传输 |
| `src/coordinator.ts` | 单弹窗串行队列、claim/lease/超时、PIN 验证、cancel、事件 | 具体客户端展示 |
| `src/admin.ts` | PIN 管理（含当前 PIN 或 Windows Hello 二选一关闭）、策略列表与直接撤销、跨进程状态操作 | UI 渲染 |
| `src/admin-ipc.ts` | Desktop 窗口 ↔ 主进程 Ipc 契约 | 业务实现 |
| `src/windows-hello.ts` | 调用 Windows WinRT 安全验证并解析结果 | 保存策略 |
| `src/rpc.ts` | 共享交互 RPC JSON Schema 契约与类型 | 管理操作 |
| `src/agent.ts` | 客户端轮询、事件订阅、claim、心跳、location 透传、respond/cancel | 渲染弹窗 |
| `src/gui.tsx` / `src/tui.ts` | 客户端交互、错误反馈、管理入口 | 直接写策略文件（走 admin 服务） |

## 数据流与存储模型

1. OCU 工具调用进入 `execute.before`。
2. 豁免工具直接放行；其他工具读取 `input.app`，缺失则拒绝。
3. `CanonicalAppResolver` 产出 `appKey = process:<processName>`。
4. `AuthorizationCoordinator.authorize` 读取状态文件中的全局策略与内存 session 允许：
   - allow：直接放行；
   - deny：直接抛错并回传理由；
   - ask：进入串行队列。
5. 轮到请求时再次查策略、读取 PIN 启用状态；仍为 ask 才广播 `requested`，事件中带 `pinEnabled`。
6. Desktop/TUI 通过 `claim` 竞争展示；成功者展示 UI（含请求应用名与 PIN 输入）并定期 `heartbeat`。
7. `respond` 校验 claim 所有权，仅对允许类决策校验 PIN，再应用决策（写全局策略或 session 内存），结算并广播 `settled`；拒绝类决策和弹窗关闭/取消都无需 PIN，且不会授予权限。
8. hook 根据结果放行或抛错，失败只影响当前工具调用，理由返回模型。
9. 设置页/TUI 管理操作直接经 `admin.ts` 读取/修改 `state.json`；不经过 HTTP RPC。撤销全局策略直接删除，无需 PIN 或 Windows 验证；关闭 PIN 认证必须二选一：输入当前 PIN，或通过 Windows Hello 验证。

共享状态文件 `~/.local/share/opencode/ocu-auth/state.json` 包含 `version: 1`、`policies` 映射和 `pin` 配置（启用时仅存 salt 与 scrypt hash）；写入使用锁文件与临时文件原子 rename。session 允许不落盘。

## 多 location 与多窗口

- server 插件按 location 实例化；每个实例维护自己的 coordinator、pending 队列与 session 允许表。
- 全局策略和 PIN 状态通过共享状态文件跨实例即时生效；每次鉴权重新读取。
- 客户端记录 `requested`/`settled` 事件中的 `location.directory`，调用交互 RPC 时透传 `{ location: { directory } }`。
- 客户端通过 `listPending` 在各个已打开 session 的 location 轮询补拉。
- 同一请求只允许一个客户端 claim；不匹配当前路由 session 的客户端有 800ms 宽限期。

## 管理面隔离

- `OcuAuthRpc` 不包含 `listPolicies` / `revokePolicy`，通用 HTTP RPC 无法列举或修改策略。
- Desktop 管理操作经 Electron 主进程 Ipc（`opencode-ocu-authorization.admin`）完成；Ipc 仅在本机插件窗口和主进程之间可用。
- TUI 进程直接调用 `admin.ts`，共享同一状态文件锁。
- PIN 哈希只在 Node 环境（主进程/TUI/server）中读取，不通过 IPC/RPC 暴露给界面。
- 安全边界说明：这些措施提高了通过通用 API 操控的门槛，但同一 OS 用户的任意进程仍可修改状态文件/插件源码/配置；真正隔离需要 OS 沙箱或独立账户（详见 `docs/SECURITY.md`）。

## 构建与运行

- server 与 TUI 是 TypeScript，由 OpenCode 运行时加载。
- GUI 入口由 `vite.config.ts` 中 `@opencode/plugin/gui/vite` 的 `gui()` 预设构建到 `dist/gui-experimental.cjs`；同一 CJS 文件在窗口进程运行 `setup`，在 Electron 主进程运行 `main`。
- `package.json` 的 `exports` 暴露 `.`、`./tui`、`./gui-experimental`、`./rpc`；全局 `opencode.json(c)` 中一个 entry 加载全部部分。
- 新增或重命名 `main(ctx)` 中提供的 Ipc 方法后，Electron 主进程可能仍持有旧版 provider；需完全退出并重新打开 OpenCode Desktop（或切换插件开关）重新注册，窗口 UI 重载本身不足以保证刷新主进程方法。

## 架构级限制

- GUI API 标记为 experimental，升级 OpenCode 后需重建并回归。
- Desktop 主进程 Ipc 方法集合在旧主进程未重启时可能与窗口契约不一致，表现为 `Ipc "...admin" is unavailable: no method "..."`。
- Windows Hello 依赖 Windows PowerShell 5.1 WinRT 投影。
- canonical 身份是 OCU 进程名级，不是二进制签名级。
- TUI 使用原生列表与可见 PIN prompt，PIN 设置入口在 Desktop 设置页；TUI 完整流程尚未实机验收。
