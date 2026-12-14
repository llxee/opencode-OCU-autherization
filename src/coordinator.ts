import { randomUUID } from "node:crypto"
import { isDecisionKind, isDenyDecision, type DecisionKind } from "./decisions"
import { evaluateAccess, PolicyStore, SessionAllowStore } from "./policy"
import type { PendingRequestInfo, SettledOutcome } from "./rpc"
import { denyMessage, normalizeReason } from "./tools"

export type AuthRequestInput = {
  appKey: string
  appName: string
  appRaw: string
  tool: string
  sessionID: string
  rootSessionID: string
  sessionTitle?: string
  agent: string
  messageID: string
}

export type AuthResult =
  | { allowed: true; scope: "global" | "session" | "once" }
  | { allowed: false; message: string; reason?: string; globalDeny?: boolean }

export type ClaimResult = { ok: boolean; request?: PendingRequestInfo; error?: string }
export type SimpleResult = { ok: boolean; error?: string; code?: string }

export interface PinGate {
  isEnabled(): Promise<boolean>
  verify(pin: unknown): Promise<{
    enabled: boolean
    ok: boolean
    code?: "pin_required" | "pin_invalid"
    error?: string
  }>
}

export type CoordinatorEvents = {
  requested(info: PendingRequestInfo): Promise<void> | void
  settled(payload: { requestID: string; outcome: SettledOutcome; decision?: DecisionKind; reason?: string }): Promise<void> | void
}

export type CoordinatorOptions = {
  claimTimeoutMs?: number
  responseTimeoutMs?: number
  leaseTimeoutMs?: number
  queueTimeoutMs?: number
  now?: () => number
  idFactory?: () => string
  onError?: (message: string, error: unknown) => void
  pin?: PinGate
  maxPinFailures?: number
}

type InternalState = "queued" | "offered" | "claimed" | "responding" | "settled"

type InternalRequest = {
  info: PendingRequestInfo
  state: InternalState
  resolve: (result: AuthResult) => void
  attempts: number
  pinFailures: number
  claimTimer?: ReturnType<typeof setTimeout>
  leaseTimer?: ReturnType<typeof setTimeout>
  responseTimer?: ReturnType<typeof setTimeout>
  queueTimer?: ReturnType<typeof setTimeout>
  claimDeadline?: number
  leaseDeadline?: number
  responseDeadline?: number
}

const DEFAULT_CLAIM_TIMEOUT = 5_000
const DEFAULT_RESPONSE_TIMEOUT = 300_000
const DEFAULT_LEASE_TIMEOUT = 25_000
const DEFAULT_QUEUE_TIMEOUT = 600_000

export class AuthorizationCoordinator {
  private readonly claimTimeoutMs: number
  private readonly responseTimeoutMs: number
  private readonly leaseTimeoutMs: number
  private readonly queueTimeoutMs: number
  private readonly now: () => number
  private readonly idFactory: () => string
  private readonly onError: (message: string, error: unknown) => void
  private readonly pin: PinGate | undefined
  private readonly maxPinFailures: number

  private readonly queue: InternalRequest[] = []
  private readonly pending = new Map<string, InternalRequest>()
  private active: InternalRequest | undefined
  private pumping = false
  private disposed = false

  constructor(
    private readonly policies: PolicyStore,
    private readonly sessions: SessionAllowStore,
    private readonly events: CoordinatorEvents,
    options: CoordinatorOptions = {},
  ) {
    this.claimTimeoutMs = options.claimTimeoutMs ?? DEFAULT_CLAIM_TIMEOUT
    this.responseTimeoutMs = options.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT
    this.leaseTimeoutMs = options.leaseTimeoutMs ?? DEFAULT_LEASE_TIMEOUT
    this.queueTimeoutMs = options.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT
    this.now = options.now ?? Date.now
    this.idFactory = options.idFactory ?? randomUUID
    this.onError = options.onError ?? ((message, error) => console.error(`[ocu-auth] ${message}`, error))
    this.pin = options.pin
    this.maxPinFailures = options.maxPinFailures ?? 5
  }

  private toPublicInfo(req: InternalRequest): PendingRequestInfo {
    const info = req.info
    const status: "offered" | "claimed" = req.state === "offered" ? "offered" : "claimed"
    return {
      ...info,
      status,
      ...(info.claimedBy ? { claimedBy: info.claimedBy } : {}),
    }
  }

  private async emitRequested(req: InternalRequest): Promise<void> {
    try {
      await this.events.requested(this.toPublicInfo(req))
    } catch (error) {
      this.onError("发送授权请求事件失败", error)
    }
  }

  private async emitSettled(payload: {
    requestID: string
    outcome: SettledOutcome
    decision?: DecisionKind
    reason?: string
  }): Promise<void> {
    try {
      await this.events.settled(payload)
    } catch (error) {
      this.onError("发送授权结束事件失败", error)
    }
  }

  private clearTimers(req: InternalRequest): void {
    if (req.claimTimer) clearTimeout(req.claimTimer)
    if (req.leaseTimer) clearTimeout(req.leaseTimer)
    if (req.responseTimer) clearTimeout(req.responseTimer)
    if (req.queueTimer) clearTimeout(req.queueTimer)
    req.claimTimer = undefined
    req.leaseTimer = undefined
    req.responseTimer = undefined
    req.queueTimer = undefined
  }

  private finish(
    req: InternalRequest,
    result: AuthResult,
    settled?: { outcome: SettledOutcome; decision?: DecisionKind; reason?: string },
  ): void {
    if (req.state === "settled") return
    this.clearTimers(req)
    req.state = "settled"
    this.pending.delete(req.info.requestID)
    const wasActive = this.active === req
    if (wasActive) this.active = undefined
    req.resolve(result)
    if (settled) {
      void this.emitSettled({
        requestID: req.info.requestID,
        outcome: settled.outcome,
        ...(settled.decision ? { decision: settled.decision } : {}),
        ...(settled.reason ? { reason: settled.reason } : {}),
      })
    }
    if (wasActive && !this.disposed) void this.pump()
  }

  private denied(req: InternalRequest, scope: "global" | "once", reason?: string): AuthResult {
    return {
      allowed: false,
      message: denyMessage(req.info.appName, scope, reason),
      ...(reason ? { reason } : {}),
      ...(scope === "global" ? { globalDeny: true } : {}),
    }
  }

  /** Wait for policy check or a user decision. Concurrent callers are serialized through one dialog. */
  async authorize(input: AuthRequestInput): Promise<AuthResult> {
    if (this.disposed) {
      return { allowed: false, message: "Open Computer Use 授权插件正在卸载，已取消本次调用。" }
    }

    let access
    try {
      access = await evaluateAccess(this.policies, this.sessions, input.rootSessionID, input.appKey)
    } catch (error) {
      this.onError("读取授权策略失败", error)
      return { allowed: false, message: `Open Computer Use 授权策略读取失败，已拒绝访问应用「${input.appName}」。` }
    }
    if (access.effect === "allow") return { allowed: true, scope: access.scope }
    if (access.effect === "deny") {
      return {
        allowed: false,
        message: denyMessage(input.appName, "global", access.reason),
        ...(access.reason ? { reason: access.reason } : {}),
        globalDeny: true,
      }
    }

    return new Promise<AuthResult>((resolve) => {
      const requestID = this.idFactory()
      const info: PendingRequestInfo = {
        requestID,
        appKey: input.appKey,
        appName: input.appName,
        appRaw: input.appRaw,
        tool: input.tool,
        sessionID: input.sessionID,
        rootSessionID: input.rootSessionID,
        ...(input.sessionTitle ? { sessionTitle: input.sessionTitle } : {}),
        agent: input.agent,
        createdAt: this.now(),
        status: "offered",
        pinEnabled: false,
      }
      const req: InternalRequest = {
        info,
        state: "queued",
        resolve,
        attempts: 0,
        pinFailures: 0,
      }
      req.queueTimer = setTimeout(() => {
        if (req.state !== "queued") return
        const index = this.queue.indexOf(req)
        if (index >= 0) this.queue.splice(index, 1)
        this.finish(
          req,
          { allowed: false, message: `Open Computer Use 授权请求排队超时，已拒绝访问应用「${req.info.appName}」。` },
          { outcome: "timeout" },
        )
      }, this.queueTimeoutMs)
      this.pending.set(requestID, req)
      this.queue.push(req)
      void this.pump()
    })
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.disposed) return
    this.pumping = true
    try {
      while (!this.disposed && !this.active) {
        const req = this.queue.shift()
        if (!req) return
        if (req.state !== "queued") continue
        if (req.queueTimer) clearTimeout(req.queueTimer)
        req.queueTimer = undefined

        // A previous prompt may have granted this app globally or for this session while we waited.
        let access
        try {
          access = await evaluateAccess(this.policies, this.sessions, req.info.rootSessionID, req.info.appKey)
        } catch (error) {
          this.onError("读取授权策略失败", error)
          this.finish(
            req,
            { allowed: false, message: `Open Computer Use 授权策略读取失败，已拒绝访问应用「${req.info.appName}」。` },
            { outcome: "unavailable" },
          )
          continue
        }
        if (this.disposed) {
          this.finish(req, { allowed: false, message: "Open Computer Use 授权插件正在卸载，已取消本次调用。" })
          return
        }
        if (access.effect === "allow") {
          this.finish(req, { allowed: true, scope: access.scope })
          continue
        }
        if (access.effect === "deny") {
          this.finish(req, this.denied(req, "global", access.reason))
          continue
        }

        let pinEnabled = false
        if (this.pin) {
          try {
            pinEnabled = await this.pin.isEnabled()
          } catch (error) {
            this.onError("读取 PIN 配置失败", error)
            this.finish(
              req,
              { allowed: false, message: `Open Computer Use PIN 配置读取失败，已拒绝访问应用「${req.info.appName}」。` },
              { outcome: "unavailable" },
            )
            continue
          }
        }
        if (this.disposed) {
          this.finish(req, { allowed: false, message: "Open Computer Use 授权插件正在卸载，已取消本次调用。" })
          return
        }
        req.info.pinEnabled = pinEnabled

        this.active = req
        req.state = "offered"
        req.attempts += 1
        this.startClaimTimer(req)
        await this.emitRequested(req)
        return
      }
    } finally {
      this.pumping = false
    }
  }

  private startClaimTimer(req: InternalRequest): void {
    if (req.claimTimer) clearTimeout(req.claimTimer)
    const timeout = Math.max(1, this.claimTimeoutMs)
    req.claimDeadline = this.now() + timeout
    req.claimTimer = setTimeout(() => this.onClaimTimeout(req), timeout)
  }

  private onClaimTimeout(req: InternalRequest): void {
    if (this.disposed || this.active !== req || req.state !== "offered") return
    this.finish(
      req,
      {
        allowed: false,
        message: `没有可用的授权界面认领请求（请确认 OpenCode Desktop 或 TUI 已加载本插件），已拒绝访问应用「${req.info.appName}」。`,
      },
      { outcome: "unavailable" },
    )
  }

  private onResponseTimeout(req: InternalRequest): void {
    if (this.disposed || this.active !== req || req.state !== "claimed") return
    this.finish(
      req,
      { allowed: false, message: `用户未在限定时间内完成授权，已拒绝访问应用「${req.info.appName}」。` },
      { outcome: "timeout" },
    )
  }

  private onLeaseTimeout(req: InternalRequest): void {
    if (this.disposed || this.active !== req || req.state !== "claimed") return
    if (req.responseDeadline !== undefined && this.now() >= req.responseDeadline) {
      this.onResponseTimeout(req)
      return
    }
    void this.reoffer(req, "claim_expired")
  }

  private async reoffer(req: InternalRequest, outcome: "claim_expired" | "released"): Promise<void> {
    if (this.disposed || this.active !== req) return
    this.clearTimers(req)
    req.state = "offered"
    delete req.info.claimedBy
    req.claimDeadline = undefined
    req.leaseDeadline = undefined
    req.responseDeadline = undefined
    if (this.pin) {
      try {
        req.info.pinEnabled = await this.pin.isEnabled()
      } catch {
        // Fail secure: if the PIN configuration cannot be read, ask for a PIN; verification will fail closed.
        req.info.pinEnabled = true
      }
    }
    await this.emitSettled({ requestID: req.info.requestID, outcome })
    if (this.disposed || this.active !== req || req.state !== "offered") return
    this.startClaimTimer(req)
    await this.emitRequested(req)
  }

  listPending(): PendingRequestInfo[] {
    const result: PendingRequestInfo[] = []
    for (const req of this.pending.values()) {
      if (req.state === "offered" || req.state === "claimed" || req.state === "responding") {
        result.push(this.toPublicInfo(req))
      }
    }
    return result
  }

  claim(requestID: string, clientID: string, _kind: "gui" | "tui"): ClaimResult {
    if (this.disposed) return { ok: false, error: "授权插件正在卸载" }
    const req = this.pending.get(requestID)
    if (!req) return { ok: false, error: "授权请求不存在或已结束" }
    if (this.active !== req) return { ok: false, error: "授权请求尚未轮到或已结束" }
    if (req.state === "claimed" || req.state === "responding") {
      return { ok: false, error: req.info.claimedBy === clientID ? "该客户端已认领此请求" : "授权请求已被其他窗口认领" }
    }
    if (req.state !== "offered") return { ok: false, error: "授权请求已结束" }
    if (req.claimDeadline !== undefined && this.now() >= req.claimDeadline) {
      this.onClaimTimeout(req)
      return { ok: false, error: "授权请求已超时" }
    }

    if (req.claimTimer) clearTimeout(req.claimTimer)
    req.claimTimer = undefined
    req.state = "claimed"
    req.info.claimedBy = clientID
    req.info.status = "claimed"
    req.leaseDeadline = this.now() + this.leaseTimeoutMs
    req.leaseTimer = setTimeout(() => this.onLeaseTimeout(req), this.leaseTimeoutMs)
    req.responseDeadline = this.now() + this.responseTimeoutMs
    req.responseTimer = setTimeout(() => this.onResponseTimeout(req), this.responseTimeoutMs)
    return { ok: true, request: this.toPublicInfo(req) }
  }

  heartbeat(requestID: string, clientID: string): SimpleResult {
    if (this.disposed) return { ok: false, error: "授权插件正在卸载" }
    const req = this.pending.get(requestID)
    if (!req || req.info.claimedBy !== clientID) return { ok: false, error: "授权请求已失效" }
    if (req.state !== "claimed" && req.state !== "responding") return { ok: false, error: "授权请求已失效" }
    if (req.responseDeadline !== undefined && this.now() >= req.responseDeadline) {
      if (req.state === "claimed") this.onResponseTimeout(req)
      return { ok: false, error: "授权请求已超时" }
    }
    if (req.state === "claimed") {
      if (req.leaseTimer) clearTimeout(req.leaseTimer)
      req.leaseDeadline = this.now() + this.leaseTimeoutMs
      req.leaseTimer = setTimeout(() => this.onLeaseTimeout(req), this.leaseTimeoutMs)
    }
    return { ok: true }
  }

  async respond(input: {
    requestID: string
    clientID: string
    decision: unknown
    reason?: unknown
    pin?: unknown
  }): Promise<SimpleResult> {
    if (this.disposed) return { ok: false, error: "授权插件正在卸载" }
    const req = this.pending.get(input.requestID)
    if (!req || this.active !== req) return { ok: false, error: "授权请求不存在或已结束" }
    if (req.info.claimedBy !== input.clientID) return { ok: false, error: "只有认领此请求的窗口可以作答" }
    if (req.state !== "claimed") {
      return { ok: false, error: req.state === "responding" ? "正在处理上一次操作" : "授权请求已结束" }
    }
    if (!isDecisionKind(input.decision)) return { ok: false, error: "无效的授权选项" }
    if (req.responseDeadline !== undefined && this.now() >= req.responseDeadline) {
      this.onResponseTimeout(req)
      return { ok: false, error: "授权请求已超时" }
    }

    const decision = input.decision
    const reason = normalizeReason(input.reason)
    const requiresPin = !isDenyDecision(decision)
    req.state = "responding"

    try {
      if (this.pin && requiresPin) {
        let pinResult
        try {
          pinResult = await this.pin.verify(input.pin)
        } catch (error) {
          this.onError("PIN 验证失败", error)
          this.finish(
            req,
            { allowed: false, message: `PIN 验证失败，已拒绝访问应用「${req.info.appName}」。` },
            { outcome: "unavailable" },
          )
          return { ok: false, code: "pin_error", error: "PIN 验证失败，已拒绝本次访问" }
        }
        if (pinResult.enabled && !pinResult.ok) {
          req.state = "claimed"
          if (pinResult.code === "pin_invalid") req.pinFailures += 1
          if (req.pinFailures >= this.maxPinFailures) {
            this.finish(
              req,
              {
                allowed: false,
                message: `PIN 连续输入错误次数过多，已拒绝访问应用「${req.info.appName}」。`,
              },
              { outcome: "unavailable" },
            )
            return { ok: false, code: "pin_locked", error: "PIN 连续错误次数过多，已拒绝本次访问" }
          }
          return {
            ok: false,
            code: pinResult.code || "pin_invalid",
            error: pinResult.error || "PIN 验证未通过",
          }
        }
      }

      switch (decision) {
        case "allow_once":
          this.finish(req, { allowed: true, scope: "once" }, { outcome: "responded", decision })
          return { ok: true }
        case "allow_session":
          this.sessions.allow(req.info.rootSessionID, req.info.appKey)
          this.finish(req, { allowed: true, scope: "session" }, { outcome: "responded", decision })
          return { ok: true }
        case "allow_always":
          await this.policies.setEffect(req.info.appKey, req.info.appName, "allow")
          this.finish(req, { allowed: true, scope: "global" }, { outcome: "responded", decision })
          return { ok: true }
        case "deny_once":
          this.finish(req, this.denied(req, "once", reason), { outcome: "responded", decision, ...(reason ? { reason } : {}) })
          return { ok: true }
        case "deny_always": {
          await this.policies.setEffect(req.info.appKey, req.info.appName, "deny", reason)
          this.finish(req, this.denied(req, "global", reason), {
            outcome: "responded",
            decision,
            ...(reason ? { reason } : {}),
          })
          return { ok: true }
        }
      }
    } catch (error) {
      if (req.state === "responding") req.state = "claimed"
      const message = error instanceof Error ? error.message : String(error)
      this.onError("应用授权决策失败", error)
      return { ok: false, error: `保存授权决策失败：${message}` }
    }
  }

  /** Fail-closed dismissal path. It can only deny the current call and never requires a PIN. */
  cancel(input: { requestID: string; clientID: string; reason?: unknown }): SimpleResult {
    if (this.disposed) return { ok: false, error: "授权插件正在卸载" }
    const req = this.pending.get(input.requestID)
    if (!req || this.active !== req) return { ok: false, error: "授权请求不存在或已结束" }
    if (req.info.claimedBy !== input.clientID) return { ok: false, error: "只有认领此请求的窗口可以作答" }
    if (req.state !== "claimed") {
      return { ok: false, error: req.state === "responding" ? "正在处理上一次操作" : "授权请求已结束" }
    }
    const reason = normalizeReason(input.reason) || "用户取消了授权"
    this.finish(req, this.denied(req, "once", reason), {
      outcome: "cancelled",
      reason,
    })
    return { ok: true }
  }

  release(clientID: string): SimpleResult {
    const req = this.active
    if (!req || req.info.claimedBy !== clientID) return { ok: true }
    if (req.state === "responding") return { ok: true }
    if (req.state !== "claimed") return { ok: true }
    void this.reoffer(req, "released")
    return { ok: true }
  }

  shutdown(): void {
    if (this.disposed) return
    this.disposed = true
    const message = "Open Computer Use 授权插件已卸载或重载，授权请求已取消。"
    for (const req of Array.from(this.pending.values())) {
      const wasVisible = req.state === "offered" || req.state === "claimed" || req.state === "responding"
      this.clearTimers(req)
      req.state = "settled"
      req.resolve({ allowed: false, message })
      if (wasVisible) {
        void this.emitSettled({ requestID: req.info.requestID, outcome: "cancelled" })
      }
    }
    this.pending.clear()
    this.queue.length = 0
    this.active = undefined
    this.sessions.clear()
  }
}
