export type DecisionKind =
  | "allow_once"
  | "allow_session"
  | "allow_always"
  | "deny_once"
  | "deny_always"

export const DECISION_KINDS: readonly DecisionKind[] = [
  "allow_once",
  "allow_session",
  "allow_always",
  "deny_once",
  "deny_always",
]

export const DECISION_LABELS: Record<DecisionKind, string> = {
  allow_always: "完全允许",
  allow_session: "本session允许",
  allow_once: "本次允许",
  deny_once: "拒绝",
  deny_always: "以后都拒绝",
}

export const DECISION_DESCRIPTIONS: Record<DecisionKind, string> = {
  allow_always: "今后所有项目和 session 都允许 agent 使用此应用",
  allow_session: "当前 session（含子 session）内不再询问此应用",
  allow_once: "只允许这一次调用",
  deny_once: "只拒绝这一次调用，可填写理由",
  deny_always: "永久拒绝此应用，所有项目和 session 生效，可填写理由",
}

export function isDecisionKind(value: unknown): value is DecisionKind {
  return typeof value === "string" && (DECISION_KINDS as readonly string[]).includes(value)
}

export function isDenyDecision(decision: DecisionKind): boolean {
  return decision === "deny_once" || decision === "deny_always"
}
