import { describe, expect, it } from "vitest"
import {
  CanonicalAppError,
  CanonicalAppResolver,
  parseListApps,
  type CommandResult,
  type CommandRunner,
} from "../src/canonical"

const LIST_APPS_TEXT = [
  "cc-switch -- cc-switch [running, pid=26492, window=CC Switch]",
  "explorer -- explorer [running, pid=916, window=scripts - 文件资源管理器]",
  "msedge -- msedge [running, pid=22828, window=hello - Microsoft Edge]",
  "OpenCode -- OpenCode [running, pid=22424, window=OpenCode]",
  "Taskbar -- explorer [running, pid=15220, window=Taskbar at 0,0]",
].join("\n")

function ocuPayload(text: string, isError = false) {
  return JSON.stringify({ content: [{ type: "text", text }], isError })
}

function makeRunner(options?: { appsText?: string; windowsJson?: string }): CommandRunner {
  const appsText = options?.appsText ?? LIST_APPS_TEXT
  return async (_bin, args): Promise<CommandResult> => {
    if (args[0] === "call" && args[1] === "list_apps") {
      return { code: 0, stdout: ocuPayload(appsText), stderr: "" }
    }
    if (args[0] === "call" && args[1] === "list_windows") {
      if (options?.windowsJson) {
        return { code: 0, stdout: ocuPayload(options.windowsJson), stderr: "" }
      }
      return { code: 1, stdout: ocuPayload('appNotFound("unknown")', true), stderr: "" }
    }
    return { code: 1, stdout: "", stderr: "unexpected command" }
  }
}

describe("parseListApps", () => {
  it("parses display name, process name, pid and windows", () => {
    const apps = parseListApps(LIST_APPS_TEXT)
    expect(apps).toHaveLength(5)
    expect(apps.find((app) => app.displayName === "msedge")).toMatchObject({
      displayName: "msedge",
      processName: "msedge",
      pid: 22828,
    })
    expect(apps.find((app) => app.displayName === "Taskbar")).toMatchObject({
      processName: "explorer",
      pid: 15220,
    })
  })
})

describe("CanonicalAppResolver", () => {
  it("normalizes case variants, display names and PIDs to one process key", async () => {
    const resolver = new CanonicalAppResolver({ ocuBin: "C:\\fake\\open-computer-use.exe", runner: makeRunner() })
    const a = await resolver.resolve("msedge")
    const b = await resolver.resolve("MSEdge")
    const c = await resolver.resolve("22828")
    const taskbar = await resolver.resolve("Taskbar")

    expect(a).toMatchObject({ key: "process:msedge", name: "msedge", kind: "name" })
    expect(b).toMatchObject({ key: "process:msedge", name: "msedge" })
    expect(c).toMatchObject({ key: "process:msedge", name: "msedge", kind: "pid" })
    expect(taskbar).toMatchObject({ key: "process:explorer", name: "explorer" })
  })

  it("rejects unknown apps instead of falling back to raw-string policies", async () => {
    const resolver = new CanonicalAppResolver({ ocuBin: "C:\\fake\\open-computer-use.exe", runner: makeRunner() })
    await expect(resolver.resolve("Microsoft Edge")).rejects.toBeInstanceOf(CanonicalAppError)
    await expect(resolver.resolve("99999")).rejects.toBeInstanceOf(CanonicalAppError)
  })

  it("rejects ambiguous aliases", async () => {
    const apps = [
      "SameName -- alpha [running, pid=100, window=A]",
      "SameName -- beta [running, pid=101, window=B]",
    ].join("\n")
    const resolver = new CanonicalAppResolver({
      ocuBin: "C:\\fake\\open-computer-use.exe",
      runner: makeRunner({ appsText: apps }),
    })
    await expect(resolver.resolve("SameName")).rejects.toThrow(/无法唯一确定/)
  })

  it("falls back to list_windows + PID mapping for title-like inputs", async () => {
    const resolver = new CanonicalAppResolver({
      ocuBin: "C:\\fake\\open-computer-use.exe",
      runner: makeRunner({
        windowsJson: JSON.stringify({ windows: [{ pid: 22424, title: "OpenCode" }] }),
      }),
    })
    const app = await resolver.resolve("OpenCode Window Title")
    expect(app).toMatchObject({ key: "process:opencode", name: "OpenCode" })
  })
})
