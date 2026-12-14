# 安全默认约束

本项目的安全目标是：**没有明确允许，就不让 agent 操作应用**；无法确定目标应用、无法完成授权或 PIN/系统验证失败时必须 fail closed。

## 认证与授权约束

- 鉴权入口是 server 插件的 `tool.execute.before`。Code Mode 内的 OCU 子调用同样经过该 hook。
- 仅 `list_apps` 与 `list_windows` 豁免；`get_app_state`（截图/界面内容）和所有操作类工具都需要授权。
- 任何匹配 OCU 命名空间、但缺少合法 `app` 字符串的调用直接拒绝。
- 未经授权或授权失败时抛错，仅失败当前工具调用；错误信息包含拒绝理由。
- 不依赖原生 `ctx.permission` 弹窗（只有 once/always/reject 三选项，不能表达本插件五选项）。

## 应用身份与策略键

- 持久策略只允许按 canonical `process:<进程名>` 保存，不接受原始字符串。
- PID 每次实时映射到运行中进程；不会把 PID 作为策略键，避免 PID 复用提权。
- 无法唯一解析、匹配多个进程或 OCU CLI 不可用时 fail closed，不弹窗、不持久化。
- 已知边界：身份是进程映像名级，不校验可执行文件路径或签名；同名进程可能共享策略。

## 策略优先级与存储

- 优先级固定为：全局 deny > 全局 allow > session allow > 询问。
- “本session允许”只存内存，按 root session 隔离，插件重载/服务重启清空；全局策略与 PIN 状态存 `~/.local/share/opencode/ocu-auth/state.json`。
- 状态文件写入使用锁文件 + 原子 rename；JSON 损坏或启用中的 PIN 配置损坏时读取抛错并 fail closed，不会静默禁用 PIN 或忽略拒绝策略。
- 授权响应写入全局策略失败时返回错误、不结算请求。
- 只有 claim 成功的 `clientID` 可以提交决策/取消；其他客户端、迟到或重复响应全部拒绝。

## PIN 认证

- 启用 PIN 后，允许类决策（完全允许、本session允许、本次允许）必须输入 PIN，server 端校验后才应用决策；未启用时不需要。
- 拒绝类决策（拒绝、以后都拒绝）无需 PIN，server 不校验 PIN、不累计错误次数；它们只减少权限，不授予访问。
- PIN 只保存随机盐与 scrypt 派生哈希（N=16384, r=8, p=1, keylen=64），不保存明文；哈希不通过 RPC/IPC 返回给界面。
- 修改 PIN 必须先验证当前 PIN；关闭 PIN 认证必须二选一：输入当前 PIN，或通过一次 Windows 安全验证（Windows Hello / PIN / 指纹）；enable/change 校验长度 4～64 字符。
- 同一授权请求连续 5 次允许操作的 PIN 错误后自动拒绝本次调用；错误 PIN 不结算请求，但不会无限重试。
- 弹窗关闭、选择取消或未输入 PIN 取消走 `cancel` 路径：只允许拒绝本次且不需要 PIN（fail closed，不授予权限），避免请求悬挂。

## Windows 安全验证、关闭 PIN 与策略撤销

- 管理方法 `listPolicies` / `revokePolicy` 已从 HTTP RPC 移除；Desktop 设置页经 Electron 主进程 Ipc 访问本地管理服务，TUI 直接调用本地管理服务。
- 撤销任意全局策略（无论 PIN 是否启用）都直接删除，不需要 PIN，也不触发 Windows 安全验证；策略只表示允许/拒绝规则，不授予额外管理权限。
- 关闭 PIN 认证必须完成一次二选一验证：在关闭对话框中输入当前 PIN（`disablePin`），或通过 Windows 安全验证（`disablePinWithHello` 调用 `UserConsentVerifier.RequestVerificationAsync`，Windows Hello / PIN / 指纹）。两条路径只需通过其一；验证失败、取消或不可用时不关闭 PIN。若 Desktop 主进程仍运行旧版插件导致 `disablePinWithHello` 不可用，界面会提示重启 Desktop，此时仍可使用当前 PIN 完成关闭。
- 启用 PIN、修改 PIN、关闭 PIN 的三个入口中，修改 PIN 仍需当前 PIN；关闭 PIN 时 PIN 输入框与 Windows Hello 按钮并列展示。
- 插件不接触生物特征数据，仅接收操作系统的通过/失败结果。
- Windows 安全验证通过 PowerShell 5.1 WinRT 投影执行，命令与原因通过固定脚本与环境变量传递，不拼接用户输入。

## 外部进程调用与供应链安全

- canonical 解析调用本机 `open-computer-use` 原生可执行文件，参数由 Node `spawn` 直接传递，不把模型输入的 `app` 交给 `cmd.exe` 解释。
- 依赖固定 OpenCode/Plugin 2.5.1，提交 `package-lock.json`；升级 GUI API 后重新构建并回归。
- 插件不读取、不记录用户 API key。

## 安全边界声明（重要）

- 当前插件是**插件级权限围栏**，不是对抗同一 OS 用户下恶意/完全失控 shell 进程的硬边界。具有同一用户完整权限的进程仍可直接修改 `state.json`、插件源码或 `opencode.json`，或通过 keylogging/UI 自动化窃取 PIN。
- 移除管理 RPC 与增加 PIN/Windows Hello 能防止普通模型通过 `opencode api` 直接列举/撤销策略或自我批准，并提高误用门槛，但不能替代 OS 级隔离。
- 若需要真正的安全边界，应将 agent/OpenCode server 放入受限账户或沙箱，禁止其写插件目录/状态文件/配置与访问本地管理接口，并由受保护用户/服务持有策略与授权 UI。
