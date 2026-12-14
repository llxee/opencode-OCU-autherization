import { spawn } from "node:child_process"
import { access } from "node:fs/promises"
import path from "node:path"

export class CanonicalAppError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CanonicalAppError"
  }
}

export type CanonicalApp = {
  /** Stable policy key: process:<lowercase process image name without .exe>. */
  key: string
  /** Display name of the canonical application. */
  name: string
  /** Original app argument supplied by the model. */
  raw: string
  /** How the raw input was interpreted. */
  kind: "name" | "pid"
}

export interface CommandResult {
  code: number
  stdout: string
  stderr: string
}

export type CommandRunner = (bin: string, args: string[], timeoutMs: number) => Promise<CommandResult>

export type CanonicalResolverOptions = {
  ocuBin?: string
  runner?: CommandRunner
  now?: () => number
  cacheTtlMs?: number
  listAppsTtlMs?: number
  commandTimeoutMs?: number
}

type AppEntry = {
  displayName: string
  processName: string
  pid: number
  window: string
}

const LIST_APPS_LINE = /^(.+?)\s+--\s+(.+?)\s+\[running,\s*pid=(\d+),\s*window=(.*)\]$/

function cleanProcessName(value: string): string {
  const trimmed = value.trim()
  return /\.exe$/i.test(trimmed) ? trimmed.slice(0, -4) : trimmed
}

function normalizeName(value: string): string {
  return cleanProcessName(value).trim().toLowerCase()
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

export const defaultCommandRunner: CommandRunner = (bin, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    let stdout = ""
    let stderr = ""
    let settled = false
    let child: ReturnType<typeof spawn>

    try {
      child = spawn(bin, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    } catch (error) {
      reject(error)
      return
    }

    const finish = (error: Error | undefined, code: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve({ code: code ?? 1, stdout, stderr })
    }

    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // ignore
      }
      finish(new Error(`命令超时（${timeoutMs}ms）: ${bin}`), null)
    }, timeoutMs)

    child.stdout?.setEncoding("utf8")
    child.stderr?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk
      if (stdout.length > 4_000_000) {
        try {
          child.kill()
        } catch {
          // ignore
        }
        finish(new Error("命令输出过大"), null)
      }
    })
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk
    })
    child.on("error", (error) => finish(error instanceof Error ? error : new Error(String(error)), null))
    child.on("close", (code) => finish(undefined, code))
  })

export function parseListApps(text: string): AppEntry[] {
  const entries: AppEntry[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = LIST_APPS_LINE.exec(line)
    if (!match) continue
    const pid = Number(match[3])
    if (!Number.isSafeInteger(pid) || pid <= 0) continue
    entries.push({
      displayName: match[1].trim(),
      processName: cleanProcessName(match[2]),
      pid,
      window: match[4].trim(),
    })
  }
  return entries
}

function parseOcuPayload(stdout: string, stderr: string): string {
  let payload: unknown
  try {
    payload = JSON.parse(stdout)
  } catch {
    const detail = (stderr || stdout).trim().slice(0, 400)
    throw new CanonicalAppError(`Open Computer Use CLI 返回了无法解析的输出${detail ? `: ${detail}` : ""}`)
  }
  if (typeof payload !== "object" || payload === null) {
    throw new CanonicalAppError("Open Computer Use CLI 返回了意外的输出")
  }
  const object = payload as { isError?: unknown; content?: unknown }
  const content = Array.isArray(object.content) ? object.content : []
  const text = content
    .filter((item): item is { type?: unknown; text?: unknown } => typeof item === "object" && item !== null)
    .filter((item) => item.type === "text" && typeof item.text === "string")
    .map((item) => item.text as string)
    .join("\n")

  if (object.isError === true) {
    const detail = text.trim().slice(0, 500)
    throw new CanonicalAppError(detail || "Open Computer Use CLI 调用失败")
  }
  return text
}

async function whereFirst(runner: CommandRunner, fileName: string): Promise<string | undefined> {
  try {
    const result = await runner("where.exe", [fileName], 5000)
    if (result.code !== 0) return undefined
    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean)
  } catch {
    return undefined
  }
}

async function nativeWindowsTargetFromCmd(cmdPath: string): Promise<string | undefined> {
  const npmDir = path.dirname(cmdPath)
  const packageRoot = path.join(npmDir, "node_modules", "open-computer-use")
  const arch = process.arch === "arm64" ? "arm64" : "amd64"
  const candidate = path.join(packageRoot, "dist", "windows", arch, "open-computer-use.exe")
  return (await exists(candidate)) ? candidate : undefined
}

/**
 * Resolves an executable path without invoking cmd.exe with untrusted arguments.
 * The npm-global .cmd wrapper points at the native OCU executable in node_modules.
 */
async function resolveDefaultBinary(runner: CommandRunner, configured?: string): Promise<string> {
  if (process.platform !== "win32") {
    return configured?.trim() || process.env.OCU_AUTH_OCU_BIN?.trim() || "open-computer-use"
  }

  const requested = configured?.trim() || process.env.OCU_AUTH_OCU_BIN?.trim()
  if (requested) {
    if (/\.cmd$/i.test(requested)) {
      const native = await nativeWindowsTargetFromCmd(requested)
      if (native) return native
      const whereCmd = await whereFirst(runner, "open-computer-use.cmd")
      if (whereCmd) {
        const fallback = await nativeWindowsTargetFromCmd(whereCmd)
        if (fallback) return fallback
      }
      throw new CanonicalAppError("ocuBin 指向 .cmd 包装器，但找不到其对应的原生 open-computer-use.exe")
    }
    if (path.isAbsolute(requested) || /[\\/]/.test(requested) || /\.exe$/i.test(requested)) {
      return requested
    }
    const found = await whereFirst(runner, `${requested}.exe`)
    if (found) return found
    const cmd = await whereFirst(runner, `${requested}.cmd`)
    if (cmd) {
      const native = await nativeWindowsTargetFromCmd(cmd)
      if (native) return native
    }
    return requested
  }

  const direct = await whereFirst(runner, "open-computer-use.exe")
  if (direct) return direct
  const cmd = await whereFirst(runner, "open-computer-use.cmd")
  if (cmd) {
    const native = await nativeWindowsTargetFromCmd(cmd)
    if (native) return native
  }
  const ocuCmd = await whereFirst(runner, "ocu.cmd")
  if (ocuCmd) {
    const native = await nativeWindowsTargetFromCmd(ocuCmd)
    if (native) return native
  }
  throw new CanonicalAppError(
    "找不到 open-computer-use 可执行文件；请确认已安装 Open Computer Use，或通过插件 options.ocuBin 指定原生可执行文件路径",
  )
}

export class CanonicalAppResolver {
  private readonly runner: CommandRunner
  private readonly now: () => number
  private readonly cacheTtlMs: number
  private readonly listAppsTtlMs: number
  private readonly commandTimeoutMs: number
  private binaryPromise: Promise<string> | undefined
  private appsCache: { at: number; entries: AppEntry[] } | undefined
  private rawCache = new Map<string, { at: number; app: CanonicalApp }>()

  constructor(private readonly options: CanonicalResolverOptions = {}) {
    this.runner = options.runner ?? defaultCommandRunner
    this.now = options.now ?? Date.now
    this.cacheTtlMs = options.cacheTtlMs ?? 10_000
    this.listAppsTtlMs = options.listAppsTtlMs ?? 5_000
    this.commandTimeoutMs = options.commandTimeoutMs ?? 15_000
  }

  private getBinary(): Promise<string> {
    if (!this.binaryPromise) {
      this.binaryPromise = resolveDefaultBinary(this.runner, this.options.ocuBin).catch((error) => {
        this.binaryPromise = undefined
        throw error
      })
    }
    return this.binaryPromise
  }

  private async callCli(tool: string, args?: Record<string, unknown>): Promise<string> {
    const bin = await this.getBinary()
    const cliArgs = ["call", tool, ...(args ? ["--args", JSON.stringify(args)] : [])]
    const result = await this.runner(bin, cliArgs, this.commandTimeoutMs)
    if (result.code !== 0 && !result.stdout.trim()) {
      const detail = (result.stderr || `exit code ${result.code}`).trim().slice(0, 400)
      throw new CanonicalAppError(`Open Computer Use CLI 调用失败: ${detail}`)
    }
    return parseOcuPayload(result.stdout, result.stderr)
  }

  private async loadApps(force: boolean): Promise<AppEntry[]> {
    const at = this.now()
    if (!force && this.appsCache && at - this.appsCache.at < this.listAppsTtlMs) {
      return this.appsCache.entries
    }
    const text = await this.callCli("list_apps")
    const entries = parseListApps(text)
    this.appsCache = { at, entries }
    return entries
  }

  private pickSingle(raw: string, names: Iterable<string>): CanonicalApp | undefined {
    const unique = new Map<string, string>()
    for (const name of names) {
      const normalized = normalizeName(name)
      if (normalized && !unique.has(normalized)) unique.set(normalized, cleanProcessName(name))
    }
    if (unique.size === 0) return undefined
    if (unique.size > 1) {
      throw new CanonicalAppError(
        `无法唯一确定应用「${raw}」的身份（匹配到多个应用：${Array.from(unique.values()).join(", ")}）`,
      )
    }
    const [normalized, display] = Array.from(unique.entries())[0]
    return { key: `process:${normalized}`, name: display, raw, kind: "name" }
  }

  private async resolveNonNumeric(raw: string): Promise<CanonicalApp> {
    const normalizedRaw = normalizeName(raw)
    const matchAlias = (entries: AppEntry[]): string[] => {
      const names: string[] = []
      for (const entry of entries) {
        if (normalizeName(entry.displayName) === normalizedRaw || normalizeName(entry.processName) === normalizedRaw) {
          names.push(entry.processName)
        }
      }
      return names
    }

    let entries = await this.loadApps(false)
    let names = matchAlias(entries)
    if (names.length === 0) {
      // A new app may have started after the snapshot was cached.
      entries = await this.loadApps(true)
      names = matchAlias(entries)
    }

    if (names.length > 0) {
      const app = this.pickSingle(raw, names)
      if (app) return app
    }

    // Fallback for window-title style inputs: list windows and map their PIDs to process names.
    const text = await this.callCli("list_windows", { app: raw })
    let windows: Array<{ pid?: unknown }>
    try {
      const parsed = JSON.parse(text) as { windows?: Array<{ pid?: unknown }> }
      windows = Array.isArray(parsed.windows) ? parsed.windows : []
    } catch {
      throw new CanonicalAppError(`无法解析「${raw}」的窗口信息`)
    }
    const pids = new Set(windows.map((w) => (typeof w.pid === "number" ? w.pid : Number.NaN)).filter(Number.isFinite))
    if (pids.size === 0) {
      throw new CanonicalAppError(`无法确定应用「${raw}」对应的进程`)
    }
    const fresh = await this.loadApps(true)
    const namesFromPids: string[] = []
    for (const entry of fresh) {
      if (pids.has(entry.pid)) namesFromPids.push(entry.processName)
    }
    const app = this.pickSingle(raw, namesFromPids)
    if (!app) {
      throw new CanonicalAppError(`无法把应用「${raw}」的窗口 PID 映射为应用身份`)
    }
    return app
  }

  async resolve(rawInput: string): Promise<CanonicalApp> {
    const raw = rawInput.trim()
    if (!raw) throw new CanonicalAppError("目标应用 app 为空")

    const numeric = /^\d+$/.test(raw)
    if (!numeric) {
      const cached = this.rawCache.get(raw)
      if (cached && this.now() - cached.at < this.cacheTtlMs) {
        return { ...cached.app, raw }
      }
    }

    let app: CanonicalApp
    if (numeric) {
      const pid = Number(raw)
      const entries = await this.loadApps(true)
      const names = entries.filter((entry) => entry.pid === pid).map((entry) => entry.processName)
      if (names.length === 0) {
        throw new CanonicalAppError(`未找到 PID ${pid} 对应的应用身份`)
      }
      const picked = this.pickSingle(raw, names)
      if (!picked) throw new CanonicalAppError(`未找到 PID ${pid} 对应的应用身份`)
      app = { ...picked, kind: "pid" }
    } else {
      app = { ...(await this.resolveNonNumeric(raw)), kind: "name" }
    }

    if (!numeric) {
      this.rawCache.set(raw, { at: this.now(), app })
      if (this.rawCache.size > 200) {
        const oldest = Array.from(this.rawCache.entries()).sort((a, b) => a[1].at - b[1].at)[0]
        if (oldest) this.rawCache.delete(oldest[0])
      }
    }
    return app
  }

  clearCache(): void {
    this.appsCache = undefined
    this.rawCache.clear()
  }
}
