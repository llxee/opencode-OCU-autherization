import { hashNewPin, validatePinFormat, verifyPinAgainstConfig } from "./pin"
import { FileStateStore, policyViews, type EnabledPinConfig, type PolicyView } from "./state-file"
import { verifyWindowsHello, type WindowsHelloResult } from "./windows-hello"

export type AdminResult = { ok: true } | { ok: false; error: string }

export type AdminState = {
  pinEnabled: boolean
  policies: PolicyView[]
}

export type AdminDependencies = {
  store?: FileStateStore
  verifyHello?: (reason: string) => Promise<WindowsHelloResult>
}

class AdminError extends Error {}

let defaultStore: FileStateStore | undefined

export function getDefaultStateStore(): FileStateStore {
  if (!defaultStore) defaultStore = new FileStateStore()
  return defaultStore
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function getAdminState(store: FileStateStore = getDefaultStateStore()): Promise<AdminState> {
  const state = await store.read()
  return {
    pinEnabled: state.pin.enabled,
    policies: policyViews(state),
  }
}

export async function enablePin(pin: unknown, store: FileStateStore = getDefaultStateStore()): Promise<AdminResult> {
  const validated = validatePinFormat(pin)
  if (!validated.ok) return { ok: false, error: validated.error }
  try {
    let nextConfig: EnabledPinConfig | undefined
    await store.update(async (state) => {
      if (state.pin.enabled) throw new AdminError("PIN 认证已启用")
      nextConfig = await hashNewPin(validated.pin)
      state.pin = nextConfig
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: errorText(error) }
  }
}

export async function changePin(
  currentPin: unknown,
  newPin: unknown,
  store: FileStateStore = getDefaultStateStore(),
): Promise<AdminResult> {
  const validated = validatePinFormat(newPin)
  if (!validated.ok) return { ok: false, error: validated.error }
  if (typeof currentPin !== "string" || currentPin.length === 0) {
    return { ok: false, error: "请输入当前 PIN" }
  }
  try {
    await store.update(async (state) => {
      if (!state.pin.enabled) throw new AdminError("PIN 认证未启用")
      const matches = await verifyPinAgainstConfig(currentPin, state.pin)
      if (!matches) throw new AdminError("当前 PIN 不正确")
      state.pin = await hashNewPin(validated.pin)
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: errorText(error) }
  }
}

export async function disablePin(
  currentPin: unknown,
  store: FileStateStore = getDefaultStateStore(),
): Promise<AdminResult> {
  if (typeof currentPin !== "string" || currentPin.length === 0) {
    return { ok: false, error: "请输入当前 PIN" }
  }
  try {
    await store.update(async (state) => {
      if (!state.pin.enabled) throw new AdminError("PIN 认证未启用")
      const matches = await verifyPinAgainstConfig(currentPin, state.pin)
      if (!matches) throw new AdminError("当前 PIN 不正确")
      state.pin = { enabled: false }
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: errorText(error) }
  }
}

/**
 * Closing PIN auth requires one of two verification paths: the current PIN (disablePin)
 * or an interactive Windows Security verification (Windows Hello / PIN / fingerprint).
 */
export async function disablePinWithHello(dependencies: AdminDependencies = {}): Promise<AdminResult> {
  const store = dependencies.store ?? getDefaultStateStore()
  const verifyHello = dependencies.verifyHello ?? verifyWindowsHello
  try {
    const state = await store.read()
    if (!state.pin.enabled) return { ok: false, error: "PIN 认证未启用" }
    const verification = await verifyHello("关闭 Open Computer Use 的 PIN 认证")
    if (!verification.ok) {
      return { ok: false, error: verification.error || "Windows 安全验证未通过" }
    }
    await store.update((draft) => {
      if (!draft.pin.enabled) throw new AdminError("PIN 认证未启用")
      draft.pin = { enabled: false }
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: errorText(error) }
  }
}

/** Revoking a global policy removes only a permission rule; it requires neither PIN nor Windows Security verification. */
export async function revokePolicyAsAdmin(
  appKey: string,
  dependencies: AdminDependencies = {},
): Promise<AdminResult> {
  const store = dependencies.store ?? getDefaultStateStore()
  if (!appKey || !appKey.trim()) return { ok: false, error: "缺少 appKey" }
  try {
    const state = await store.read()
    if (!state.policies[appKey]) return { ok: true }
    await store.update((draft) => {
      delete draft.policies[appKey]
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: errorText(error) }
  }
}
