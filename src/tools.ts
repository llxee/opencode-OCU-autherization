export const OCU_MCP_SERVER = "open-computer-use"

/** Tools that only discover apps/windows and never inspect or act on app content. */
export const EXEMPT_OCU_TOOLS = new Set(["list_apps", "list_windows"])

const OCU_TOOL_PATTERN = /^(?:open[-_]computer[-_]use)[._-]([a-z0-9_]+)$/i

/** Returns the short OCU tool name (e.g. "get_app_state") or undefined for unrelated tools. */
export function getOcuToolName(tool: string): string | undefined {
  const match = OCU_TOOL_PATTERN.exec(tool.trim())
  return match?.[1]?.toLowerCase()
}

export function isExemptOcuTool(shortName: string): boolean {
  return EXEMPT_OCU_TOOLS.has(shortName)
}

/** Reads the required target app from tool input. Missing/non-string/blank values fail closed. */
export function readTargetApp(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined
  const app = (input as { app?: unknown }).app
  if (typeof app !== "string") return undefined
  const trimmed = app.trim()
  return trimmed ? trimmed : undefined
}

export type SessionLike = {
  id: string
  parentID?: string
  title?: string
}

/** Walks parentID up to the root session with a cycle guard; falls back to sessionID on errors. */
export async function resolveRootSession(
  sessionID: string,
  getSession: (sessionID: string) => Promise<SessionLike>,
): Promise<{ rootSessionID: string; sessionTitle?: string }> {
  let currentID = sessionID
  let first: SessionLike | undefined
  const visited = new Set<string>()

  try {
    for (let depth = 0; depth < 32; depth++) {
      if (visited.has(currentID)) break
      visited.add(currentID)
      const session = await getSession(currentID)
      if (!session) break
      if (!first) first = session
      if (!session.parentID) {
        const title = session.title || first.title
        return { rootSessionID: session.id || currentID, ...(title ? { sessionTitle: title } : {}) }
      }
      currentID = session.parentID
    }
  } catch {
    // Fall through to sessionID so a transient lookup failure cannot widen scope silently.
  }

  return { rootSessionID: sessionID, ...(first?.title ? { sessionTitle: first.title } : {}) }
}

export function normalizeReason(reason: unknown): string | undefined {
  if (typeof reason !== "string") return undefined
  const trimmed = reason.trim()
  if (!trimmed) return undefined
  return trimmed.slice(0, 500)
}

export function denyMessage(appName: string, scope: "global" | "once", reason?: string): string {
  const suffix = reason ? `。理由：${reason}` : ""
  if (scope === "global") {
    return `Open Computer Use 已拒绝访问应用「${appName}」：该应用已被全局永久拒绝${suffix}`
  }
  return `Open Computer Use 已拒绝本次访问应用「${appName}」${suffix}`
}
