import { randomBytes, scrypt, timingSafeEqual } from "node:crypto"
import { FileStateStore, type EnabledPinConfig } from "./state-file"

const SCRYPT_N = 16_384
const SCRYPT_R = 8
const SCRYPT_P = 1
const KEY_LENGTH = 64
const MIN_PIN_LENGTH = 4
const MAX_PIN_LENGTH = 64

export type PinCheckCode = "pin_required" | "pin_invalid"

export type PinVerification =
  | { enabled: false; ok: true }
  | { enabled: true; ok: true }
  | { enabled: true; ok: false; code: PinCheckCode; error: string }

function deriveKey(
  pin: string,
  salt: string,
  keylen: number,
  options: { N: number; r: number; p: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(pin, salt, keylen, options, (error, derivedKey) => {
      if (error) reject(error)
      else resolve(derivedKey as Buffer)
    })
  })
}

export function validatePinFormat(pin: unknown): { ok: true; pin: string } | { ok: false; error: string } {
  if (typeof pin !== "string") return { ok: false, error: "PIN 必须是字符串" }
  if (pin.length < MIN_PIN_LENGTH) return { ok: false, error: `PIN 至少需要 ${MIN_PIN_LENGTH} 个字符` }
  if (pin.length > MAX_PIN_LENGTH) return { ok: false, error: `PIN 不能超过 ${MAX_PIN_LENGTH} 个字符` }
  if (!pin.trim()) return { ok: false, error: "PIN 不能全部为空白字符" }
  return { ok: true, pin }
}

export async function hashNewPin(pin: string, now: () => number = Date.now): Promise<EnabledPinConfig> {
  const validated = validatePinFormat(pin)
  if (!validated.ok) throw new Error(validated.error)
  const salt = randomBytes(16).toString("base64")
  const derived = await deriveKey(validated.pin, salt, KEY_LENGTH, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
  return {
    enabled: true,
    salt,
    hash: derived.toString("base64"),
    keylen: KEY_LENGTH,
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    updatedAt: now(),
  }
}

export async function verifyPinAgainstConfig(pin: string, config: EnabledPinConfig): Promise<boolean> {
  try {
    const derived = await deriveKey(pin, config.salt, config.keylen, {
      N: config.N,
      r: config.r,
      p: config.p,
    })
    const stored = Buffer.from(config.hash, "base64")
    return derived.length === stored.length && timingSafeEqual(derived, stored)
  } catch {
    return false
  }
}

/**
 * Verifies the user's app-level PIN when PIN authentication is enabled.
 * PIN configuration is read from the shared state file on every check so other processes' changes apply immediately.
 */
export class PinService {
  constructor(private readonly store: FileStateStore) {}

  async isEnabled(): Promise<boolean> {
    return (await this.store.read()).pin.enabled
  }

  async verify(pin: unknown): Promise<PinVerification> {
    const state = await this.store.read()
    const config = state.pin
    if (!config.enabled) return { enabled: false, ok: true }
    if (typeof pin !== "string" || pin.length === 0) {
      return { enabled: true, ok: false, code: "pin_required", error: "已启用 PIN 认证，请输入 PIN" }
    }
    const ok = await verifyPinAgainstConfig(pin, config)
    if (ok) return { enabled: true, ok: true }
    return { enabled: true, ok: false, code: "pin_invalid", error: "PIN 不正确" }
  }
}
