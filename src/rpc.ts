import { Rpc } from "@opencode/plugin/rpc"

const decisionSchema = {
  type: "string",
  enum: ["allow_once", "allow_session", "allow_always", "deny_once", "deny_always"],
} as const

const pendingRequestSchema = {
  type: "object",
  properties: {
    requestID: { type: "string" },
    appKey: { type: "string" },
    appName: { type: "string" },
    appRaw: { type: "string" },
    tool: { type: "string" },
    sessionID: { type: "string" },
    rootSessionID: { type: "string" },
    sessionTitle: { type: "string" },
    agent: { type: "string" },
    createdAt: { type: "number" },
    status: { type: "string", enum: ["offered", "claimed"] },
    claimedBy: { type: "string" },
    pinEnabled: { type: "boolean" },
  },
  required: [
    "requestID",
    "appKey",
    "appName",
    "appRaw",
    "tool",
    "sessionID",
    "rootSessionID",
    "agent",
    "createdAt",
    "status",
    "pinEnabled",
  ],
  additionalProperties: false,
} as const

const emptyInput = { type: "object", additionalProperties: false } as const

export const OcuAuthRpc = Rpc.define({
  id: "ocu-auth",
  methods: {
    listPending: {
      input: emptyInput,
      output: {
        type: "object",
        properties: {
          requests: {
            type: "array",
            items: pendingRequestSchema,
          },
        },
        required: ["requests"],
        additionalProperties: false,
      },
    },
    claim: {
      input: {
        type: "object",
        properties: {
          requestID: { type: "string" },
          clientID: { type: "string" },
          kind: { type: "string", enum: ["gui", "tui"] },
        },
        required: ["requestID", "clientID", "kind"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          request: pendingRequestSchema,
          error: { type: "string" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    heartbeat: {
      input: {
        type: "object",
        properties: {
          requestID: { type: "string" },
          clientID: { type: "string" },
        },
        required: ["requestID", "clientID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          error: { type: "string" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    respond: {
      input: {
        type: "object",
        properties: {
          requestID: { type: "string" },
          clientID: { type: "string" },
          decision: decisionSchema,
          reason: { type: "string" },
          pin: { type: "string" },
        },
        required: ["requestID", "clientID", "decision"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          error: { type: "string" },
          code: { type: "string" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    cancel: {
      input: {
        type: "object",
        properties: {
          requestID: { type: "string" },
          clientID: { type: "string" },
          reason: { type: "string" },
        },
        required: ["requestID", "clientID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          error: { type: "string" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    release: {
      input: {
        type: "object",
        properties: {
          clientID: { type: "string" },
        },
        required: ["clientID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
  },
  events: {
    requested: {
      schema: pendingRequestSchema,
    },
    settled: {
      schema: {
        type: "object",
        properties: {
          requestID: { type: "string" },
          outcome: {
            type: "string",
            enum: ["responded", "unavailable", "timeout", "cancelled", "claim_expired", "released"],
          },
          decision: decisionSchema,
          reason: { type: "string" },
        },
        required: ["requestID", "outcome"],
        additionalProperties: false,
      },
    },
  },
})

export type PendingRequestInfo = {
  requestID: string
  appKey: string
  appName: string
  appRaw: string
  tool: string
  sessionID: string
  rootSessionID: string
  sessionTitle?: string
  agent: string
  createdAt: number
  status: "offered" | "claimed"
  claimedBy?: string
  pinEnabled: boolean
}

export type SettledOutcome =
  | "responded"
  | "unavailable"
  | "timeout"
  | "cancelled"
  | "claim_expired"
  | "released"
