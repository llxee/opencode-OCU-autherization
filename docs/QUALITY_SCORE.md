# 质量评分

用这份文档按产品区域和架构层次记录当前质量水位，方便持续知道最薄弱的地方在哪。

## 评分标准

- `A`：覆盖完整、行为稳定、文档清楚、运行风险低。
- `B`：整体可接受，但还有明确短板。
- `C`：能用，但需要针对性补强。
- `D`：脆弱、缺少规范，或很多行为尚未定义。

## 当前评分

| 区域 | 评分 | 原因 | 下一步 |
| --- | --- | --- | --- |
| 产品面 | B | 五选项、应用级策略、Desktop/TUI 双端、PIN 认证（允许操作需 PIN，拒绝无需 PIN）、弹窗展示应用名、关闭 PIN 二选一验证（当前 PIN 或 Windows Hello）、策略直接撤销和桌面设置页均已实现；Desktop 主流程已实机验收通过，TUI 完整流程与双客户端竞争尚未完整人工验收。 | 按 `docs/RELIABILITY.md` 补充 TUI 与多客户端实机验收。 |
| 架构文档 | A | `docs/ocu-authorization.md`、`docs/ARCHITECTURE.md` 等已同步共享状态文件、PIN/Hello、管理 IPC、交互 RPC 边界及旧主进程 Ipc 排查。 | 多 location 与 TUI 实测后补充细节。 |
| 测试 | B | 38 个单元测试覆盖 canonical、策略、队列/超时/lease、PIN 校验/锁定/取消、拒绝类决策免 PIN、文件锁/原子写、admin 管理、关闭 PIN 的当前 PIN / mock Windows Hello 二选一与策略直接撤销；Desktop 主流程已人工验收，缺少 TUI/Desktop 自动化 UI 测试。 | 补充 TUI 实机验收与 smoke 脚本，必要时覆盖 UI 自动化。 |
| 可观测性 | C | 有 `[ocu-auth]` 日志前缀、RPC 只读检查和错误提示；没有结构化审计日志。 | 如需审计，增加不记录敏感输入的策略/PIN 操作日志。 |
| 安全 | B | 移除管理 RPC、允许操作 PIN 校验（拒绝免 PIN）、关闭 PIN 的二选一验证（当前 PIN 或 Windows Hello）、策略直接撤销、fail closed、状态文件锁与损坏检测均已落实；同一 OS 用户 shell 仍可修改状态文件/插件源码。 | 评估操作系统沙箱/受限账户隔离，或独立受保护授权服务。 |
| 构建与发布 | C | 本地构建、typecheck、测试通过；无发布流水线，GUI API 为 experimental。 | 接入最小 CI（typecheck + test + build）并固定依赖。 |
