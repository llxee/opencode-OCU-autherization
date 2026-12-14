# Open Computer Use 应用级鉴权插件

本文档说明 `opencode-ocu-authorization` 的目标、架构、授权语义、PIN/Windows 安全验证、运行流程、配置方式、验证结果和已知边界。它是这个仓库的主要设计与使用文档。

## 1. 目标与范围

插件为 OpenCode 中的 [Open Computer Use](https://www.npmjs.com/package/open-computer-use) MCP 工具提供**按应用程序**的鉴权，支持 OpenCode Desktop 与 TUI。

已确认的需求：

- **最小授权单位是应用程序**，不是单次工具调用或单个窗口。
- 五个授权选项：完全允许、本session允许、本次允许、拒绝（可附理由）、以后都拒绝（可附理由）。
- “完全允许”和“以后都拒绝”作用于**全局所有项目、所有 agent**。
- `list_apps` 和 `list_windows` 不需要鉴权；`get_app_state` 以及所有其他带 `app` 的 OCU 工具都需要鉴权。
- 同时兼容 OpenCode Desktop 和 TUI。
- 应用身份必须规范化：PID、大小写变体、应用名别名不能绕过持久策略；无法唯一解析时按安全默认拒绝。
- 可选启用 **PIN 认证**：启用后每次允许操作都必须输入 PIN，拒绝操作无需 PIN；未启用时都无需输入。
- **管理类操作不再暴露为 HTTP RPC**；Desktop 设置页通过 Electron 主进程 IPC 操作本地状态，TUI 直接在本地调用同一管理服务。
- 撤销全局策略（包括“完全允许”）直接生效，无需 PIN 或 Windows 安全验证。
- 关闭 PIN 认证必须进行一次**二选一验证**：输入当前 PIN，或通过 **Windows 安全验证**（Windows PIN / 指纹 / Windows Hello）。

### 鉴权范围

| OCU 工具 | 是否鉴权 | 说明 |
| --- | --- | --- |
| `list_apps` | 否 | 仅枚举运行中的应用，用于发现目标 |
| `list_windows` | 否 | 用户明确豁免，仅枚举窗口元数据 |
| `get_app_state` | 是 | 包含窗口截图和无障碍树 |
| `click` | 是 | 操作应用 |
| `perform_secondary_action` | 是 | 操作应用 |
| `scroll` | 是 | 操作应用 |
| `drag` | 是 | 操作应用 |
| `type_text` | 是 | 操作应用 |
| `press_key` | 是 | 操作应用 |
| `set_value` | 是 | 操作应用 |
| 未来新增的 OCU 工具 | 是 | 默认鉴权；缺少 `app` 时 fail closed |

插件通过 server 插件的 `tool.execute.before` 拦截，Code Mode 内的每次 MCP 子调用也会经过该 hook，不会绕过鉴权。

## 2. 总体架构

```mermaid
flowchart LR
  Model[Agent / Code Mode] --> Hook[Server 插件 execute.before]
  Hook --> Resolver[CanonicalAppResolver]
  Resolver --> OCUCLI[open-computer-use CLI 只读查询]
  Hook --> Coordinator[AuthorizationCoordinator]
  Coordinator --> Policies[PolicyStore]
  Coordinator --> PinPin[PinService]
  Policies --> State[(共享状态文件 state.json)]
  PinPin --> State
  Coordinator <-->|RPC methods / events| RPC[ocu-auth RPC]
  RPC <-->|claim / heartbeat / respond / cancel| GUI[OpenCode Desktop GUI]
  RPC <-->|claim / heartbeat / respond / cancel| TUI[TUI 插件]
  GUI --> Dialog[五按钮 + 应用名 + PIN 弹窗]
  TUI --> Select[五选项列表 + 应用名 + 理由/允许类 PIN 输入]
  GUI <-->|Electron main IPC| GUIMain[Desktop 主进程管理服务]
  GUIMain --> Admin[admin.ts]
  TUI --> Admin
  Admin --> State
  Admin -->|关闭 PIN 认证二选一| Hello[Windows Hello WinRT]
```

### 代码结构

```text
.
├─ package.json
├─ vite.config.ts              # GUI bundle 构建配置（@opencode/plugin/gui/vite）
├─ vitest.config.ts            # 单元测试配置（node 环境）
├─ tsconfig.json
├─ src/
│  ├─ index.ts                 # server 插件入口：hook、RPC 注册、清理
│  ├─ rpc.ts                   # 共享交互 RPC 契约（仅授权交互，不含管理方法）
│  ├─ decisions.ts             # 五种授权选项及中文标签/说明
│  ├─ tools.ts                 # OCU 工具识别、app 读取、root session 解析
│  ├─ canonical.ts             # canonical app 解析与 OCU CLI 调用
│  ├─ state-file.ts            # 共享状态文件：策略 + PIN 配置、文件锁与原子写
│  ├─ pin.ts                   # PIN 校验、scrypt 哈希与验证
│  ├─ policy.ts                # PolicyStore、session 内存策略、优先级
│  ├─ coordinator.ts           # 串行队列、claim/心跳/超时/PIN 验证/决策落盘
│  ├─ admin.ts                 # PIN 管理（关闭 PIN 支持当前 PIN 或 Windows Hello 二选一）、策略列表与直接撤销
│  ├─ admin-ipc.ts             # Desktop 窗口 ↔ 主进程的管理 IPC 契约
│  ├─ windows-hello.ts         # Windows 安全验证（WinRT UserConsentVerifier）
│  ├─ agent.ts                 # Desktop/TUI 共用客户端 RPC 桥
│  ├─ gui.tsx                  # Desktop 弹窗、设置页、命令、主进程 IPC 实现
│  └─ tui.ts                   # TUI 选择列表、理由/PIN 输入、/ocu-auth 命令
├─ dist/
│  └─ gui-experimental.cjs     # Vite 构建产物（本地插件运行时需要）
├─ tests/                      # 38 个单元测试
└─ docs/                       # 项目文档
```

包入口通过 `package.json` 的 `exports` 暴露：

```json
{
  ".": "./src/index.ts",
  "./tui": "./src/tui.ts",
  "./gui-experimental": "./dist/gui-experimental.cjs",
  "./rpc": "./src/rpc.ts"
}
```

在全局 `opencode.json(c)` 的 `plugins` 中添加一次该插件目录，一个 entry 会同时加载 server、TUI 和 GUI 部分。

## 3. 共享状态文件

全局策略和 PIN 配置存放在：

```text
~/.local/share/opencode/ocu-auth/state.json
```

Windows 上即 `C:\Users\<user>\.local\share\opencode\ocu-auth\state.json`。可通过环境变量 `OCU_AUTH_STATE_FILE` 指定完整路径，或通过 `OCU_AUTH_STATE_DIR` 指定目录。

结构示例：

```json
{
  "version": 1,
  "policies": {
    "process:msedge": {
      "effect": "deny",
      "appName": "msedge",
      "reason": "不要操作浏览器",
      "updatedAt": 1797250000000
    }
  },
  "pin": {
    "enabled": true,
    "salt": "...",
    "hash": "...",
    "keylen": 64,
    "N": 16384,
    "r": 8,
    "p": 1,
    "updatedAt": 1797250000000
  }
}
```

- 写入通过锁文件（`state.json.lock`）串行化，再写入临时文件并原子 `rename`，避免 server、Desktop 主进程和 TUI 之间的并发覆盖。
- PIN 只存 scrypt 派生哈希与随机盐，不存明文；`hash`/`salt` 只存在于主进程/TUI/server 的 Node 环境，不会通过 IPC 或 RPC 返回给界面。
- 如果状态文件 JSON 无效或 `pin.enabled=true` 但配置损坏，读取直接抛错并 fail closed，不会静默禁用 PIN 或忽略拒绝策略。
- 全局策略每次鉴权都从文件读取，跨 location 插件实例即时生效。

## 4. 应用程序身份规范化

OCU 的 `app` 输入可以由运行时解析为应用名或 PID。实测 `list_apps` 返回的格式类似：

```text
msedge -- msedge [running, pid=22828, window=...]
Taskbar -- explorer [running, pid=15220, window=...]
```

如果直接按原始字符串做策略键，会出现：

- `msedge`、`MSEdge`、`22828` 被视为三个不同应用；
- 为 PID 保存“完全允许”后，PID 被系统复用给其他程序时会发生错误放行；
- “以后都拒绝”后换一种写法仍可弹窗并可能被用户误允许。

因此 server 插件在查询策略前执行 canonical 解析：

1. 去除首尾空白；空值直接拒绝。
2. 通过 `open-computer-use call list_apps` 读取运行中应用的 `displayName`、`processName`、`pid`。
3. 对应用名/别名按忽略大小写和 `.exe` 后缀匹配到 `processName`；对纯数字 PID 找到对应进程名。
4. 无法直接匹配时，尝试 `list_windows` 取得窗口 PID，再映射到进程名。
5. 如果匹配到多个不同进程，或无法解析，抛错并按安全默认拒绝本次调用，不弹授权窗，也不允许保存永久策略。
6. 策略键统一为 `process:<小写进程映像名>`（例如 `process:msedge`）。弹窗同时展示规范应用名和原始输入。

说明与边界：

- `Taskbar` 在 `list_apps` 中映射到 `explorer` 进程，因此与 `explorer` 共用应用级策略。
- 应用身份是 OCU 视角下的进程映像名，不是代码签名或可执行文件完整路径校验；同名恶意进程理论上仍可能冒用同一进程名。
- `open-computer-use` CLI 路径自动解析：Windows 上优先使用 PATH 中的 `open-computer-use.exe`，否则从 npm 全局 `.cmd` 包装器定位 `node_modules/open-computer-use/dist/windows/<arch>/open-computer-use.exe`，不通过 `cmd.exe` 拼接不可信参数。也可用插件选项 `ocuBin` 或环境变量 `OCU_AUTH_OCU_BIN` 指定。
- canonical 查询有短期缓存；PID 每次实时解析，应用名缓存默认 10 秒、`list_apps` 快照默认 5 秒。缓存未命中会强制刷新一次。
- 非 Windows 平台默认直接调用 PATH 中的 `open-computer-use`。

## 5. 五种授权选项与策略优先级

### 选项语义

| 值 | 界面标签 | 行为 |
| --- | --- | --- |
| `allow_always` | 完全允许 | 写入全局 `allow`，今后所有项目、所有 session、所有 agent 直接放行该应用 |
| `allow_session` | 本session允许 | 写入当前 root session 的内存允许集合，包含其子 session，不再弹窗 |
| `allow_once` | 本次允许 | 只放行当前这一次工具调用 |
| `deny_once` | 拒绝 | 只拒绝当前调用，可附理由；理由通过 `Tool.Error` 返回给模型 |
| `deny_always` | 以后都拒绝 | 写入全局 `deny` 和可选理由，后续自动拒绝并复用理由 |

### 优先级

```text
全局 deny  >  全局 allow  >  本 session allow  >  询问用户
```

“本session允许”只保存在当前 server 进程内存中，按 `rootSessionID` 存储；子 session 通过 `Session.Info.parentID` 向上找到 root session。插件重载或服务重启后清空。

## 6. PIN 认证与 Windows 安全验证

### 启用 PIN

- Desktop 设置页“Open Computer Use 授权”在 PIN 未启用时显示 **启用 PIN** 按钮。
- 点击后输入 PIN 并确认（4～64 个字符），主进程生成 scrypt 哈希写入共享状态文件。
- 启用后，**允许类操作**（完全允许、本session允许、本次允许）必须在授权弹窗/提示中输入 PIN，由 server 端校验后才应用决策。
- **拒绝类操作**（拒绝、以后都拒绝）**无需 PIN**：server 不校验 PIN、不累计错误次数；拒绝只减少权限，不授予访问。
- 未启用 PIN 时不需要输入 PIN。
- TUI 授权时同样会在选择允许类选项后弹出 PIN 输入提示（TUI 原生 prompt 不以掩码显示输入）。

### 关闭与修改 PIN

- PIN 启用后，设置页展示 **修改 PIN** 和 **关闭 PIN 认证**。
- **修改 PIN** 必须先输入当前 PIN，再设置新 PIN。
- **关闭 PIN 认证**必须进行一次二选一验证，两条路径任选其一：
  1. 在关闭对话框中输入当前 PIN，点击“使用当前 PIN 关闭”；
  2. 点击“使用 Windows Hello 验证关闭”，通过 Windows 安全验证（`UserConsentVerifier.RequestVerificationAsync`，Windows Hello / Windows PIN / 指纹）。
  只有所选路径验证通过才关闭 PIN；取消、失败或不可用时不修改状态，另一条路径仍可继续使用。
- 允许操作的 PIN 输入错误不会结算请求；同一请求连续 5 次错误由 server 直接拒绝当前工具调用，防止暴力尝试。
- 拒绝类决策、弹窗关闭、用户取消选择或未输入 PIN 取消时都无需 PIN：拒绝类只减少权限，`cancel` 交互路径只允许拒绝本次调用（fail closed），均不会授予任何权限。
- Windows 安全验证通过 Windows PowerShell 5.1 的 WinRT 投影执行；验证提示由操作系统提供，本插件不接触生物特征数据。

### 撤销策略

- 无论 PIN 是否启用，设置页/TUI 点击全局策略的“撤销”都直接删除对应策略，不要求 PIN，也不触发 Windows 安全验证。
- 撤销与关闭 PIN 认证是相互独立的操作：需要关闭 PIN 时走上一节的二选一验证。

## 7. 并发、排队与超时

所有授权请求进入 server 侧的全局串行队列，任何时刻最多只有一个弹窗处于“等待认领/已认领”状态。

关键规则：

- **排队后重新检查策略**：请求取得弹窗权前重新读取全局策略和 session 允许；若前面的请求已让用户选择“完全允许/本session允许”，后续请求直接放行。
- **先到先得 Claim**：客户端监听 `requested` 事件并调用 `claim`；只有第一个成功认领的客户端显示弹窗。
- **活跃 session 优先**：匹配 `rootSessionID`/`sessionID` 立即认领，其他客户端等待默认 800ms 宽限期。
- **Claim 超时**：默认 5 秒内没有客户端认领则 fail closed。
- **心跳与 Lease**：默认每 8 秒心跳、25 秒 lease；客户端崩溃后重新广播请求供其他客户端接管，旧客户端迟到响应被拒绝。
- **响应超时**：认领后默认 5 分钟未完成选择则拒绝并发送 `settled(timeout)`。
- **队列超时**：默认 10 分钟。
- **插件卸载/重载清理**：cleanup 取消所有 pending/queued 请求、清理计时器、发送 `settled(cancelled)` 并清空内存 session 允许。
- **事件补拉**：客户端启动/重连后轮询 `listPending`，弥补 live-only 事件丢失。
- **多 location 路由**：客户端记录事件 `location.directory`，后续 `claim/heartbeat/respond/cancel` 与轮询传入 `{ location: { directory } }`。

## 8. 客户端体验

### OpenCode Desktop（GUI）

- 模态弹窗的标题、描述和正文顶部横幅都明确显示请求应用名，正文同时展示原始输入、工具、agent、session 标题、选项说明、拒绝理由输入框。
- 底部五个真实按钮：**完全允许、本session允许、本次允许、拒绝、以后都拒绝**；启用 PIN 后额外显示密码输入框，仅允许类按钮需要填写 PIN，拒绝类按钮无需填写。
- Escape/点击外部关闭按 `cancel` 处理（拒绝本次、无需 PIN）；提交失败且弹窗已关闭时也会 `cancel` 回退，避免悬挂。
- 收到 `settled` 时关闭对应弹窗并显示必要 toast。
- 设置页：
  - PIN 未启用：显示 **启用 PIN**。
  - PIN 已启用：显示 **修改 PIN**、**关闭 PIN 认证**，并对每个全局策略显示 **撤销**。撤销策略直接生效；“关闭 PIN 认证”对话框同时提供当前 PIN 输入框与“使用 Windows Hello 验证关闭”按钮，二选一通过即可关闭。
  - 关闭 PIN 对话框会明确列出两种验证方式；Windows Hello 取消/失败时错误显示在对话框内且 PIN 仍保持启用，仍可改用当前 PIN 关闭。
  - 全局策略列表、理由、更新时间；`pinEnabled` 仅从主进程读取，不暴露哈希。
- 设置页与主进程通过插件内部 Ipc 通信，不使用 HTTP RPC；命令面板“Open Computer Use 授权策略”跳转到设置页。

### TUI

- 使用原生 `dialog.select` 展示五个选项（按允许/拒绝分组），标题与占位说明显示请求应用名，默认高亮 `本次允许`。
- 拒绝类后弹出含应用名的可选理由 prompt，不要求 PIN；允许类在启用 PIN 时弹出含应用名的 PIN prompt。PIN 错误可重试，连续错误达到 server 上限后请求被拒绝；取消 PIN 输入走 `cancel` 拒绝本次。
- 取消选择或弹窗被替换且请求未结算时调用 `cancel`，只拒绝不放行。
- 收到 `settled` 且自己的对话框仍打开时才 `dialog.clear()`，并处理事件顺序导致的再打开请求。
- `/ocu-auth`（别名 `/ocu-policies`）：直接读取本地状态文件列出策略；选择并确认后调用与 Desktop 相同的管理服务直接撤销，PIN 启用时也不会触发 Windows 安全验证。PIN 的启用/修改/关闭目前通过 Desktop 设置页完成；关闭 PIN 的二选一验证在 Desktop 关闭对话框中进行。

## 9. RPC 契约（仅交互）

RPC id：`ocu-auth`。**管理方法 `listPolicies` / `revokePolicy` 已从 RPC 移除**，调用会返回 `rpc.method_not_found`。

### 方法

| 方法 | 输入 | 输出 | 说明 |
| --- | --- | --- | --- |
| `listPending` | `{}` | `{ requests: PendingRequestInfo[] }` | 补拉未结束且已提供/已认领的请求 |
| `claim` | `{ requestID, clientID, kind }` | `{ ok, request?, error? }` | 认领当前 active 请求；只有第一个成功 |
| `heartbeat` | `{ requestID, clientID }` | `{ ok, error? }` | 刷新 lease |
| `respond` | `{ requestID, clientID, decision, reason?, pin? }` | `{ ok, error?, code? }` | 提交五选一决策；启用 PIN 时仅允许类决策必须带正确 `pin`，拒绝类无需 `pin` |
| `cancel` | `{ requestID, clientID, reason? }` | `{ ok, error? }` | fail-closed 取消/关闭，仅拒绝本次，不需要 PIN |
| `release` | `{ clientID }` | `{ ok }` | 客户端卸载时释放 claim 并重发请求 |

`PendingRequestInfo` 包含 `pinEnabled: boolean`，用于让客户端决定是否显示/询问 PIN。

`respond` 错误 `code` 可为 `pin_required`、`pin_invalid`、`pin_locked`（连续错误锁定的请求会被自动拒绝）。

### 事件

| 事件 | 数据 | 说明 |
| --- | --- | --- |
| `requested` | `PendingRequestInfo` | 有新的或重新广播的待认领请求 |
| `settled` | `{ requestID, outcome, decision?, reason? }` | 请求结束/失效/被释放，客户端关闭对应弹窗 |

`outcome` 取值：`responded`、`unavailable`、`timeout`、`cancelled`、`claim_expired`、`released`。

## 10. 安装与配置

### 安装依赖并构建

```bash
npm install
npm run typecheck
npm test
npm run build
```

构建产物是 `dist/gui-experimental.cjs`（单个 CommonJS 文件）。server 和 TUI 直接由 OpenCode 运行时加载 TypeScript。

### 在全局配置中启用

编辑全局 `opencode.json(c)` 的 `plugins`：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "oh-my-opencode-slim",
    "@tarquinen/opencode-dcp@latest",
    "C:/path/to/opencode-OCU-autherization"
  ]
}
```

注意事项：

- 该插件应放在非自动发现目录，只通过 `plugins` 显式引用，避免重复加载。
- Desktop 只在全局 `opencode.json(c)` 中读取 GUI 部分；TUI 自动加载 server 已加载插件的 `./tui` 部分，无需写入 `cli.json`。
- 修改 server 代码后需要重载配置或重启服务；仅重建 GUI bundle 时 OpenCode 会自动重载 GUI 部分，但 server 部分不会重启。
- 新增或重命名 Desktop 主进程 Ipc 方法（`main(ctx)` 中 `ctx.provide` 的方法）后，如果窗口 UI 已更新但 Electron 主进程仍在运行旧版插件，会报 `Ipc "opencode-ocu-authorization.admin" is unavailable: no method "..."`。此时需完全退出并重新打开 OpenCode Desktop，或在 Settings → Extensions → Plugins 中关闭再启用本插件；界面已将该错误转换为中文重启提示，且仍可用当前 PIN 关闭 PIN 认证。
- 当前工具名匹配规则面向 MCP server 名称 `open-computer-use`；若重命名了 MCP server 需要扩展匹配。

### 插件选项

可作为 `{ "package": "<插件绝对路径>", "options": { ... } }` 传入：

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `ocuBin` | 自动解析 | 指定原生 `open-computer-use` 可执行文件路径 |
| `claimTimeoutMs` | `5000` | 等待客户端认领的超时 |
| `responseTimeoutMs` | `300000` | 用户响应超时（5 分钟） |
| `leaseTimeoutMs` | `25000` | 客户端心跳 lease 超时 |
| `queueTimeoutMs` | `600000` | 排队超时（10 分钟） |

客户端也读取 `claimGraceMs`（默认 `800`）、`pollIntervalMs`（默认 `2000`）、`heartbeatIntervalMs`（默认 `8000`）。

## 11. 验证记录

自动化验证：

- `npm run typecheck`：通过。
- `npm test`：6 个测试文件、38 个用例全部通过，覆盖 canonical、策略、队列/超时/lease、允许操作 PIN 校验与锁定、拒绝类决策免 PIN、cancel 路径、文件锁与原子写、admin PIN 修改/当前 PIN 关闭/Windows Hello 关闭（注入 mock 验证取消失败不关闭）、PIN 启用时策略直接撤销、客户端 agent。
- `npm run build`：生成 `dist/gui-experimental.cjs`（36.43 kB）。
- 管理 RPC 移除验证：`/api/rpc/ocu-auth/listPolicies` 与 `/api/rpc/ocu-auth/revokePolicy` 返回 `rpc.method_not_found`；`/api/rpc/ocu-auth/listPending` 正常。
- Windows Hello 可用性检查：本机 `UserConsentVerifier.CheckAvailabilityAsync` 返回 `Available`。
- 实机 OCU 调用在 Code Mode 中被 hook 拦截；`list_windows` 豁免正常。

Desktop 真实交互验收（2026-12-14）：

- PIN 未启用：`msedge` 的拒绝（含理由）与本session允许、`explorer` 的本次允许/以后都拒绝（含理由）/撤销/完全允许、自动放行/自动拒绝及设置页“撤销”均已验证；测试后通过 reload 清空内存 session 允许与旧策略。
- 启用 PIN 后：允许类操作弹窗显示 PIN 输入，输入正确 PIN 可授权，错误 PIN 被拒绝；拒绝类操作（拒绝/以后都拒绝）无需 PIN，拒绝理由正常回传模型。
- 授权弹窗标题、描述与正文横幅显示请求应用名，Desktop 已实机确认。
- PIN 启用时设置页“撤销”策略直接生效，不要求 PIN 也不触发 Windows 安全验证。
- 关闭 PIN 认证对话框的当前 PIN 与“使用 Windows Hello 验证关闭”两条路径已实机验证；Windows Hello 取消/失败不关闭 PIN 的行为由注入 mock 的单元测试覆盖。
- 过程中遇到旧主进程报 `Ipc "opencode-ocu-authorization.admin" is unavailable: no method "disablePinWithHello"`：确认构建产物与 `ctx.provide` 均包含该方法，根因为 Electron 主进程仍持有旧版 Ipc provider；完全重启 OpenCode Desktop 后 Windows Hello 关闭 PIN 验证成功。窗口已加入中文重启提示。

尚未人工验收 / 仍由单元测试覆盖的场景：

- TUI 全流程交互（五选项选择、拒绝理由、允许类 PIN prompt、`/ocu-auth` 撤销）。
- Desktop/TUI 双客户端 claim 竞争、多 location 并发。
- 同一请求连续 5 次 PIN 错误自动锁定、提交失败/超时边界与插件重载清理（单元测试覆盖）。

## 12. 已知限制与安全边界

1. **插件级保障不是对同用户恶意 shell 的硬边界**：PIN/Windows Hello 提高了误用和直接 `opencode api` 操控的门槛，但具有同一 Windows 用户完整权限的进程仍可读取/修改 `state.json`、插件源码或 OpenCode 配置。真正安全需要把 agent/server 放入受限账户或沙箱，并保护状态文件、插件目录和本地管理接口的 OS 权限。
2. 应用身份基于进程映像名而非可执行文件路径/签名；更强身份可扩展 canonical 解析为路径/签名校验。
3. GUI API 为 experimental；升级 OpenCode 后需重新构建并回归 `ctx.dialogs`、`ui`、Ipc API。新增或重命名 Desktop 主进程 Ipc 方法（如 `disablePinWithHello`）后，如果窗口已更新但主进程仍报 `no method`，需要完全退出并重新打开 OpenCode Desktop（或在 Settings → Extensions → Plugins 中关闭再启用插件）以重新注册 `main(ctx)` 的 Ipc provider；单纯重载窗口不保证刷新已注册方法。
4. TUI 使用原生列表选择而非五个并排按钮；两个界面的弹窗标题/正文均显示请求应用名；TUI 的 PIN prompt 不以掩码显示输入且仅允许类操作要求 PIN；PIN 启用/修改/关闭入口暂只在 Desktop 设置页，TUI 负责鉴权时验证 PIN 与撤销策略。
5. canonical 解析依赖本机 `open-computer-use` CLI；找不到时所有需鉴权调用 fail closed，可用 `ocuBin` 修复。
6. Windows 安全验证依赖 Windows PowerShell 5.1 WinRT 接口；仅用于关闭 PIN 认证的二选一验证；非 Windows 环境或未配置 Windows Hello 时该路径返回明确错误且不关闭 PIN，仍可输入当前 PIN 关闭。
7. 旧版本写在 `ctx.storage` 中的策略未迁移到新的共享状态文件；升级时如存在旧策略需要重新建立或手动迁移。
8. 当前仅在 Windows + OpenCode 2.5.1 + OCU 1.1.7 实测；Desktop 主流程已验收，多 location 并发和 TUI 全流程仍需实机验收。
