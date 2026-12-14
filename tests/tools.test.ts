import { describe, expect, it } from "vitest"
import { getOcuToolName, isExemptOcuTool, readTargetApp, resolveRootSession } from "../src/tools"

describe("OCU tool matching", () => {
  it("accepts MCP/Codemode separator variants", () => {
    expect(getOcuToolName("open-computer-use_get_app_state")).toBe("get_app_state")
    expect(getOcuToolName("open-computer-use.click")).toBe("click")
    expect(getOcuToolName("open_computer_use_list_windows")).toBe("list_windows")
    expect(getOcuToolName("bash")).toBeUndefined()
    expect(getOcuToolName("other_get_app_state")).toBeUndefined()
  })

  it("exempts only list_apps and list_windows", () => {
    expect(isExemptOcuTool("list_apps")).toBe(true)
    expect(isExemptOcuTool("list_windows")).toBe(true)
    expect(isExemptOcuTool("get_app_state")).toBe(false)
    expect(isExemptOcuTool("future_tool")).toBe(false)
  })

  it("reads a trimmed app string and fails closed otherwise", () => {
    expect(readTargetApp({ app: "  msedge " })).toBe("msedge")
    expect(readTargetApp({ app: "" })).toBeUndefined()
    expect(readTargetApp({})).toBeUndefined()
    expect(readTargetApp(null)).toBeUndefined()
    expect(readTargetApp([])).toBeUndefined()
  })
})

describe("resolveRootSession", () => {
  it("walks parentID to the root and uses root title", async () => {
    const sessions = {
      child: { id: "child", parentID: "parent", title: "child title" },
      parent: { id: "parent", parentID: "root", title: "parent title" },
      root: { id: "root", title: "root title" },
    }
    const result = await resolveRootSession("child", async (id) => sessions[id as keyof typeof sessions] as any)
    expect(result).toEqual({ rootSessionID: "root", sessionTitle: "root title" })
  })

  it("does not loop forever on cycle and falls back safely", async () => {
    const sessions: Record<string, { id: string; parentID?: string; title?: string }> = {
      a: { id: "a", parentID: "b", title: "A" },
      b: { id: "b", parentID: "a", title: "B" },
    }
    const result = await resolveRootSession("a", async (id) => sessions[id])
    expect(result.rootSessionID).toBe("a")
  })

  it("falls back to sessionID when lookup fails", async () => {
    const result = await resolveRootSession("s1", async () => {
      throw new Error("not found")
    })
    expect(result.rootSessionID).toBe("s1")
  })
})
