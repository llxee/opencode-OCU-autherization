import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  changePin,
  disablePin,
  disablePinWithHello,
  enablePin,
  getAdminState,
  revokePolicyAsAdmin,
} from "../src/admin"
import { PinService } from "../src/pin"
import { PolicyStore } from "../src/policy"
import { FileStateStore, normalizeAuthState, StateFileError } from "../src/state-file"

const dirs: string[] = []

async function tempStore(): Promise<FileStateStore> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ocu-auth-test-"))
  dirs.push(dir)
  return new FileStateStore(path.join(dir, "state.json"))
}

afterEach(async () => {
  while (dirs.length) {
    const dir = dirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

describe("FileStateStore", () => {
  it("serializes concurrent updates across calls and reads them back", async () => {
    const store = await tempStore()
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        store.update((draft) => {
          draft.policies[`process:app${index}`] = {
            effect: index % 2 === 0 ? "allow" : "deny",
            appName: `app${index}`,
            updatedAt: index,
          }
        }),
      ),
    )
    const state = await store.read()
    expect(Object.keys(state.policies)).toHaveLength(8)
  })

  it("fails closed when an enabled PIN configuration is corrupted", async () => {
    const store = await tempStore()
    await writeFile(store.filePath, JSON.stringify({ version: 1, policies: {}, pin: { enabled: true } }), "utf8")
    await expect(store.read()).rejects.toBeInstanceOf(StateFileError)
    expect(() => normalizeAuthState({ pin: { enabled: "yes" } })).toThrow(StateFileError)
  })
})

describe("PIN administration", () => {
  it("enables, verifies, changes and disables PIN", async () => {
    const store = await tempStore()
    const pin = new PinService(store)

    expect((await pin.isEnabled())).toBe(false)
    expect(await enablePin("12", store)).toMatchObject({ ok: false })
    expect(await enablePin("1234", store)).toEqual({ ok: true })
    expect(await pin.isEnabled()).toBe(true)
    expect(await pin.verify("1234")).toEqual({ enabled: true, ok: true })
    expect(await pin.verify("0000")).toMatchObject({ enabled: true, ok: false, code: "pin_invalid" })
    expect(await pin.verify(undefined)).toMatchObject({ enabled: true, ok: false, code: "pin_required" })

    expect(await enablePin("5678", store)).toMatchObject({ ok: false })
    expect(await changePin("0000", "5678", store)).toMatchObject({ ok: false })
    expect(await changePin("1234", "5678", store)).toEqual({ ok: true })
    expect(await pin.verify("1234")).toMatchObject({ ok: false })
    expect(await pin.verify("5678")).toEqual({ enabled: true, ok: true })

    expect(await disablePin("1234", store)).toMatchObject({ ok: false })
    expect(await disablePin("5678", store)).toEqual({ ok: true })
    expect(await pin.isEnabled()).toBe(false)
  })

  it("disables PIN through Windows Hello verification as the alternative to the current PIN", async () => {
    const store = await tempStore()
    const pin = new PinService(store)
    expect(await disablePinWithHello({ store, verifyHello: async () => ({ ok: true }) })).toMatchObject({ ok: false })
    await enablePin("1234", store)

    let calls = 0
    let helloResult: { ok: boolean; error?: string; status?: string } = { ok: false, error: "已取消 Windows 安全验证" }
    const verifyHello = async () => {
      calls += 1
      return helloResult
    }

    expect(await disablePinWithHello({ store, verifyHello })).toEqual({ ok: false, error: "已取消 Windows 安全验证" })
    expect(calls).toBe(1)
    expect(await pin.isEnabled()).toBe(true)

    helloResult = { ok: true, status: "Verified" }
    expect(await disablePinWithHello({ store, verifyHello })).toEqual({ ok: true })
    expect(calls).toBe(2)
    expect(await pin.isEnabled()).toBe(false)
  })

  it("exposes only pinEnabled and policies in admin state", async () => {
    const store = await tempStore()
    await new PolicyStore(store).setEffect("process:msedge", "msedge", "deny", "reason")
    await enablePin("1234", store)
    const state = await getAdminState(store)
    expect(state.pinEnabled).toBe(true)
    expect(state.policies).toHaveLength(1)
    expect(JSON.stringify(state)).not.toContain("salt")
    expect(JSON.stringify(state)).not.toContain("hash")
  })
})

describe("revokePolicyAsAdmin", () => {
  it("revokes directly even when PIN auth is enabled, without PIN or Windows Security verification", async () => {
    const store = await tempStore()
    const policies = new PolicyStore(store)
    await policies.setEffect("process:msedge", "msedge", "deny", "blocked")
    await enablePin("1234", store)

    let helloCalls = 0
    const verifyHello = async () => {
      helloCalls += 1
      return { ok: false, error: "should not be called" }
    }

    expect(await revokePolicyAsAdmin("process:msedge", { store, verifyHello })).toEqual({ ok: true })
    expect(helloCalls).toBe(0)
    expect(await policies.evaluate("process:msedge")).toBeUndefined()
  })

  it("revokes directly when PIN auth is not enabled", async () => {
    const store = await tempStore()
    const policies = new PolicyStore(store)
    await policies.setEffect("process:msedge", "msedge", "allow")
    let helloCalls = 0
    const verifyHello = async () => {
      helloCalls += 1
      return { ok: true }
    }
    expect(await revokePolicyAsAdmin("process:msedge", { store, verifyHello })).toEqual({ ok: true })
    expect(helloCalls).toBe(0)
    expect(await policies.evaluate("process:msedge")).toBeUndefined()
  })
})
