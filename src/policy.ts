import { emptyState, policyViews, type AuthState, type PolicyEffect, type PolicyView } from "./state-file"

export type { PolicyEffect, PolicyView } from "./state-file"

export interface StateStoreLike {
  read(): Promise<AuthState>
  update(work: (draft: AuthState) => void | Promise<void>): Promise<AuthState>
}

export type AccessDecision =
  | { effect: "allow"; scope: "global" | "session" }
  | { effect: "deny"; reason?: string; scope: "global" }
  | { effect: "ask" }

/**
 * Global policies live in the shared plugin state file.
 * Every read-modify-write goes through the store's cross-process file lock.
 */
export class PolicyStore {
  constructor(
    private readonly store: StateStoreLike,
    private readonly now: () => number = Date.now,
  ) {}

  async evaluate(appKey: string): Promise<{ effect: PolicyEffect; reason?: string } | undefined> {
    const state = await this.store.read()
    const policy = state.policies[appKey]
    return policy ? { effect: policy.effect, reason: policy.reason } : undefined
  }

  async setEffect(appKey: string, appName: string, effect: PolicyEffect, reason?: string): Promise<void> {
    await this.store.update((state) => {
      const cleanReason = reason?.trim() || undefined
      state.policies[appKey] = {
        effect,
        appName,
        updatedAt: this.now(),
        ...(cleanReason ? { reason: cleanReason } : {}),
      }
    })
  }

  async revoke(appKey: string): Promise<boolean> {
    let removed = false
    await this.store.update((state) => {
      if (appKey in state.policies) {
        delete state.policies[appKey]
        removed = true
      }
    })
    return removed
  }

  async list(): Promise<PolicyView[]> {
    return policyViews(await this.store.read())
  }
}

/** Session-scoped allows are intentionally in memory only; a reload/restart clears them. */
export class SessionAllowStore {
  private allowed = new Map<string, Set<string>>()

  allow(rootSessionID: string, appKey: string): void {
    let apps = this.allowed.get(rootSessionID)
    if (!apps) {
      apps = new Set()
      this.allowed.set(rootSessionID, apps)
    }
    apps.add(appKey)
  }

  has(rootSessionID: string, appKey: string): boolean {
    return this.allowed.get(rootSessionID)?.has(appKey) ?? false
  }

  clear(): void {
    this.allowed.clear()
  }
}

export async function evaluateAccess(
  policies: PolicyStore,
  sessions: SessionAllowStore,
  rootSessionID: string,
  appKey: string,
): Promise<AccessDecision> {
  const global = await policies.evaluate(appKey)
  if (global?.effect === "deny") {
    return { effect: "deny", scope: "global", ...(global.reason ? { reason: global.reason } : {}) }
  }
  if (global?.effect === "allow") {
    return { effect: "allow", scope: "global" }
  }
  if (sessions.has(rootSessionID, appKey)) {
    return { effect: "allow", scope: "session" }
  }
  return { effect: "ask" }
}

export { emptyState }
