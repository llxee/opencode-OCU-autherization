import { randomUUID } from "node:crypto"
import type { DecisionKind } from "./decisions"
import type { PendingRequestInfo, SettledOutcome } from "./rpc"
import { OcuAuthRpc } from "./rpc"

export interface RpcCapableClient {
  rpc(definition: typeof OcuAuthRpc): any
}

export type AgentSettledInfo = {
  outcome: SettledOutcome
  decision?: DecisionKind
  reason?: string
}

export type AuthAgentHandlers = {
  /** Called after this client has successfully claimed the request and should show its dialog. */
  onRequest(request: PendingRequestInfo): void
  /** Called when the server settles a request this client is showing, or its claim becomes invalid. */
  onSettled(requestID: string, info: AgentSettledInfo): void
  /** Prefer the client showing the request's session; other clients wait a short grace period. */
  isRelevant?(request: PendingRequestInfo): boolean
}

export type AuthAgentOptions = {
  kind: "gui" | "tui"
  getClient: () => RpcCapableClient | undefined
  /** Location directories this client currently has mounted, for location-aware RPC calls and polling. */
  getLocations?: () => string[]
  handlers: AuthAgentHandlers
  clientID?: string
  claimGraceMs?: number
  pollIntervalMs?: number
  heartbeatIntervalMs?: number
  onError?: (message: string, error: unknown) => void
}

type ActiveClaim = {
  request: PendingRequestInfo
  location: string | undefined
  heartbeatTimer?: ReturnType<typeof setInterval>
  heartbeatFailures: number
}

/**
 * Client side RPC bridge shared by Desktop and TUI.
 * Events provide instant delivery; polling recovers events missed while the GUI/TUI was disconnected.
 */
export class AuthAgent {
  readonly clientID: string
  private readonly kind: "gui" | "tui"
  private readonly getClient: () => RpcCapableClient | undefined
  private readonly getLocations: () => string[]
  private readonly handlers: AuthAgentHandlers
  private readonly claimGraceMs: number
  private readonly pollIntervalMs: number
  private readonly heartbeatIntervalMs: number
  private readonly onError: (message: string, error: unknown) => void

  private rpc: any
  private rawClient: RpcCapableClient | undefined
  private unsubscribeEvents: Array<() => void> = []
  private active = new Map<string, ActiveClaim>()
  private claiming = new Set<string>()
  private claimTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private requestLocations = new Map<string, string | undefined>()
  private knownLocations = new Set<string>()
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private stopped = false

  constructor(options: AuthAgentOptions) {
    this.clientID = options.clientID ?? randomUUID()
    this.kind = options.kind
    this.getClient = options.getClient
    this.getLocations = options.getLocations ?? (() => [])
    this.handlers = options.handlers
    this.claimGraceMs = options.claimGraceMs ?? 800
    this.pollIntervalMs = options.pollIntervalMs ?? 2_000
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 8_000
    this.onError =
      options.onError ?? ((message, error) => console.error(`[ocu-auth:${options.kind}] ${message}`, error))
  }

  private rpcOptions(location: string | undefined): { location: { directory: string } } | undefined {
    return location ? { location: { directory: location } } : undefined
  }

  private rememberLocation(requestID: string, location: string | undefined): void {
    this.requestLocations.set(requestID, location)
    if (location) this.knownLocations.add(location)
  }

  private locationForRequest(requestID: string): string | undefined {
    if (this.requestLocations.has(requestID)) return this.requestLocations.get(requestID)
    const active = this.active.get(requestID)
    return active?.location
  }

  start(): void {
    this.refreshSubscription()
    void this.poll()
    this.pollTimer = setInterval(() => void this.poll(), this.pollIntervalMs)
  }

  private refreshSubscription(): void {
    if (this.stopped) return
    let client: RpcCapableClient | undefined
    try {
      client = this.getClient()
    } catch {
      return
    }
    if (!client || client === this.rawClient) return

    for (const unsubscribe of this.unsubscribeEvents) {
      try {
        unsubscribe()
      } catch {
        // ignore
      }
    }
    this.unsubscribeEvents = []
    this.rawClient = client
    this.rpc = undefined

    try {
      const rpc = client.rpc(OcuAuthRpc)
      this.rpc = rpc
      const offRequested = rpc.events.on(
        "requested",
        (event: { data: PendingRequestInfo; location?: { directory?: string } }) => {
          this.handleRequested(event.data, event.location?.directory)
        },
      )
      const offSettled = rpc.events.on(
        "settled",
        (event: {
          data: { requestID: string; outcome: SettledOutcome; decision?: DecisionKind; reason?: string }
          location?: { directory?: string }
        }) => {
          const directory = event.location?.directory
          if (directory && !this.requestLocations.has(event.data.requestID)) {
            this.rememberLocation(event.data.requestID, directory)
          }
          this.handleSettled(event.data)
        },
      )
      if (typeof offRequested === "function") this.unsubscribeEvents.push(offRequested)
      if (typeof offSettled === "function") this.unsubscribeEvents.push(offSettled)
    } catch (error) {
      this.rpc = undefined
      this.onError("订阅 RPC 事件失败", error)
    }
  }

  private getRpc(): any {
    this.refreshSubscription()
    return this.rpc
  }

  private currentLocations(): string[] {
    const directories = new Set<string>()
    try {
      for (const directory of this.getLocations()) {
        if (directory) directories.add(directory)
      }
    } catch {
      // ignore
    }
    for (const directory of this.knownLocations) {
      if (directory) directories.add(directory)
    }
    return Array.from(directories)
  }

  private async poll(): Promise<void> {
    if (this.stopped) return
    const rpc = this.getRpc()
    if (!rpc) return
    try {
      const locations = this.currentLocations()
      if (locations.length === 0) {
        const result = await rpc.listPending({})
        if (this.stopped) return
        for (const request of result?.requests ?? []) {
          if (request.status === "offered") this.scheduleClaim(request, undefined)
        }
        return
      }
      for (const directory of locations) {
        const result = await rpc.listPending({}, this.rpcOptions(directory))
        if (this.stopped) return
        for (const request of result?.requests ?? []) {
          if (request.status === "offered") this.scheduleClaim(request, directory)
        }
      }
    } catch {
      // Server may be restarting; the next poll uses the current ctx.client.
    }
  }

  private handleRequested(request: PendingRequestInfo, location: string | undefined): void {
    if (this.stopped) return
    if (request.status !== "offered") return
    this.rememberLocation(request.requestID, location)
    this.scheduleClaim(request, location)
  }

  private scheduleClaim(request: PendingRequestInfo, location: string | undefined): void {
    if (this.stopped) return
    if (this.active.has(request.requestID) || this.claiming.has(request.requestID)) return
    if (this.claimTimers.has(request.requestID)) return
    if (this.active.size > 0) return
    this.rememberLocation(request.requestID, location)

    let relevant = true
    try {
      relevant = this.handlers.isRelevant?.(request) ?? true
    } catch {
      relevant = true
    }
    const delay = relevant ? 0 : this.claimGraceMs
    if (delay <= 0) {
      void this.tryClaim(request.requestID)
      return
    }
    const timer = setTimeout(() => {
      this.claimTimers.delete(request.requestID)
      void this.tryClaim(request.requestID)
    }, delay)
    this.claimTimers.set(request.requestID, timer)
  }

  private async tryClaim(requestID: string): Promise<void> {
    if (this.stopped || this.active.has(requestID) || this.claiming.has(requestID)) return
    if (this.active.size > 0) return
    const rpc = this.getRpc()
    if (!rpc) return
    const location = this.locationForRequest(requestID)
    this.claiming.add(requestID)
    try {
      const result = await rpc.claim(
        { requestID, clientID: this.clientID, kind: this.kind },
        this.rpcOptions(location),
      )
      if (this.stopped) {
        if (result?.ok) {
          try {
            for (const directory of this.currentLocations()) {
              await rpc.release({ clientID: this.clientID }, this.rpcOptions(directory))
            }
          } catch {
            // ignore
          }
        }
        return
      }
      if (!result?.ok || !result.request) return
      const request: PendingRequestInfo = result.request
      const active: ActiveClaim = { request, location, heartbeatFailures: 0 }
      this.active.set(requestID, active)
      this.rememberLocation(requestID, location)
      this.startHeartbeat(active)
      try {
        this.handlers.onRequest(request)
      } catch (error) {
        this.onError("打开授权界面失败", error)
        await this.respond(requestID, "deny_once", "无法显示授权弹窗").catch(() => undefined)
      }
    } catch (error) {
      this.onError("认领授权请求失败", error)
    } finally {
      this.claiming.delete(requestID)
    }
  }

  private startHeartbeat(active: ActiveClaim): void {
    active.heartbeatTimer = setInterval(() => void this.sendHeartbeat(active), this.heartbeatIntervalMs)
  }

  private async sendHeartbeat(active: ActiveClaim): Promise<void> {
    if (this.stopped) return
    const rpc = this.getRpc()
    if (!rpc) return
    try {
      const result = await rpc.heartbeat(
        { requestID: active.request.requestID, clientID: this.clientID },
        this.rpcOptions(active.location),
      )
      if (result?.ok) {
        active.heartbeatFailures = 0
        return
      }
      this.loseClaim(active, "claim_expired")
    } catch (error) {
      active.heartbeatFailures += 1
      if (active.heartbeatFailures >= 3) {
        this.loseClaim(active, "unavailable")
        this.onError("授权心跳连续失败", error)
      }
    }
  }

  private clearActive(requestID: string, active: ActiveClaim): void {
    if (active.heartbeatTimer) clearInterval(active.heartbeatTimer)
    active.heartbeatTimer = undefined
    this.active.delete(requestID)
    this.requestLocations.delete(requestID)
  }

  private loseClaim(active: ActiveClaim, outcome: SettledOutcome): void {
    const requestID = active.request.requestID
    this.clearActive(requestID, active)
    this.handlers.onSettled(requestID, { outcome })
  }

  private handleSettled(data: { requestID: string; outcome: SettledOutcome; decision?: DecisionKind; reason?: string }): void {
    if (this.stopped) return
    const timer = this.claimTimers.get(data.requestID)
    if (timer) {
      clearTimeout(timer)
      this.claimTimers.delete(data.requestID)
    }
    const active = this.active.get(data.requestID)
    if (active) this.clearActive(data.requestID, active)
    this.requestLocations.delete(data.requestID)
    this.handlers.onSettled(data.requestID, {
      outcome: data.outcome,
      ...(data.decision ? { decision: data.decision } : {}),
      ...(data.reason ? { reason: data.reason } : {}),
    })
  }

  async respond(
    requestID: string,
    decision: DecisionKind,
    reason?: string,
    pin?: string,
  ): Promise<{ ok: boolean; error?: string; code?: string }> {
    const active = this.active.get(requestID)
    if (!active) return { ok: false, error: "授权请求已失效" }
    const rpc = this.getRpc()
    if (!rpc) return { ok: false, error: "无法连接 OpenCode server" }
    try {
      const cleanReason = reason?.trim() || undefined
      const result = await rpc.respond(
        {
          requestID,
          clientID: this.clientID,
          decision,
          ...(cleanReason ? { reason: cleanReason } : {}),
          ...(pin !== undefined && pin.length > 0 ? { pin } : {}),
        },
        this.rpcOptions(active.location),
      )
      if (result?.ok) {
        this.clearActive(requestID, active)
        return { ok: true }
      }
      return { ok: false, error: result?.error || "授权提交失败", ...(result?.code ? { code: result.code } : {}) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Fail-closed dismissal that never grants access; it does not require a PIN. */
  async cancel(requestID: string, reason?: string): Promise<{ ok: boolean; error?: string }> {
    const active = this.active.get(requestID)
    if (!active) return { ok: false, error: "授权请求已失效" }
    const rpc = this.getRpc()
    if (!rpc) return { ok: false, error: "无法连接 OpenCode server" }
    try {
      const cleanReason = reason?.trim() || undefined
      const result = await rpc.cancel(
        {
          requestID,
          clientID: this.clientID,
          ...(cleanReason ? { reason: cleanReason } : {}),
        },
        this.rpcOptions(active.location),
      )
      if (result?.ok) {
        this.clearActive(requestID, active)
        return { ok: true }
      }
      return { ok: false, error: result?.error || "取消授权失败" }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  isActive(requestID: string): boolean {
    return this.active.has(requestID)
  }

  dispose(): void {
    if (this.stopped) return
    this.stopped = true
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = undefined
    for (const timer of this.claimTimers.values()) clearTimeout(timer)
    this.claimTimers.clear()
    for (const active of this.active.values()) {
      if (active.heartbeatTimer) clearInterval(active.heartbeatTimer)
    }
    this.active.clear()
    for (const unsubscribe of this.unsubscribeEvents) {
      try {
        unsubscribe()
      } catch {
        // ignore
      }
    }
    this.unsubscribeEvents = []
    try {
      const rpc = this.rpc
      if (rpc) {
        const locations = this.currentLocations()
        if (locations.length > 0) {
          for (const directory of locations) {
            void rpc.release({ clientID: this.clientID }, this.rpcOptions(directory))?.catch?.(() => undefined)
          }
        } else {
          void rpc.release({ clientID: this.clientID })?.catch?.(() => undefined)
        }
      }
    } catch {
      // ignore
    }
    this.rpc = undefined
    this.rawClient = undefined
    this.requestLocations.clear()
    this.knownLocations.clear()
  }
}
