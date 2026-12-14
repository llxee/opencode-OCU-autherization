## [2026-12-14 21:26] | Task: 实现 Open Computer Use 应用级鉴权插件

### 🤖 Execution Context

- **Agent ID**: `opencode`
- **Base Model**: `DeepSeek V4.1 Flash 1214`
- **Runtime**: `OpenCode 2.5.1 / Windows / Node v24.11.0`

### 📥 User Query

> 就用你推荐的方式吧，请你完成后整理为一份文档加入到这个项目内（`opencode-OCU-autherization`）。

前置确认：采用 canonical app 规范化层；TUI 使用原生五选项列表交互；Desktop 使用五按钮模态弹窗；全局策略跨项目跨 agent；`list_apps`/`list_windows` 豁免，其余 OCU 工具按应用鉴权。

### 🛠 Changes Overview

**Scope:** `opencode-ocu-authorization` 插件包（server / TUI / GUI / RPC）

**追加变更（2026-12-14 21:50，按用户安全要求）：**

- **移除管理用 RPC**：从 `OcuAuthRpc` 删除 `listPolicies` / `revokePolicy`；管理操作不再通过 `/api/rpc/ocu-auth/*` 暴露。验证 `opencode api` 调用两者返回 `rpc.method_not_found`。
- **共享状态文件**：新增 `src/state-file.ts`，将全局策略和 PIN 配置迁移到 `~/.local/share/opencode/ocu-auth/state.json`，使用跨进程锁文件与原子 rename；损坏的 JSON/启用中的 PIN 配置 fail closed。旧 `ctx.storage` 策略不自动迁移（当时为空）。
- **PIN 认证**：新增 `src/pin.ts`（scrypt 哈希/验证）；新增 `src/admin.ts` 管理 PIN 启用/修改/关闭；新增 `src/admin-ipc.ts` 作为 Desktop 窗口与主进程的 Ipc 契约，`gui.tsx` 增加 `main(ctx)` 提供管理实现；TUI 直接调用 `admin.ts`。
- **每次鉴权校验 PIN**：`PendingRequestInfo.pinEnabled` 随请求广播；Desktop 弹窗新增 PIN 密码输入框，TUI 增加 PIN prompt；server coordinator 在 `respond` 中对五个显式选项校验 PIN，连续 5 次错误自动拒绝；新增 `cancel` RPC 作为无需 PIN 的 fail-closed 取消/关闭路径（只能拒绝，不能放行）。
- **Windows 安全验证撤销**：新增 `src/windows-hello.ts`，通过 Windows PowerShell 5.1 WinRT `UserConsentVerifier.RequestVerificationAsync` 触发 Windows PIN/指纹/Windows Hello；PIN 启用时所有全局策略撤销必须系统验证通过；验证失败/取消不修改状态。本机 `CheckAvailabilityAsync` 返回 `Available`。
- **设置页更新**：PIN 未启用显示“启用 PIN”；启用后显示“修改 PIN”“关闭 PIN 认证”以及策略“撤销”；启用/修改/关闭 PIN 需输入当前 PIN（启用需两次输入新 PIN）；撤销在 PIN 启用时触发 Windows 安全验证。
- **测试与文档**：测试增至 6 个文件、35 个用例；同步重写 `docs/ocu-authorization.md`、`README.md`、`docs/ARCHITECTURE.md`、`docs/SECURITY.md`、`docs/RELIABILITY.md`、`docs/QUALITY_SCORE.md`。安全边界已明确：插件级 PIN/Hello/移除管理 RPC 不是对抗同用户恶意 shell 的硬边界。
- **待人工验收**：PIN 启用/修改/关闭、每次鉴权 PIN 输入（Desktop/TUI）、PIN 锁定、PIN 启用后撤销触发 Windows Hello 成功/取消、TUI `/ocu-auth` 全流程、Desktop/TUI 双客户端 claim 竞争。

**Key Actions:**

- 实现 `src/index.ts`：通过 `tool.execute.before` 拦截 OCU 工具，注册 `ocu-auth` RPC，并在 cleanup 时取消 pending 请求并注销 RPC。
- 实现 `src/canonical.ts`：调用本机 OCU CLI 和进程映射，把应用名/PID/窗口标题解析为 `process:<进程名>` 策略键；无法唯一解析时 fail closed。
- 实现 `src/policy.ts`：`ctx.storage` 全局策略（带版本、原子写队列）、内存 root-session 允许表与“全局 deny > 全局 allow > session allow > 询问”优先级。
- 实现 `src/coordinator.ts`：单弹窗串行队列、排队后策略复检、claim/心跳 lease/超时/重新广播、五种决策落盘、插件卸载取消与 settled 事件。
- 实现 `src/rpc.ts` 与 `src/agent.ts`：共享 RPC JSON Schema 契约；客户端轮询补拉、事件订阅、location 透传、claim/respond、心跳和 server 重启后 client 重建。
- 实现 `src/gui.tsx`：Desktop 五按钮授权弹窗、关闭/失败自动按拒绝处理、设置页全局策略列表与撤销、命令面板入口。
- 实现 `src/tui.ts`：原生五选项选择列表、拒绝理由输入、取消按拒绝处理、`/ocu-auth` 与 `/ocu-policies` 策略撤销命令。
- 添加 `vite.config.ts`、`tsconfig.json`、`vitest.config.ts`、`package.json`、`package-lock.json`，构建 `dist/gui-experimental.cjs`。
- 添加 25 个 Vitest 单元测试（canonical、policy、tools、coordinator、agent）。
- 编写并更新 `README.md`、`docs/ocu-authorization.md`、`docs/ARCHITECTURE.md`、`docs/SECURITY.md`、`docs/RELIABILITY.md`、`docs/QUALITY_SCORE.md`。
- 在全局 `opencode.json` 追加本地插件路径并执行 reload，验证 `opencode plugin list`、RPC 与 hook 实机生效。

### 🧠 Design Intent (Why)

- 原始 `app` 字符串存在 PID 复用和别名绕过持久策略的问题，因此必须先规范化为稳定进程身份。
- OpenCode 原生 permission 只有 once/always/reject，无法表达五种选择；使用 server 侧 coordinator + RPC + 各客户端原生弹窗组合。
- Desktop 的 `closable: false` 不能阻止 Escape/点击外部关闭，因此把非按钮关闭定义为 `deny_once`，避免悬挂或误放行。
- TUI 没有可定向关闭的 dialog handle，因此采用状态机、取消即拒绝、settled 时受控清理，避免误关其他弹窗。
- 全局串行队列避免多个弹窗堆叠；排队后复检策略确保“本session/完全允许”一次解决并发调用。
- 客户端 claim + 心跳 lease 处理多窗口竞争与客户端崩溃；轮询补拉弥补 live-only 事件丢失。

### 📁 Files Modified

- `package.json`
- `package-lock.json`
- `tsconfig.json`
- `vite.config.ts`
- `vitest.config.ts`
- `src/index.ts`
- `src/rpc.ts`
- `src/decisions.ts`
- `src/tools.ts`
- `src/canonical.ts`
- `src/policy.ts`
- `src/state-file.ts`
- `src/pin.ts`
- `src/admin.ts`
- `src/admin-ipc.ts`
- `src/windows-hello.ts`
- `src/coordinator.ts`
- `src/agent.ts`
- `src/gui.tsx`
- `src/tui.ts`
- `tests/canonical.test.ts`
- `tests/policy.test.ts`
- `tests/tools.test.ts`
- `tests/coordinator.test.ts`
- `tests/agent.test.ts`
- `tests/state-admin.test.ts`
- `README.md`
- `docs/ocu-authorization.md`
- `docs/ARCHITECTURE.md`
- `docs/SECURITY.md`
- `docs/RELIABILITY.md`
- `docs/QUALITY_SCORE.md`
- `docs/histories/2026-12/20261214-2126-ocu-authorization-plugin.md`

### ✅ 验证

- `npm run typecheck` 通过。
- `npm test`：5 个测试文件、25 个用例全部通过。
- `npm run build`：生成 `dist/gui-experimental.cjs`。
- `opencode plugin list` 显示本地插件；`/api/rpc/ocu-auth/listPolicies` 与 `listPending` 可调用；Code Mode 中 OCU 非法应用调用被 hook fail closed 拦截；`list_windows` 豁免正常返回。
- Desktop 人工验收通过：五选项（拒绝含理由、本session允许、本次允许、以后都拒绝含理由、完全允许）行为正确；全局拒绝/全局允许持久化与自动放行/拒绝正确；设置页撤销成功；测试后 reload 清空内存 session 允许并确认策略与 pending 为空。
- 待人工验收：TUI 交互、Desktop/TUI 双客户端 claim 竞争（单元测试已覆盖超时与 lease 逻辑）。

---

## [2026-12-14 22:05] | Task: 修复授权弹窗应用名与拒绝操作 PIN 要求

### 📥 User Query

> 是的，测试通过，但是我发现一个问题：授权请求的弹窗里不包含需要授权的app名字，导致可能无法辨认，请你往两个ui都添加上。
> 另外，两个拒绝操作不需要输入Pin，我刚才拒绝的时候也要求我输入pin，这是个设计失误请你修复

### 🛠 Changes Overview

- **弹窗显示应用名**：
  - Desktop（`src/gui.tsx`）：`ui.Dialog` 标题改为 `Open Computer Use 授权请求：<appName>`，描述包含应用名，正文顶部新增“请求应用 + appName”醒目横幅；PIN 输入框说明改为“允许操作必填，拒绝无需填写”。
  - TUI（`src/tui.ts`）：`dialog.select` 标题改为 `Open Computer Use 授权请求：<appName>`，占位说明显示 `请求应用 / 工具 / Agent`；拒绝理由 prompt 与允许类 PIN prompt 的标题/描述均包含应用名。
- **拒绝操作无需 PIN**：
  - `src/coordinator.ts`：`respond` 中 `requiresPin = !isDenyDecision(decision)`；仅允许类决策（完全允许、本session允许、本次允许）在启用 PIN 时校验 PIN；`deny_once`、`deny_always` 无需 PIN、不累计错误次数，即使传入错误 PIN 也不影响拒绝生效。
  - `src/tui.ts`：仅 `request.pinEnabled && !isDenyDecision(choice)` 时弹出 PIN prompt，拒绝类选择理由后直接提交。
  - 设置页说明同步为“允许操作需要 PIN，拒绝操作无需 PIN”。
- **测试**：`tests/coordinator.test.ts` 更新并新增用例，覆盖允许类需 PIN、错误 PIN 后拒绝仍成功、拒绝类不要求 PIN、`deny_always` 无 PIN 持久化；共 6 个测试文件、37 个用例。
- **文档**：同步更新 `README.md`、`docs/ocu-authorization.md`、`docs/ARCHITECTURE.md`、`docs/SECURITY.md`、`docs/RELIABILITY.md`、`docs/QUALITY_SCORE.md`。

### ✅ 验证

- `npm run typecheck` 通过。
- `npm test`：6 个测试文件、37 个用例全部通过。
- `npm run build`：生成 `dist/gui-experimental.cjs`（34.51 kB）。
- `opencode reload` 重载插件；待用户在 Desktop 实机复测弹窗应用名与拒绝免 PIN。

---

## [2026-12-14 22:15] | Task: 纠正撤销策略与关闭 PIN 认证的 Windows Hello 语义

### 📥 User Query

> 我检查了撤销pin验证这个路径，我发现你的理解有误：不是撤销完全允许需要验证，而是关闭pin验证需要进行一次二选一：输入当前pin或经过一次windows hello验证

### 🛠 Changes Overview

- **撤销全局策略不再验证**：`src/admin.ts` 的 `revokePolicyAsAdmin` 移除 PIN 启用时的 `verifyHello` 检查，任何情况下都直接删除策略；TUI `/ocu-auth` 与 Desktop 设置页的“撤销”均直接生效。
- **关闭 PIN 认证二选一**：
  - `src/admin.ts` 新增 `disablePinWithHello`：PIN 未启用返回错误；调用 `verifyWindowsHello("关闭 Open Computer Use 的 PIN 认证")`，仅 `ok: true` 才将 `pin` 置为 `{ enabled: false }`；取消/失败/不可用不修改状态。原 `disablePin(currentPin)` 保留为另一条路径。
  - `src/admin-ipc.ts` 新增 `disablePinWithHello` 管理 IPC 方法。
  - `src/gui.tsx`：`AdminClient` 与 Electron main 的 `ctx.provide` 接入 `disablePinWithHello`；`PinEditorDialog` 在 `mode="disable"` 时展示二选一提示与两个明确操作：“使用当前 PIN 关闭”和“使用 Windows Hello 验证关闭”，Hello 取消/失败时在弹窗内显示错误、PIN 保持启用，仍可改用当前 PIN。
  - 设置页与 `PinEditorDialog` 说明同步为“撤销全局策略直接生效；关闭 PIN 认证需输入当前 PIN 或通过 Windows 安全验证”；策略行不再显示撤销需要 Windows 验证；TUI 策略列表说明同步移除验证提示。
- **测试**：`tests/state-admin.test.ts` 更新 `revokePolicyAsAdmin` 用例为 PIN 启用时直接撤销且 `verifyHello` 调用 0 次；新增 `disablePinWithHello` 用例覆盖未启用 PIN、Hello 取消/失败不关闭、Hello 通过后关闭。共 6 个测试文件、38 个用例。
- **文档**：同步更新 `README.md`、`docs/ocu-authorization.md`、`docs/ARCHITECTURE.md`、`docs/SECURITY.md`、`docs/RELIABILITY.md`、`docs/QUALITY_SCORE.md`。

### ✅ 验证

- `npm test`：6 个测试文件、38 个用例全部通过。
- `npm run typecheck` 通过。
- `npm run build`：生成 `dist/gui-experimental.cjs`（35.96 kB）。
- `opencode reload` 重载插件；待用户在 Desktop 设置页实机验证：撤销策略直接生效；关闭 PIN 对话框可用当前 PIN 或 Windows Hello 任一方式关闭，取消/失败保持 PIN 启用。

> 说明：本节 21:50 条目中“每次鉴权校验 PIN”“PIN 启用时撤销策略触发 Windows 安全验证”的旧描述已被 22:05 与 22:15 两节修正取代；最终语义以 22:15 及以下收尾记录为准。

---

## [2026-12-14 22:16] | Task: 排查旧主进程 Ipc 报错并收尾文档与验收

### 📥 User Query

> Ipc "opencode-ocu-authorization.admin" is unavailable: no method "disablePinWithHello" 使用hello关闭的时候出现这个错误，请你检查
>
> 非常好，请你更新项目中的文档，然后我们就可以结束本次插件kickstart了

### 🛠 Changes Overview

- **旧主进程 Ipc 报错排查**：
  - 检查 `src/admin-ipc.ts`、`src/gui.tsx` 的 `ctx.provide` 与 `dist/gui-experimental.cjs`，确认契约与实现均包含 `disablePinWithHello`。
  - 根因：Desktop 窗口已加载新版界面，但 Electron 主进程仍在使用旧版插件 bundle，已注册的 Ipc provider 缺少新增方法。
  - `src/gui.tsx` 新增 `adminErrorText`，将 `no method "disablePinWithHello"` 及 `opencode-ocu-authorization.admin` unavailable 错误转换为中文提示：完全退出并重新打开 OpenCode Desktop，或在 Settings → Extensions → Plugins 中关闭再启用插件；同时提示仍可使用当前 PIN 关闭 PIN 认证。
  - 完全重启 Desktop 后，用户在关闭 PIN 对话框点击“使用 Windows Hello 验证关闭”成功，实机验收通过。
- **文档收尾**：
  - 更新 `README.md`、`docs/ocu-authorization.md`、`docs/ARCHITECTURE.md`、`docs/SECURITY.md`、`docs/RELIABILITY.md`、`docs/QUALITY_SCORE.md`：补充当前状态、Desktop 最终验收结果、未实机验收的 TUI/多客户端范围、旧主进程 Ipc 排查与重启要求。
  - 统一最终语义：拒绝类决策无需 PIN；撤销全局策略直接生效、不要求 PIN/Windows 验证；关闭 PIN 认证必须二选一（当前 PIN 或 Windows Hello）；旧版 21:50 描述已被后续修正取代。

### ✅ 验证与最终状态

- `npm run typecheck` 通过。
- `npm test`：6 个测试文件、38 个用例全部通过。
- `npm run build`：生成 `dist/gui-experimental.cjs`（36.43 kB）。
- `opencode reload` 重载配置；Desktop 实机验收通过：五选项与 canonical 策略、自动放行/拒绝、弹窗显示应用名、PIN 启用后允许需 PIN/拒绝免 PIN、设置页策略直接撤销、关闭 PIN 认证的当前 PIN 与 Windows Hello 二选一。
- 尚未完整人工验收：TUI 全流程、Desktop/TUI 双客户端 claim 竞争、多 location 并发；相关逻辑由单元测试覆盖。
- 本次插件 kickstart 收尾完成，当前无待改代码。
