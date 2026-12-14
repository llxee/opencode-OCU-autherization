import { randomUUID } from "node:crypto"
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

export type PolicyEffect = "allow" | "deny"

export type StoredPolicy = {
  effect: PolicyEffect
  appName: string
  reason?: string
  updatedAt: number
}

export type PolicyView = {
  appKey: string
  appName: string
  effect: PolicyEffect
  reason?: string
  updatedAt: number
}

export type DisabledPinConfig = {
  enabled: false
}

export type EnabledPinConfig = {
  enabled: true
  salt: string
  hash: string
  keylen: number
  N: number
  r: number
  p: number
  updatedAt: number
}

export type PinConfig = DisabledPinConfig | EnabledPinConfig

export type AuthState = {
  version: 1
  policies: Record<string, StoredPolicy>
  pin: PinConfig
}

export class StateFileError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "StateFileError"
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function emptyState(): AuthState {
  return { version: 1, policies: {}, pin: { enabled: false } }
}

export function defaultStateFile(): string {
  const explicitFile = process.env.OCU_AUTH_STATE_FILE?.trim()
  if (explicitFile) return path.resolve(explicitFile)
  const explicitDir = process.env.OCU_AUTH_STATE_DIR?.trim()
  const dir = explicitDir
    ? path.resolve(explicitDir)
    : path.join(os.homedir(), ".local", "share", "opencode", "ocu-auth")
  return path.join(dir, "state.json")
}

function normalizePin(raw: unknown): PinConfig {
  if (raw === undefined || raw === null) return { enabled: false }
  if (!isRecord(raw)) throw new StateFileError("PIN 配置格式无效")
  if (raw.enabled === false || raw.enabled === undefined) return { enabled: false }
  if (raw.enabled !== true) throw new StateFileError("PIN 配置格式无效")

  const salt = raw.salt
  const hash = raw.hash
  const keylen = raw.keylen
  const N = raw.N
  const r = raw.r
  const p = raw.p
  const updatedAt = raw.updatedAt
  if (
    typeof salt !== "string" ||
    !salt ||
    typeof hash !== "string" ||
    !hash ||
    typeof keylen !== "number" ||
    !Number.isInteger(keylen) ||
    keylen <= 0 ||
    typeof N !== "number" ||
    !Number.isInteger(N) ||
    N < 2 ||
    typeof r !== "number" ||
    !Number.isInteger(r) ||
    r <= 0 ||
    typeof p !== "number" ||
    !Number.isInteger(p) ||
    p <= 0 ||
    typeof updatedAt !== "number" ||
    !Number.isFinite(updatedAt)
  ) {
    // A corrupted enabled-PIN configuration must fail closed, not silently disable PIN protection.
    throw new StateFileError("PIN 配置损坏")
  }
  return { enabled: true, salt, hash, keylen, N, r, p, updatedAt }
}

export function normalizeAuthState(raw: unknown): AuthState {
  if (!isRecord(raw)) return emptyState()

  const policies: Record<string, StoredPolicy> = {}
  if (isRecord(raw.policies)) {
    for (const [appKey, value] of Object.entries(raw.policies)) {
      if (!isRecord(value)) continue
      if (value.effect !== "allow" && value.effect !== "deny") continue
      const appName = typeof value.appName === "string" && value.appName.trim() ? value.appName : appKey
      const updatedAt =
        typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) ? value.updatedAt : 0
      const reason =
        typeof value.reason === "string" && value.reason.trim() ? value.reason.trim() : undefined
      policies[appKey] = {
        effect: value.effect,
        appName,
        updatedAt,
        ...(reason ? { reason } : {}),
      }
    }
  }

  return {
    version: 1,
    policies,
    pin: normalizePin(raw.pin),
  }
}

function parseStateText(text: string): AuthState {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new StateFileError("插件状态文件不是有效的 JSON")
  }
  return normalizeAuthState(parsed)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Shared JSON state used by the server plugin, Desktop main process and TUI.
 * Writes use a short-lived lock file plus atomic rename so concurrent processes do not lose updates.
 */
export class FileStateStore {
  readonly filePath: string
  private readonly lockTimeoutMs: number
  private readonly staleLockMs: number

  constructor(filePath: string = defaultStateFile(), options: { lockTimeoutMs?: number; staleLockMs?: number } = {}) {
    this.filePath = filePath
    this.lockTimeoutMs = options.lockTimeoutMs ?? 3_000
    this.staleLockMs = options.staleLockMs ?? 15_000
  }

  private async readFromDisk(): Promise<AuthState> {
    let text: string
    try {
      text = await readFile(this.filePath, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState()
      throw error
    }
    return parseStateText(text)
  }

  async read(): Promise<AuthState> {
    return this.readFromDisk()
  }

  private async acquireLock(): Promise<() => Promise<void>> {
    const dir = path.dirname(this.filePath)
    await mkdir(dir, { recursive: true })
    const lockPath = `${this.filePath}.lock`
    const deadline = Date.now() + this.lockTimeoutMs

    while (true) {
      try {
        const handle = await open(lockPath, "wx")
        await handle.writeFile(`${process.pid}\n${Date.now()}\n`, "utf8").catch(() => undefined)
        return async () => {
          await handle.close().catch(() => undefined)
          await unlink(lockPath).catch(() => undefined)
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        try {
          const info = await stat(lockPath)
          if (Date.now() - info.mtimeMs > this.staleLockMs) {
            await unlink(lockPath).catch(() => undefined)
            continue
          }
        } catch {
          continue
        }
        if (Date.now() >= deadline) {
          throw new StateFileError("等待授权状态文件锁超时")
        }
        await delay(20 + Math.floor(Math.random() * 20))
      }
    }
  }

  private async writeAtomic(state: AuthState): Promise<void> {
    const dir = path.dirname(this.filePath)
    await mkdir(dir, { recursive: true })
    const tempFile = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(tempFile, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
    await rename(tempFile, this.filePath)
  }

  async update(work: (draft: AuthState) => void | Promise<void>): Promise<AuthState> {
    const release = await this.acquireLock()
    try {
      const current = await this.readFromDisk()
      const draft = structuredClone(current)
      await work(draft)
      const next = normalizeAuthState(draft)
      await this.writeAtomic(next)
      return next
    } finally {
      await release()
    }
  }
}

export function policyViews(state: AuthState): PolicyView[] {
  return Object.entries(state.policies)
    .map(([appKey, policy]) => ({
      appKey,
      appName: policy.appName,
      effect: policy.effect,
      updatedAt: policy.updatedAt,
      ...(policy.reason ? { reason: policy.reason } : {}),
    }))
    .sort((a, b) => a.appName.localeCompare(b.appName) || a.appKey.localeCompare(b.appKey))
}
