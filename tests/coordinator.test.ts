import { afterEach, describe, expect, it } from "vitest"
import {
  AuthorizationCoordinator,
  type AuthRequestInput,
  type CoordinatorEvents,
  type PinGate,
} from "../src/coordinator"
import { PolicyStore, SessionAllowStore, type StateStoreLike } from "../src/policy"
import type { PendingRequestInfo, SettledOutcome } from "../src/rpc"
import { emptyState, type AuthState } from "../src/state-file"

class MemoryStateStore implements StateStoreLike {
  state: AuthState = emptyState()
  async read(): Promise<AuthState> {
    return structuredClone(this.state)
  }
  async update(work: (draft: AuthState) => void | Promise<void>): Promise<AuthState> {
    const draft = structuredClone(this.state)
    await work(draft)
    this.state = draft
    return structuredClone(this.state)
  }
}

class FakePinGate implements PinGate {
  constructor(public enabled: boolean, public pin = "1234") {}
  async isEnabled() {
    return this.enabled
  }
  async verify(value: unknown) {
    if (!this.enabled) return { enabled: false as const, ok: true as const }
    if (typeof value !== "string" || value.length === 0) {
      return { enabled: true as const, ok: false as const, code: "pin_required" as const, error: "需要 PIN" }
    }
    if (value === this.pin) return { enabled: true as const, ok: true as const }
    return { enabled: true as const, ok: false as const, code: "pin_invalid" as const, error: "PIN 不正确" }
  }
}

function input(overrides: Partial<AuthRequestInput> = {}): AuthRequestInput {
  return {
    appKey: "process:msedge",
    appName: "msedge",
    appRaw: "msedge",
    tool: "click",
    sessionID: "child-session",
    rootSessionID: "root-session",
    sessionTitle: "Test session",
    agent: "build",
    messageID: "message-1",
    ...overrides,
  }
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timeout")
    await delay(5)
  }
}

function setup(options: {
  claimTimeoutMs?: number
  responseTimeoutMs?: number
  leaseTimeoutMs?: number
  queueTimeoutMs?: number
  pin?: PinGate
  maxPinFailures?: number
} = {}) {
  const storage = new MemoryStateStore()
  const policies = new PolicyStore(storage)
  const sessions = new SessionAllowStore()
  const requested: PendingRequestInfo[] = []
  const settled: Array<{ requestID: string; outcome: SettledOutcome; decision?: string; reason?: string }> = []
  const events: CoordinatorEvents = {
    requested: (info) => {
      requested.push(info)
    },
    settled: (payload) => {
      settled.push(payload)
    },
  }
  let id = 0
  const coordinator = new AuthorizationCoordinator(policies, sessions, events, {
    claimTimeoutMs: options.claimTimeoutMs ?? 1000,
    responseTimeoutMs: options.responseTimeoutMs ?? 2000,
    leaseTimeoutMs: options.leaseTimeoutMs ?? 1000,
    queueTimeoutMs: options.queueTimeoutMs ?? 5000,
    pin: options.pin,
    maxPinFailures: options.maxPinFailures,
    idFactory: () => `req-${++id}`,
    onError: () => undefined,
  })
  return { coordinator, policies, sessions, storage, requested, settled }
}

const cleanup: AuthorizationCoordinator[] = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()?.shutdown()
})

describe("AuthorizationCoordinator", () => {
  it("asks, claims and allows once", async () => {
    const { coordinator, requested, settled } = setup()
    cleanup.push(coordinator)
    const promise = coordinator.authorize(input())
    await waitFor(() => requested.length === 1)

    expect(coordinator.claim("req-1", "client-a", "gui")).toMatchObject({ ok: true })
    expect(coordinator.claim("req-1", "client-b", "tui")).toMatchObject({ ok: false })
    expect(coordinator.heartbeat("req-1", "client-a")).toEqual({ ok: true })
    expect(await coordinator.respond({ requestID: "req-1", clientID: "client-a", decision: "allow_once" })).toEqual({
      ok: true,
    })
    await expect(promise).resolves.toEqual({ allowed: true, scope: "once" })
    expect(settled[0]).toMatchObject({ requestID: "req-1", outcome: "responded", decision: "allow_once" })
    expect(await coordinator.respond({ requestID: "req-1", clientID: "client-a", decision: "allow_once" })).toMatchObject({
      ok: false,
    })
  })

  it("re-checks policy after waiting in the queue so allow_session auto-allows the next request", async () => {
    const { coordinator, requested } = setup()
    cleanup.push(coordinator)
    const first = coordinator.authorize(input())
    const second = coordinator.authorize(input({ messageID: "message-2" }))
    await waitFor(() => requested.length === 1)

    expect(coordinator.claim("req-1", "client-a", "gui").ok).toBe(true)
    expect(await coordinator.respond({ requestID: "req-1", clientID: "client-a", decision: "allow_session" })).toEqual({
      ok: true,
    })
    await expect(first).resolves.toEqual({ allowed: true, scope: "session" })
    await expect(second).resolves.toEqual({ allowed: true, scope: "session" })
    expect(requested).toHaveLength(1)
  })

  it("re-checks global allow for queued requests too", async () => {
    const { coordinator, requested } = setup()
    cleanup.push(coordinator)
    const first = coordinator.authorize(input())
    const second = coordinator.authorize(input({ appRaw: "MSEdge", messageID: "message-2" }))
    await waitFor(() => requested.length === 1)

    coordinator.claim("req-1", "client-a", "gui")
    await coordinator.respond({ requestID: "req-1", clientID: "client-a", decision: "allow_always" })
    await expect(first).resolves.toEqual({ allowed: true, scope: "global" })
    await expect(second).resolves.toEqual({ allowed: true, scope: "global" })
    expect(requested).toHaveLength(1)
  })

  it("returns denial reasons to the caller and persists deny_always", async () => {
    const { coordinator, policies, requested } = setup()
    cleanup.push(coordinator)
    const first = coordinator.authorize(input())
    await waitFor(() => requested.length === 1)
    coordinator.claim("req-1", "client-a", "gui")
    expect(
      await coordinator.respond({
        requestID: "req-1",
        clientID: "client-a",
        decision: "deny_always",
        reason: " 不要动浏览器 ",
      }),
    ).toEqual({ ok: true })
    const denied = await first
    expect(denied).toMatchObject({ allowed: false, reason: "不要动浏览器", globalDeny: true })
    expect(denied.allowed === false && denied.message).toContain("不要动浏览器")
    expect(await policies.evaluate("process:msedge")).toEqual({ effect: "deny", reason: "不要动浏览器" })

    const next = await coordinator.authorize(input({ messageID: "message-2" }))
    expect(next).toMatchObject({ allowed: false, globalDeny: true })
    expect(requested).toHaveLength(1)
  })

  it("fails closed when no client claims in time", async () => {
    const { coordinator, settled } = setup({ claimTimeoutMs: 25 })
    cleanup.push(coordinator)
    const result = await coordinator.authorize(input())
    expect(result.allowed).toBe(false)
    expect(settled[0]).toMatchObject({ outcome: "unavailable" })
  })

  it("times out a claimed request that is never answered", async () => {
    const { coordinator, requested, settled } = setup({ responseTimeoutMs: 40, leaseTimeoutMs: 1000 })
    cleanup.push(coordinator)
    const promise = coordinator.authorize(input())
    await waitFor(() => requested.length === 1)
    coordinator.claim("req-1", "client-a", "gui")
    const result = await promise
    expect(result.allowed).toBe(false)
    expect(settled.some((item) => item.outcome === "timeout")).toBe(true)
  })

  it("re-offers a lease-expired request to another client", async () => {
    const { coordinator, requested, settled } = setup({ claimTimeoutMs: 500, leaseTimeoutMs: 30, responseTimeoutMs: 2000 })
    cleanup.push(coordinator)
    const promise = coordinator.authorize(input())
    await waitFor(() => requested.length === 1)
    expect(coordinator.claim("req-1", "client-a", "gui").ok).toBe(true)

    await waitFor(() => requested.length === 2)
    expect(settled.some((item) => item.outcome === "claim_expired")).toBe(true)
    expect(await coordinator.respond({ requestID: "req-1", clientID: "client-a", decision: "allow_once" })).toMatchObject({
      ok: false,
    })

    expect(coordinator.claim("req-1", "client-b", "tui").ok).toBe(true)
    expect(await coordinator.respond({ requestID: "req-1", clientID: "client-b", decision: "allow_once" })).toEqual({
      ok: true,
    })
    await expect(promise).resolves.toEqual({ allowed: true, scope: "once" })
  })

  it("rejects responses from clients other than the claimer", async () => {
    const { coordinator, requested } = setup()
    cleanup.push(coordinator)
    const promise = coordinator.authorize(input())
    await waitFor(() => requested.length === 1)
    coordinator.claim("req-1", "client-a", "gui")
    expect(await coordinator.respond({ requestID: "req-1", clientID: "client-b", decision: "allow_once" })).toMatchObject({
      ok: false,
    })
    expect(await coordinator.respond({ requestID: "req-1", clientID: "client-a", decision: "allow_once" })).toEqual({
      ok: true,
    })
    await promise
  })

  it("cancels pending requests on shutdown so tool calls cannot hang", async () => {
    const { coordinator, requested, settled } = setup()
    const promise = coordinator.authorize(input())
    await waitFor(() => requested.length === 1)
    coordinator.shutdown()
    const result = await promise
    expect(result.allowed).toBe(false)
    expect(settled.some((item) => item.outcome === "cancelled")).toBe(true)
  })

  it("requires the PIN on allow decisions when PIN auth is enabled", async () => {
    const pin = new FakePinGate(true)
    const { coordinator, requested } = setup({ pin })
    cleanup.push(coordinator)
    const promise = coordinator.authorize(input())
    await waitFor(() => requested.length === 1)
    expect(requested[0].pinEnabled).toBe(true)
    coordinator.claim("req-1", "client-a", "gui")

    expect(
      await coordinator.respond({ requestID: "req-1", clientID: "client-a", decision: "allow_once" }),
    ).toMatchObject({ ok: false, code: "pin_required" })
    expect(
      await coordinator.respond({ requestID: "req-1", clientID: "client-a", decision: "allow_once", pin: "0000" }),
    ).toMatchObject({ ok: false, code: "pin_invalid" })
    expect(
      await coordinator.respond({ requestID: "req-1", clientID: "client-a", decision: "allow_once", pin: "1234" }),
    ).toEqual({ ok: true })
    await expect(promise).resolves.toEqual({ allowed: true, scope: "once" })
  })

  it("does not require a PIN for deny_once, even after wrong PIN attempts or with a wrong PIN supplied", async () => {
    const pin = new FakePinGate(true)
    const { coordinator, requested, settled } = setup({ pin })
    cleanup.push(coordinator)
    const promise = coordinator.authorize(input())
    await waitFor(() => requested.length === 1)
    coordinator.claim("req-1", "client-a", "gui")

    expect(
      await coordinator.respond({ requestID: "req-1", clientID: "client-a", decision: "allow_once", pin: "0000" }),
    ).toMatchObject({ ok: false, code: "pin_invalid" })
    expect(
      await coordinator.respond({
        requestID: "req-1",
        clientID: "client-a",
        decision: "deny_once",
        reason: "只拒绝这一次",
      }),
    ).toEqual({ ok: true })
    const result = await promise
    expect(result).toMatchObject({ allowed: false, reason: "只拒绝这一次" })
    expect(settled[0]).toMatchObject({ decision: "deny_once", outcome: "responded", reason: "只拒绝这一次" })
  })

  it("does not require a PIN for deny_always and persists the global denial", async () => {
    const pin = new FakePinGate(true)
    const { coordinator, policies, requested } = setup({ pin })
    cleanup.push(coordinator)
    const first = coordinator.authorize(input())
    await waitFor(() => requested.length === 1)
    coordinator.claim("req-1", "client-a", "gui")

    expect(
      await coordinator.respond({
        requestID: "req-1",
        clientID: "client-a",
        decision: "deny_always",
        reason: "永久拒绝",
        pin: "0000",
      }),
    ).toEqual({ ok: true })
    await expect(first).resolves.toMatchObject({ allowed: false, globalDeny: true, reason: "永久拒绝" })
    expect(await policies.evaluate("process:msedge")).toEqual({ effect: "deny", reason: "永久拒绝" })

    const next = await coordinator.authorize(input({ messageID: "message-2" }))
    expect(next).toMatchObject({ allowed: false, globalDeny: true })
    expect(requested).toHaveLength(1)
  })

  it("locks out a request after repeated invalid PIN attempts", async () => {
    const pin = new FakePinGate(true)
    const { coordinator, requested } = setup({ pin, maxPinFailures: 3 })
    cleanup.push(coordinator)
    const promise = coordinator.authorize(input())
    await waitFor(() => requested.length === 1)
    coordinator.claim("req-1", "client-a", "gui")

    for (let index = 0; index < 2; index++) {
      expect(
        await coordinator.respond({ requestID: "req-1", clientID: "client-a", decision: "allow_once", pin: "bad" }),
      ).toMatchObject({ ok: false, code: "pin_invalid" })
    }
    expect(
      await coordinator.respond({ requestID: "req-1", clientID: "client-a", decision: "allow_once", pin: "bad" }),
    ).toMatchObject({ ok: false, code: "pin_locked" })
    const result = await promise
    expect(result.allowed).toBe(false)
  })

  it("allows fail-closed cancellation without a PIN", async () => {
    const pin = new FakePinGate(true)
    const { coordinator, requested, settled } = setup({ pin })
    cleanup.push(coordinator)
    const promise = coordinator.authorize(input())
    await waitFor(() => requested.length === 1)
    coordinator.claim("req-1", "client-a", "gui")

    expect(coordinator.cancel({ requestID: "req-1", clientID: "client-a", reason: "用户关闭了弹窗" })).toEqual({
      ok: true,
    })
    const result = await promise
    expect(result.allowed).toBe(false)
    expect(settled.some((item) => item.outcome === "cancelled")).toBe(true)
  })
})
