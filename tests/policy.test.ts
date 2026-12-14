import { describe, expect, it } from "vitest"
import { PolicyStore, SessionAllowStore, evaluateAccess, type StateStoreLike } from "../src/policy"
import { emptyState, type AuthState } from "../src/state-file"

class MemoryStateStore implements StateStoreLike {
  state: AuthState = emptyState()
  private chain: Promise<void> = Promise.resolve()

  async read(): Promise<AuthState> {
    return structuredClone(this.state)
  }

  update(work: (draft: AuthState) => void | Promise<void>): Promise<AuthState> {
    const next = this.chain.then(async () => {
      const draft = structuredClone(this.state)
      await work(draft)
      this.state = draft
      return structuredClone(this.state)
    })
    this.chain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }
}

describe("PolicyStore", () => {
  it("persists, lists, overwrites and revokes global policies", async () => {
    const store = new MemoryStateStore()
    let now = 1000
    const policies = new PolicyStore(store, () => now++)

    await policies.setEffect("process:msedge", "msedge", "allow")
    await policies.setEffect("process:notepad", "notepad", "deny", "  不允许操作  ")
    await policies.setEffect("process:msedge", "msedge", "deny", "changed")

    expect(await policies.evaluate("process:msedge")).toEqual({ effect: "deny", reason: "changed" })
    expect(await policies.list()).toEqual([
      { appKey: "process:msedge", appName: "msedge", effect: "deny", reason: "changed", updatedAt: 1002 },
      { appKey: "process:notepad", appName: "notepad", effect: "deny", reason: "不允许操作", updatedAt: 1001 },
    ])

    expect(await policies.revoke("process:notepad")).toBe(true)
    expect(await policies.revoke("process:notepad")).toBe(false)
    expect(await policies.evaluate("process:notepad")).toBeUndefined()
  })

  it("serializes concurrent read-modify-write operations", async () => {
    const store = new MemoryStateStore()
    const policies = new PolicyStore(store)
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        policies.setEffect(`process:app${index}`, `app${index}`, index % 2 === 0 ? "allow" : "deny"),
      ),
    )
    const list = await policies.list()
    expect(list).toHaveLength(10)
  })
})

describe("evaluateAccess", () => {
  it("applies global deny > global allow > session allow > ask", async () => {
    const store = new MemoryStateStore()
    const policies = new PolicyStore(store)
    const sessions = new SessionAllowStore()

    expect(await evaluateAccess(policies, sessions, "root-1", "process:a")).toEqual({ effect: "ask" })

    sessions.allow("root-1", "process:a")
    expect(await evaluateAccess(policies, sessions, "root-1", "process:a")).toEqual({
      effect: "allow",
      scope: "session",
    })
    expect(await evaluateAccess(policies, sessions, "root-2", "process:a")).toEqual({ effect: "ask" })

    await policies.setEffect("process:a", "a", "allow")
    expect(await evaluateAccess(policies, sessions, "root-1", "process:a")).toEqual({
      effect: "allow",
      scope: "global",
    })

    await policies.setEffect("process:a", "a", "deny", "blocked")
    expect(await evaluateAccess(policies, sessions, "root-1", "process:a")).toEqual({
      effect: "deny",
      scope: "global",
      reason: "blocked",
    })
  })
})
