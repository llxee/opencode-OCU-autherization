import { Ipc } from "@opencode/plugin/gui"
import { Schema } from "effect"

/**
 * Desktop-only IPC bridge between the plugin window (settings page) and the Electron main process.
 * Management operations are intentionally not part of the HTTP RPC surface.
 * Inputs/outputs are JSON strings to keep the contract small and explicit.
 */
export const OcuAdminIpc = Ipc.define({
  id: "opencode-ocu-authorization.admin",
  methods: {
    readState: {
      output: Schema.String,
    },
    enablePin: {
      input: Schema.String,
      output: Schema.String,
    },
    changePin: {
      input: Schema.String,
      output: Schema.String,
    },
    disablePin: {
      input: Schema.String,
      output: Schema.String,
    },
    disablePinWithHello: {
      input: Schema.String,
      output: Schema.String,
    },
    revokePolicy: {
      input: Schema.String,
      output: Schema.String,
    },
  },
})
