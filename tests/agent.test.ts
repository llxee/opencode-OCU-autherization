import { describe, expect, it, vi } from "vitest"
import { AuthAgent, type RpcCapableClient } from "../src/agent"
import type { PendingRequestInfo } from "../src/rpc"

const request: PendingRequestInfo = {
  requestID: "req-1",
  appKey: "process:msedge",
  appName: "msedge",
  appRaw: "msedge",
  tool: "click",
  sessionID: "session-1",
  rootSessionID: "root-1",
  agent: "build",
  createdAt: 1,
  status: "offered",
  pinEnabled: false,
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

function setup() {
  let offered: PendingRequestInfo | undefined = request
  const eventHandlers = new Map<string, (event: any) => void>()
  const calls: Record<string, any[]> = { listPending: [], claim: [], heartbeat: [], respond: [], cancel: [], release: [] }
  const rpc = {
    listPending: vi.fn(async (input: any, options: any) => {
      calls.listPending.push({ input, options })
      return { requests: offered ? [offered] : [] }
    }),
    claim: vi.fn(async (input: any, options: any) => {
      calls.claim.push({ input, options })
      if (!offered || offered.requestID !== input.requestID) return { ok: false, error: "gone" }
      offered = { ...offered, status: "claimed", claimedBy: input.clientID }
      return { ok: true, request: offered }
    }),
    heartbeat: vi.fn(async (input: any, options: any) => {
      calls.heartbeat.push({ input, options })
      return { ok: true }
    }),
    respond: vi.fn(async (input: any, options: any) => {
      calls.respond.push({ input, options })
      return { ok: true }
    }),
    cancel: vi.fn(async (input: any, options: any) => {
      calls.cancel.push({ input, options })
      return { ok: true }
    }),
    release: vi.fn(async (input: any, options: any) => {
      calls.release.push({ input, options })
      return { ok: true }
    }),
    events: {
      on: (name: string, handler: (event: any) => void) => {
        eventHandlers.set(name, handler)
        return () => eventHandlers.delete(name)
      },
    },
  }
  const client: RpcCapableClient = { rpc: () => rpc }
  return { client, rpc, calls, eventHandlers, setOffered: (value: PendingRequestInfo | undefined) => (offered = value) }
}

describe("AuthAgent", () => {
  it("polls, claims with location, responds and keeps heartbeat alive", async () => {
    const fake = setup()
    const requests: PendingRequestInfo[] = []
    const settled: string[] = []
    const agent = new AuthAgent({
      kind: "tui",
      getClient: () => fake.client,
      getLocations: () => ["C:\\project-a"],
      handlers: {
        onRequest: (value) => requests.push(value),
        onSettled: (id) => settled.push(id),
      },
      pollIntervalMs: 10_000,
      heartbeatIntervalMs: 20,
    })
    agent.start()
    await waitFor(() => requests.length === 1)

    expect(fake.calls.listPending[0].options).toEqual({ location: { directory: "C:\\project-a" } })
    expect(fake.calls.claim[0]).toMatchObject({
      input: { requestID: "req-1", kind: "tui" },
      options: { location: { directory: "C:\\project-a" } },
    })

    await waitFor(() => fake.calls.heartbeat.length > 0)
    expect(fake.calls.heartbeat[0].options).toEqual({ location: { directory: "C:\\project-a" } })

    expect(await agent.respond("req-1", "allow_once")).toEqual({ ok: true })
    expect(fake.calls.respond[0]).toMatchObject({
      input: { requestID: "req-1", decision: "allow_once" },
      options: { location: { directory: "C:\\project-a" } },
    })
    expect(settled).toEqual([])
    agent.dispose()
  })

  it("closes the local dialog when a settled event arrives", async () => {
    const fake = setup()
    const requests: PendingRequestInfo[] = []
    const settled: Array<{ id: string; outcome: string }> = []
    const agent = new AuthAgent({
      kind: "gui",
      getClient: () => fake.client,
      getLocations: () => ["C:\\project-a"],
      handlers: {
        onRequest: (value) => requests.push(value),
        onSettled: (id, info) => settled.push({ id, outcome: info.outcome }),
      },
      pollIntervalMs: 10_000,
    })
    agent.start()
    await waitFor(() => requests.length === 1)

    fake.eventHandlers.get("settled")?.({
      data: { requestID: "req-1", outcome: "timeout" },
      location: { directory: "C:\\project-a" },
    })
    expect(settled).toEqual([{ id: "req-1", outcome: "timeout" }])
    expect(agent.isActive("req-1")).toBe(false)
    agent.dispose()
  })

  it("forwards PIN on respond and cancels without PIN", async () => {
    const fake = setup()
    const agent = new AuthAgent({
      kind: "gui",
      getClient: () => fake.client,
      handlers: {
        onRequest: () => undefined,
        onSettled: () => undefined,
      },
      pollIntervalMs: 10_000,
    })
    agent.start()
    await waitFor(() => agent.isActive("req-1"))

    await agent.respond("req-1", "allow_once", undefined, "2468")
    expect(fake.calls.respond[0].input).toMatchObject({ decision: "allow_once", pin: "2468" })

    const second = { ...request, requestID: "req-2", status: "offered" as const }
    fake.setOffered(second)
    fake.eventHandlers.get("requested")?.({ data: second })
    await waitFor(() => agent.isActive("req-2"))
    expect(await agent.cancel("req-2", "用户关闭了弹窗")).toEqual({ ok: true })
    expect(fake.calls.cancel[0].input).toMatchObject({ requestID: "req-2", reason: "用户关闭了弹窗" })
    expect(fake.calls.cancel[0].input.pin).toBeUndefined()
    agent.dispose()
  })
})
