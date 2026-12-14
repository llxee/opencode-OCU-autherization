import { Plugin } from "@opencode/plugin/tui"
import { getAdminState, revokePolicyAsAdmin } from "./admin"
import { AuthAgent, type AgentSettledInfo, type RpcCapableClient } from "./agent"
import { DECISION_DESCRIPTIONS, DECISION_KINDS, DECISION_LABELS, isDenyDecision, type DecisionKind } from "./decisions"
import type { PendingRequestInfo } from "./rpc"
import type { PolicyView } from "./state-file"

type UiState = {
  requestID: string
  phase: "select" | "prompt" | "submitting"
  serverSettled: boolean
}

function optionNumber(options: Readonly<Record<string, unknown>>, key: string, fallback: number): number {
  const value = options[key]
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback
}

export default Plugin.define({
  id: "opencode-ocu-authorization",
  async setup(context) {
    let uiState: UiState | undefined
    let queuedRequest: PendingRequestInfo | undefined

    const toast = (variant: "info" | "success" | "warning" | "error", title: string, message: string) => {
      try {
        context.ui.toast.show({ title, message, variant })
      } catch {
        // ignore toast failures
      }
    }

    const runAuthDialog = async (request: PendingRequestInfo): Promise<void> => {
      if (uiState) return
      const state: UiState = { requestID: request.requestID, phase: "select", serverSettled: false }
      uiState = state

      try {
        const choice = await context.ui.dialog.select<DecisionKind>({
          title: `Open Computer Use 授权请求：${request.appName}`,
          placeholder: `请求应用：${request.appName} · 工具：${request.tool} · Agent：${request.agent}`,
          current: "allow_once",
          options: DECISION_KINDS.map((decision) => ({
            title: DECISION_LABELS[decision],
            value: decision,
            description: DECISION_DESCRIPTIONS[decision],
            category: isDenyDecision(decision) ? "拒绝" : "允许",
          })),
        })

        if (state.serverSettled) return

        if (choice === undefined) {
          state.phase = "submitting"
          await agent.cancel(request.requestID, "用户在 TUI 中取消了授权")
          toast("info", "Open Computer Use", `已拒绝本次使用应用「${request.appName}」`)
          return
        }

        let reason: string | undefined
        if (isDenyDecision(choice)) {
          state.phase = "prompt"
          reason = await context.ui.dialog.prompt({
            title: `拒绝理由（可选）：${request.appName}`,
            description: `应用「${request.appName}」· 留空或取消输入都会按拒绝处理`,
            placeholder: "可选",
          })
          if (state.serverSettled) return
          reason = reason?.trim() || undefined
        }

        const requiresPin = request.pinEnabled && !isDenyDecision(choice)
        let result: { ok: boolean; error?: string; code?: string } = { ok: false, error: "未提交" }
        for (let attempt = 0; ; attempt++) {
          let pin: string | undefined
          if (requiresPin) {
            state.phase = "prompt"
            const entered = await context.ui.dialog.prompt({
              title: `请输入 PIN：允许使用「${request.appName}」`,
              description: `已启用 PIN 认证，验证后才能允许应用「${request.appName}」`,
              placeholder: "PIN",
            })
            if (state.serverSettled) return
            if (entered === undefined || entered.length === 0) {
              state.phase = "submitting"
              await agent.cancel(request.requestID, "用户未输入 PIN，已取消授权")
              toast("info", "Open Computer Use", `已取消使用应用「${request.appName}」`)
              return
            }
            pin = entered
          }

          state.phase = "submitting"
          result = await agent.respond(request.requestID, choice, reason, pin)
          if (result.ok) break
          if (requiresPin && (result.code === "pin_invalid" || result.code === "pin_required")) {
            if (attempt >= 4) {
              toast("error", "PIN 验证失败", result.error || "PIN 验证失败")
              return
            }
            toast("error", "PIN 不正确", "请重新输入 PIN")
            continue
          }
          toast("error", "Open Computer Use 授权提交失败", result.error || "未知错误")
          return
        }

        if (choice === "allow_always") {
          toast("success", "Open Computer Use", `今后将完全允许应用「${request.appName}」`)
        } else if (choice === "allow_session") {
          toast("success", "Open Computer Use", `本 session 内已允许应用「${request.appName}」`)
        } else if (choice === "allow_once") {
          toast("success", "Open Computer Use", `已允许本次使用应用「${request.appName}」`)
        } else if (choice === "deny_once") {
          toast("info", "Open Computer Use", `已拒绝本次使用应用「${request.appName}」`)
        } else {
          toast("warning", "Open Computer Use", `今后将拒绝应用「${request.appName}」`)
        }
      } catch (error) {
        toast("error", "Open Computer Use 授权失败", error instanceof Error ? error.message : String(error))
      } finally {
        if (uiState === state) {
          uiState = undefined
          const next = queuedRequest
          queuedRequest = undefined
          if (next) void runAuthDialog(next)
        }
      }
    }

    const handleSettled = (requestID: string, info: AgentSettledInfo) => {
      const state = uiState
      if (!state || state.requestID !== requestID) return
      state.serverSettled = true
      if (state.phase === "select" || state.phase === "prompt") {
        try {
          context.ui.dialog.clear()
        } catch {
          // ignore
        }
      }
      if (info.outcome === "timeout" || info.outcome === "unavailable") {
        toast("warning", "Open Computer Use 授权请求已失效", "本次调用已按拒绝处理")
      } else if (info.outcome === "responded") {
        toast("info", "Open Computer Use", "授权请求已由其他窗口处理")
      }
    }

    const agent = new AuthAgent({
      kind: "tui",
      getClient: () => context.client as unknown as RpcCapableClient,
      getLocations: () => (context.location?.directory ? [context.location.directory] : []),
      handlers: {
        isRelevant: (request) => {
          try {
            const route = context.ui.router.current()
            if (route.type !== "session") return false
            const root = context.data.session.root(route.sessionID)
            return (
              root === request.rootSessionID ||
              route.sessionID === request.sessionID ||
              route.sessionID === request.rootSessionID
            )
          } catch {
            return false
          }
        },
        onRequest: (request) => {
          if (uiState) {
            queuedRequest = request
            return
          }
          void runAuthDialog(request)
        },
        onSettled: handleSettled,
      },
      claimGraceMs: optionNumber(context.options, "claimGraceMs", 800),
      pollIntervalMs: optionNumber(context.options, "pollIntervalMs", 2_000),
      heartbeatIntervalMs: optionNumber(context.options, "heartbeatIntervalMs", 8_000),
      onError: (message, error) => console.error(`[ocu-auth:tui] ${message}`, error),
    })

    const managePolicies = async (): Promise<void> => {
      try {
        const state = await getAdminState()
        const policies: PolicyView[] = state.policies
        if (policies.length === 0) {
          toast("info", "Open Computer Use", "暂无全局永久授权策略")
          return
        }

        const selected = await context.ui.dialog.select<string>({
          title: "Open Computer Use 永久授权策略",
          placeholder: "选择要撤销的策略",
          options: policies.map((policy) => ({
            title: `${policy.appName} · ${policy.effect === "allow" ? "完全允许" : "以后都拒绝"}`,
            value: policy.appKey,
            description:
              `${policy.reason ? `理由：${policy.reason} · ` : ""}` +
              `更新于 ${new Date(policy.updatedAt).toLocaleString()}`,
          })),
        })
        if (!selected) return

        const policy = policies.find((item) => item.appKey === selected)
        if (!policy) return

        const confirmed = await context.ui.dialog.confirm({
          title: "撤销全局授权策略",
          message: `确定撤销对「${policy.appName}」的${policy.effect === "allow" ? "完全允许" : "以后都拒绝"}策略吗？`,
          label: { confirm: "撤销", cancel: "取消" },
        })
        if (!confirmed) return

        const response = await revokePolicyAsAdmin(selected)
        if (response.ok) {
          toast("success", "策略已撤销", `已撤销应用「${policy.appName}」的全局策略`)
        } else {
          toast("error", "撤销策略失败", response.error || "未知错误")
        }
      } catch (error) {
        toast("error", "Open Computer Use", error instanceof Error ? error.message : String(error))
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "opencode-ocu-authorization.policies",
          title: "Open Computer Use 授权策略",
          description: "查看并撤销 Open Computer Use 的全局永久授权策略",
          group: "Open Computer Use",
          palette: true,
          slash: { name: "ocu-auth", aliases: ["ocu-policies"] },
          run: async () => {
            await managePolicies()
          },
        },
      ],
    }))

    agent.start()

    return () => {
      queuedRequest = undefined
      if (uiState) {
        uiState.serverSettled = true
        try {
          context.ui.dialog.clear()
        } catch {
          // ignore
        }
        uiState = undefined
      }
      agent.dispose()
    }
  },
})
