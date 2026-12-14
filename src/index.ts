import { Plugin } from "@opencode/plugin"
import { CanonicalAppResolver, CanonicalAppError } from "./canonical"
import { AuthorizationCoordinator } from "./coordinator"
import { PinService } from "./pin"
import { PolicyStore, SessionAllowStore } from "./policy"
import { OcuAuthRpc, type PendingRequestInfo, type SettledOutcome } from "./rpc"
import { FileStateStore } from "./state-file"
import { getOcuToolName, isExemptOcuTool, readTargetApp, resolveRootSession } from "./tools"
import type { DecisionKind } from "./decisions"

function optionString(options: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = options[key]
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function optionNumber(options: Readonly<Record<string, unknown>>, key: string, fallback: number): number {
  const value = options[key]
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

export default Plugin.define({
  id: "opencode-ocu-authorization",
  async setup(ctx) {
    const stateStore = new FileStateStore()
    const policies = new PolicyStore(stateStore)
    const pinService = new PinService(stateStore)
    const sessions = new SessionAllowStore()
    const resolver = new CanonicalAppResolver({
      ocuBin: optionString(ctx.options, "ocuBin"),
    })

    let registration:
      | {
          dispose(): Promise<void>
          events: {
            emit(name: "requested", data: PendingRequestInfo): Promise<void>
            emit(
              name: "settled",
              data: { requestID: string; outcome: SettledOutcome; decision?: DecisionKind; reason?: string },
            ): Promise<void>
          }
        }
      | undefined

    const coordinator = new AuthorizationCoordinator(
      policies,
      sessions,
      {
        requested: async (info) => {
          if (registration) await registration.events.emit("requested", info)
        },
        settled: async (payload) => {
          if (registration) await registration.events.emit("settled", payload)
        },
      },
      {
        claimTimeoutMs: optionNumber(ctx.options, "claimTimeoutMs", 5_000),
        responseTimeoutMs: optionNumber(ctx.options, "responseTimeoutMs", 300_000),
        leaseTimeoutMs: optionNumber(ctx.options, "leaseTimeoutMs", 25_000),
        queueTimeoutMs: optionNumber(ctx.options, "queueTimeoutMs", 600_000),
        pin: pinService,
        onError: (message, error) => console.error(`[ocu-auth] ${message}`, error),
      },
    )

    const registered = await ctx.rpc.register(OcuAuthRpc, {
      listPending: async () => ({ requests: coordinator.listPending() }),
      claim: async (rawInput) => {
        const input = asRecord(rawInput)
        const requestID = asString(input.requestID)
        const clientID = asString(input.clientID)
        const kind = input.kind
        if (!requestID || !clientID || (kind !== "gui" && kind !== "tui")) {
          return { ok: false, error: "无效的认领参数" }
        }
        return coordinator.claim(requestID, clientID, kind)
      },
      heartbeat: async (rawInput) => {
        const input = asRecord(rawInput)
        const requestID = asString(input.requestID)
        const clientID = asString(input.clientID)
        if (!requestID || !clientID) return { ok: false, error: "无效的心跳参数" }
        return coordinator.heartbeat(requestID, clientID)
      },
      respond: async (rawInput) => {
        const input = asRecord(rawInput)
        const requestID = asString(input.requestID)
        const clientID = asString(input.clientID)
        if (!requestID || !clientID) return { ok: false, error: "无效的授权参数" }
        return coordinator.respond({
          requestID,
          clientID,
          decision: input.decision,
          reason: input.reason,
          pin: input.pin,
        })
      },
      cancel: async (rawInput) => {
        const input = asRecord(rawInput)
        const requestID = asString(input.requestID)
        const clientID = asString(input.clientID)
        if (!requestID || !clientID) return { ok: false, error: "无效的取消参数" }
        return coordinator.cancel({ requestID, clientID, reason: input.reason })
      },
      release: async (rawInput) => {
        const input = asRecord(rawInput)
        const clientID = asString(input.clientID)
        if (!clientID) return { ok: false, error: "无效的客户端标识" }
        return coordinator.release(clientID)
      },
    })

    registration = registered as unknown as typeof registration

    await ctx.tool.hook("execute.before", async (event) => {
      const shortName = getOcuToolName(event.tool)
      if (!shortName) return
      if (isExemptOcuTool(shortName)) return

      const rawApp = readTargetApp(event.input)
      if (!rawApp) {
        throw new Error(
          `Open Computer Use 工具「${shortName}」缺少目标应用参数 app，无法完成应用级鉴权，已拒绝本次调用。`,
        )
      }

      let app
      try {
        app = await resolver.resolve(rawApp)
      } catch (error) {
        const detail = error instanceof CanonicalAppError ? error.message : "无法解析目标应用"
        console.error(`[ocu-auth] 应用身份解析失败: ${detail}`)
        throw new Error(
          `无法唯一确定 Open Computer Use 目标应用「${rawApp}」的身份，已按安全默认拒绝本次调用：${detail}`,
        )
      }

      const session = await resolveRootSession(event.sessionID, async (sessionID) => {
        const info = await ctx.session.get({ sessionID })
        return { id: info.id, parentID: info.parentID, title: info.title }
      })

      const result = await coordinator.authorize({
        appKey: app.key,
        appName: app.name,
        appRaw: rawApp,
        tool: shortName,
        sessionID: event.sessionID,
        rootSessionID: session.rootSessionID,
        sessionTitle: session.sessionTitle,
        agent: event.agent,
        messageID: event.messageID,
      })

      if (!result.allowed) throw new Error(result.message)
    })

    return async () => {
      coordinator.shutdown()
      resolver.clearCache()
      try {
        await registered.dispose()
      } catch (error) {
        console.error("[ocu-auth] 注销 RPC 失败", error)
      }
    }
  },
})
