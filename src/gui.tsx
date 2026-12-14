import { For, Show, createSignal, onCleanup, onMount } from "solid-js"
import { Command, Plugin, SettingsPage } from "@opencode/plugin/gui"
import { OcuAdminIpc } from "./admin-ipc"
import {
  changePin,
  disablePin,
  disablePinWithHello,
  enablePin,
  getAdminState,
  revokePolicyAsAdmin,
  type AdminState,
} from "./admin"
import { AuthAgent, type AgentSettledInfo, type RpcCapableClient } from "./agent"
import { DECISION_DESCRIPTIONS, DECISION_LABELS, type DecisionKind } from "./decisions"
import type { PendingRequestInfo } from "./rpc"
import type { PolicyView } from "./state-file"

type DialogHandle = { close(): void }

type PinMode = "enable" | "change" | "disable"

type AdminClient = {
  readState(): Promise<string>
  enablePin(input: string): Promise<string>
  changePin(input: string): Promise<string>
  disablePin(input: string): Promise<string>
  disablePinWithHello(input: string): Promise<string>
  revokePolicy(input: string): Promise<string>
}

type MutationResult = { ok: boolean; error?: string }

function adminErrorText(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : error && typeof error === "object" && "message" in error && typeof error.message === "string"
          ? error.message
          : String(error)
  if (/no method\s+"?disablePinWithHello"?/i.test(raw) || /opencode-ocu-authorization\.admin.*unavailable/i.test(raw)) {
    return "OpenCode Desktop 主进程仍在运行旧版插件，尚未加载“使用 Windows Hello 验证关闭”。请完全退出并重新打开 OpenCode Desktop（或在设置中关闭再启用本插件）后重试；当前仍可使用当前 PIN 关闭 PIN 认证。"
  }
  return raw
}

function optionNumber(options: Readonly<Record<string, unknown>>, key: string, fallback: number): number {
  const value = options[key]
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback
}

function parseJsonObject(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text)
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function DialogLifecycle(props: { onDispose: () => void }) {
  onCleanup(() => props.onDispose())
  return null
}

function AuthDialogView(props: {
  request: PendingRequestInfo
  ui: any
  reason: () => string
  setReason: (value: string) => void
  pin: () => string
  setPin: (value: string) => void
  busy: () => DecisionKind | null
  error: () => string
  onChoose: (decision: DecisionKind) => void
}) {
  const ui = props.ui
  const isBusy = () => props.busy() !== null
  const rawNote = () =>
    props.request.appRaw.toLowerCase() === props.request.appName.toLowerCase()
      ? ""
      : `（原始输入：${props.request.appRaw}）`

  return (
    <ui.Dialog
      title={`Open Computer Use 授权请求：${props.request.appName}`}
      description={`Agent 请求使用应用「${props.request.appName}」，请确认应用名称后再选择。`}
      size="fit"
      closable={false}
      footer={
        <div style={{ display: "flex", gap: "8px", "flex-wrap": "wrap", "justify-content": "flex-end" }}>
          <ui.Button
            variant="neutral"
            disabled={isBusy()}
            busy={props.busy() === "allow_always"}
            onClick={() => props.onChoose("allow_always")}
          >
            {DECISION_LABELS.allow_always}
          </ui.Button>
          <ui.Button
            variant="neutral"
            disabled={isBusy()}
            busy={props.busy() === "allow_session"}
            onClick={() => props.onChoose("allow_session")}
          >
            {DECISION_LABELS.allow_session}
          </ui.Button>
          <ui.Button
            variant="contrast"
            disabled={isBusy()}
            busy={props.busy() === "allow_once"}
            autofocus={!props.request.pinEnabled}
            onClick={() => props.onChoose("allow_once")}
          >
            {DECISION_LABELS.allow_once}
          </ui.Button>
          <ui.Button
            variant="danger"
            disabled={isBusy()}
            busy={props.busy() === "deny_once"}
            onClick={() => props.onChoose("deny_once")}
          >
            {DECISION_LABELS.deny_once}
          </ui.Button>
          <ui.Button
            variant="danger"
            disabled={isBusy()}
            busy={props.busy() === "deny_always"}
            onClick={() => props.onChoose("deny_always")}
          >
            {DECISION_LABELS.deny_always}
          </ui.Button>
        </div>
      }
    >
      <div style={{ display: "flex", "flex-direction": "column", gap: "10px" }}>
        <div
          style={{
            display: "flex",
            "align-items": "baseline",
            gap: "8px",
            padding: "8px 10px",
            "border-radius": "6px",
            background: "var(--color-background-secondary, rgba(127, 127, 127, 0.14))",
            border: "1px solid var(--color-border, rgba(127, 127, 127, 0.28))",
          }}
        >
          <span style={{ "font-size": "12px", opacity: 0.75 }}>请求应用</span>
          <strong style={{ "font-size": "15px" }}>{props.request.appName}</strong>
        </div>
        <div style={{ display: "grid", "grid-template-columns": "auto 1fr", gap: "4px 12px", "font-size": "13px" }}>
          <span>应用</span>
          <span>
            {props.request.appName}
            {rawNote()}
          </span>
          <span>工具</span>
          <span>{props.request.tool}</span>
          <span>Agent</span>
          <span>{props.request.agent}</span>
          <Show when={props.request.sessionTitle}>
            <span>Session</span>
            <span>{props.request.sessionTitle}</span>
          </Show>
        </div>

        <div style={{ "font-size": "12px", opacity: 0.82, display: "flex", "flex-direction": "column", gap: "3px" }}>
          <div>
            <strong>{DECISION_LABELS.allow_always}</strong>：{DECISION_DESCRIPTIONS.allow_always}
          </div>
          <div>
            <strong>{DECISION_LABELS.allow_session}</strong>：{DECISION_DESCRIPTIONS.allow_session}
          </div>
          <div>
            <strong>{DECISION_LABELS.allow_once}</strong>：{DECISION_DESCRIPTIONS.allow_once}
          </div>
          <div>
            <strong>{DECISION_LABELS.deny_once}</strong>：{DECISION_DESCRIPTIONS.deny_once}
          </div>
          <div>
            <strong>{DECISION_LABELS.deny_always}</strong>：{DECISION_DESCRIPTIONS.deny_always}
          </div>
        </div>

        <Show when={props.request.pinEnabled}>
          <ui.TextInput
            type="password"
            label="PIN（允许操作必填，拒绝无需填写）"
            placeholder="选择允许类选项时请输入 PIN；拒绝时留空即可"
            value={props.pin()}
            onInput={props.setPin}
            autofocus
          />
        </Show>

        <ui.TextInput
          label="拒绝理由（可选）"
          placeholder="仅在选择拒绝类按钮时使用"
          value={props.reason()}
          onInput={props.setReason}
        />

        <Show when={props.error()}>
          <div style={{ color: "var(--color-danger, #d33)", "font-size": "12px" }}>{props.error()}</div>
        </Show>
      </div>
    </ui.Dialog>
  )
}

function PinEditorDialog(props: {
  ui: any
  mode: PinMode
  onCancel: () => void
  onSuccess: () => void
  submit: (values: { currentPin?: string; newPin?: string }) => Promise<MutationResult>
  submitHello?: () => Promise<MutationResult>
}) {
  const ui = props.ui
  const [currentPin, setCurrentPin] = createSignal("")
  const [newPin, setNewPin] = createSignal("")
  const [confirmPin, setConfirmPin] = createSignal("")
  const [busyKind, setBusyKind] = createSignal<"pin" | "hello" | null>(null)
  const [error, setError] = createSignal("")
  const busy = () => busyKind() !== null

  const title =
    props.mode === "enable" ? "启用 PIN 认证" : props.mode === "change" ? "修改 PIN" : "关闭 PIN 认证"
  const description =
    props.mode === "enable"
      ? "启用后，每次允许操作都需要输入一次 PIN，拒绝操作无需 PIN。关闭 PIN 认证时需输入当前 PIN 或通过 Windows 安全验证（Windows Hello / PIN / 指纹）。"
      : props.mode === "change"
        ? "请输入当前 PIN 和新 PIN。"
        : "关闭 PIN 认证需要完成一次身份验证，以下两种方式任选其一：输入当前 PIN，或通过 Windows 安全验证（Windows Hello / PIN / 指纹）。"
  const confirmLabel = props.mode === "enable" ? "启用 PIN" : props.mode === "change" ? "保存新 PIN" : "使用当前 PIN 关闭"

  const handleHello = async () => {
    if (busy() || !props.submitHello) return
    setError("")
    setBusyKind("hello")
    try {
      const result = await props.submitHello()
      if (!result.ok) {
        setError(result.error || "Windows 安全验证未通过")
        return
      }
      props.onSuccess()
    } catch (err) {
      setError(adminErrorText(err))
    } finally {
      setBusyKind(null)
    }
  }

  const handleSubmit = async () => {
    if (busy()) return
    setError("")
    if (props.mode !== "disable") {
      if (!newPin()) {
        setError("请输入新 PIN")
        return
      }
      if (newPin().length < 4) {
        setError("PIN 至少需要 4 个字符")
        return
      }
      if (newPin() !== confirmPin()) {
        setError("两次输入的新 PIN 不一致")
        return
      }
    }
    if (props.mode !== "enable" && !currentPin()) {
      setError("请输入当前 PIN")
      return
    }

    setBusyKind("pin")
    try {
      const result = await props.submit({
        ...(props.mode !== "enable" ? { currentPin: currentPin() } : {}),
        ...(props.mode !== "disable" ? { newPin: newPin() } : {}),
      })
      if (!result.ok) {
        setError(result.error || "操作失败")
        return
      }
      props.onSuccess()
    } catch (err) {
      setError(adminErrorText(err))
    } finally {
      setBusyKind(null)
    }
  }

  return (
    <ui.Dialog
      title={title}
      description={description}
      size="fit"
      closable={false}
      footer={
        <div style={{ display: "flex", gap: "8px", "flex-wrap": "wrap", "justify-content": "flex-end" }}>
          <ui.Button variant="neutral" disabled={busy()} onClick={props.onCancel}>
            取消
          </ui.Button>
          <Show when={props.mode === "disable" && props.submitHello}>
            <ui.Button
              variant="neutral"
              disabled={busy()}
              busy={busyKind() === "hello"}
              onClick={() => void handleHello()}
            >
              使用 Windows Hello 验证关闭
            </ui.Button>
          </Show>
          <ui.Button
            variant={props.mode === "disable" ? "danger" : "contrast"}
            disabled={busy()}
            busy={busyKind() === "pin"}
            onClick={() => void handleSubmit()}
          >
            {confirmLabel}
          </ui.Button>
        </div>
      }
    >
      <div style={{ display: "flex", "flex-direction": "column", gap: "10px" }}>
        <Show when={props.mode === "disable"}>
          <div
            style={{
              padding: "8px 10px",
              "border-radius": "6px",
              background: "var(--color-background-secondary, rgba(127, 127, 127, 0.14))",
              "font-size": "12px",
              opacity: 0.9,
            }}
          >
            任选其一：在下方输入当前 PIN 后点击“使用当前 PIN 关闭”；或点击“使用 Windows Hello 验证关闭”完成系统验证。
          </div>
        </Show>
        <Show when={props.mode !== "enable"}>
          <ui.TextInput
            type="password"
            label="当前 PIN"
            placeholder="请输入当前 PIN"
            value={currentPin()}
            onInput={setCurrentPin}
            autofocus
          />
        </Show>
        <Show when={props.mode !== "disable"}>
          <ui.TextInput
            type="password"
            label={props.mode === "enable" ? "PIN" : "新 PIN"}
            placeholder="至少 4 个字符"
            value={newPin()}
            onInput={setNewPin}
            autofocus={props.mode === "enable"}
          />
          <ui.TextInput
            type="password"
            label="确认 PIN"
            placeholder="再次输入 PIN"
            value={confirmPin()}
            onInput={setConfirmPin}
          />
        </Show>
        <Show when={error()}>
          <div style={{ color: "var(--color-danger, #d33)", "font-size": "12px" }}>{error()}</div>
        </Show>
      </div>
    </ui.Dialog>
  )
}

function PolicySettings(props: { ctx: any; ui: any; admin: AdminClient }) {
  const ctx = props.ctx
  const ui = props.ui
  const admin = props.admin
  const [policies, setPolicies] = createSignal<PolicyView[]>([])
  const [pinEnabled, setPinEnabled] = createSignal(false)
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal("")
  const [busyKey, setBusyKey] = createSignal<string | null>(null)

  const load = async () => {
    setLoading(true)
    setError("")
    try {
      const state = JSON.parse(await admin.readState()) as AdminState
      setPolicies(Array.isArray(state.policies) ? state.policies : [])
      setPinEnabled(state.pinEnabled === true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  const openPinDialog = (mode: PinMode) => {
    ctx.dialogs.open((dialog: DialogHandle) => (
      <PinEditorDialog
        ui={ui}
        mode={mode}
        onCancel={() => dialog.close()}
        onSuccess={() => {
          dialog.close()
          const title =
            mode === "enable" ? "PIN 认证已启用" : mode === "change" ? "PIN 已修改" : "PIN 认证已关闭"
          ctx.toast.show({ variant: "success", title })
          void load()
        }}
        submit={async (values) => {
          if (mode === "enable") {
            return JSON.parse(await admin.enablePin(JSON.stringify({ pin: values.newPin }))) as MutationResult
          }
          if (mode === "change") {
            return JSON.parse(
              await admin.changePin(JSON.stringify({ currentPin: values.currentPin, newPin: values.newPin })),
            ) as MutationResult
          }
          return JSON.parse(await admin.disablePin(JSON.stringify({ currentPin: values.currentPin }))) as MutationResult
        }}
        submitHello={
          mode === "disable"
            ? async () => JSON.parse(await admin.disablePinWithHello("{}")) as MutationResult
            : undefined
        }
      />
    ))
  }

  const revoke = async (policy: PolicyView) => {
    if (busyKey()) return
    setBusyKey(policy.appKey)
    setError("")
    try {
      const result = JSON.parse(await admin.revokePolicy(JSON.stringify({ appKey: policy.appKey }))) as MutationResult
      if (!result.ok) {
        const message = result.error || "撤销失败"
        setError(message)
        ctx.toast.show({ variant: "error", title: "撤销策略失败", description: message })
      } else {
        ctx.toast.show({ variant: "success", title: "策略已撤销", description: `已撤销应用「${policy.appName}」的全局策略` })
        await load()
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
      ctx.toast.show({ variant: "error", title: "撤销策略失败", description: message })
    } finally {
      setBusyKey(null)
    }
  }

  onMount(() => {
    void load()
  })

  return (
    <ui.SettingsLayout
      title="Open Computer Use 授权"
      description="管理 PIN 认证与全局永久策略。“本session允许”只保存在当前 OpenCode 服务进程中，重启后自动清空。"
      actions={
        <ui.Button variant="neutral" size="small" disabled={loading()} onClick={() => void load()}>
          刷新
        </ui.Button>
      }
    >
      <ui.SettingsSection title="PIN 认证">
        <Show
          when={!loading()}
          fallback={
            <ui.SettingsRow title="正在读取 PIN 配置…">
              <ui.Loader />
            </ui.SettingsRow>
          }
        >
          <Show
            when={pinEnabled()}
            fallback={
              <ui.SettingsRow
                title="启用 PIN 认证"
                description="启用后，每次允许操作都需要输入 PIN，拒绝操作无需 PIN；未启用时无需输入。"
              >
                <ui.Button variant="contrast" size="small" onClick={() => openPinDialog("enable")}>
                  启用 PIN
                </ui.Button>
              </ui.SettingsRow>
            }
          >
            <ui.SettingsRow
              title="PIN 认证已启用"
              description="允许操作需要输入 PIN，拒绝操作无需 PIN。关闭 PIN 认证时需二选一验证身份：输入当前 PIN，或通过 Windows 安全验证（Windows Hello / PIN / 指纹）。"
            >
              <div style={{ display: "flex", gap: "8px", "flex-wrap": "wrap", "justify-content": "flex-end" }}>
                <ui.Button variant="neutral" size="small" onClick={() => openPinDialog("change")}>
                  修改 PIN
                </ui.Button>
                <ui.Button variant="danger" size="small" onClick={() => openPinDialog("disable")}>
                  关闭 PIN 认证
                </ui.Button>
              </div>
            </ui.SettingsRow>
          </Show>
        </Show>
      </ui.SettingsSection>

      <ui.SettingsSection
        title="全局应用策略"
        footer={
          <Show when={error()}>
            <div style={{ color: "var(--color-danger, #d33)", "font-size": "12px" }}>{error()}</div>
          </Show>
        }
      >
        <Show
          when={!loading()}
          fallback={
            <ui.SettingsRow title="正在加载授权策略…">
              <ui.Loader />
            </ui.SettingsRow>
          }
        >
          <Show
            when={policies().length > 0}
            fallback={
              <ui.SettingsRow
                title="暂无全局策略"
                description="在授权弹窗中选择“完全允许”或“以后都拒绝”后，策略会出现在这里。"
              />
            }
          >
            <For each={policies()}>
              {(policy) => (
                <ui.SettingsRow
                  title={`${policy.appName} · ${policy.effect === "allow" ? "完全允许" : "以后都拒绝"}`}
                  description={
                    `${policy.effect === "allow" ? "所有项目与 session 都允许使用此应用。" : "所有项目与 session 都拒绝此应用。"}` +
                    (policy.reason ? ` 理由：${policy.reason}` : "") +
                    ` 更新于 ${new Date(policy.updatedAt).toLocaleString()}`
                  }
                >
                  <ui.Button
                    variant="danger"
                    size="small"
                    busy={busyKey() === policy.appKey}
                    disabled={busyKey() !== null}
                    onClick={() => void revoke(policy)}
                  >
                    撤销
                  </ui.Button>
                </ui.SettingsRow>
              )}
            </For>
          </Show>
        </Show>
      </ui.SettingsSection>
    </ui.SettingsLayout>
  )
}

export default Plugin.define({
  setup(ctx) {
    const ui = ctx.ui
    const dialogs = new Map<string, { close(): void; markServerSettled(): void }>()

    const openAuthDialog = (request: PendingRequestInfo) => {
      if (dialogs.has(request.requestID)) return

      let dialogHandle: DialogHandle | undefined
      let outcomeSent = false
      let serverSettled = false
      let closed = false
      let inFlight = false

      const [reason, setReason] = createSignal("")
      const [pin, setPin] = createSignal("")
      const [busy, setBusy] = createSignal<DecisionKind | null>(null)
      const [error, setError] = createSignal("")

      const finishLocal = () => {
        dialogs.delete(request.requestID)
        dialogHandle?.close()
      }

      const submit = async (decision: DecisionKind): Promise<void> => {
        if (outcomeSent || inFlight) return
        inFlight = true
        setBusy(decision)
        setError("")

        const reasonText =
          decision === "deny_always" || decision === "deny_once" ? reason().trim() || undefined : undefined
        const result = await agent.respond(request.requestID, decision, reasonText, pin())
        inFlight = false

        if (result.ok) {
          outcomeSent = true
          setBusy(null)
          finishLocal()
          return
        }

        if (closed) {
          outcomeSent = true
          setBusy(null)
          await agent.cancel(request.requestID, "授权弹窗已关闭且提交失败").catch(() => undefined)
          finishLocal()
          return
        }

        setBusy(null)
        const message = result.error || "授权提交失败"
        setError(message)
        ctx.toast.show({ variant: "error", title: "授权提交失败", description: message })
      }

      const handleDispose = () => {
        closed = true
        if (serverSettled || outcomeSent) {
          dialogs.delete(request.requestID)
          return
        }
        if (!inFlight) {
          outcomeSent = true
          dialogs.delete(request.requestID)
          void agent.cancel(request.requestID, "用户关闭了授权弹窗").catch(() => undefined)
        }
      }

      dialogHandle = ctx.dialogs.open((dialog) => {
        dialogHandle = dialog
        return (
          <>
            <DialogLifecycle onDispose={handleDispose} />
            <AuthDialogView
              request={request}
              ui={ui}
              reason={reason}
              setReason={setReason}
              pin={pin}
              setPin={setPin}
              busy={busy}
              error={error}
              onChoose={(decision) => void submit(decision)}
            />
          </>
        )
      })

      dialogs.set(request.requestID, {
        close: () => dialogHandle?.close(),
        markServerSettled: () => {
          serverSettled = true
        },
      })
    }

    const handleSettled = (requestID: string, info: AgentSettledInfo) => {
      const entry = dialogs.get(requestID)
      if (entry) {
        entry.markServerSettled()
        entry.close()
        dialogs.delete(requestID)
      }
      if (info.outcome === "timeout" || info.outcome === "unavailable") {
        ctx.toast.show({ variant: "error", title: "Open Computer Use 授权请求已失效" })
      } else if (info.outcome === "responded" && entry) {
        ctx.toast.show({ variant: "default", title: "授权请求已由其他窗口处理" })
      }
    }

    const agent = new AuthAgent({
      kind: "gui",
      getClient: () => ctx.client as unknown as RpcCapableClient,
      getLocations: () => {
        const directories = new Set<string>()
        try {
          const current = ctx.sessions.current()
          if (current?.directory) directories.add(current.directory)
          for (const session of ctx.sessions.list()) {
            const directory = session.location?.directory
            if (directory) directories.add(directory)
          }
        } catch {
          // ignore session data not ready yet
        }
        return Array.from(directories)
      },
      handlers: {
        isRelevant: (request) => {
          const current = ctx.sessions.current()
          if (!current) return false
          return current.id === request.sessionID || current.id === request.rootSessionID
        },
        onRequest: (request) => openAuthDialog(request),
        onSettled: handleSettled,
      },
      claimGraceMs: optionNumber(ctx.options, "claimGraceMs", 800),
      pollIntervalMs: optionNumber(ctx.options, "pollIntervalMs", 2_000),
      heartbeatIntervalMs: optionNumber(ctx.options, "heartbeatIntervalMs", 8_000),
      onError: (message, error) => console.error(`[ocu-auth:gui] ${message}`, error),
    })

    const admin = ctx.main(OcuAdminIpc) as unknown as AdminClient

    ctx.add(Command, {
      id: "policies",
      title: "Open Computer Use 授权策略",
      group: "Open Computer Use",
      run: () => ctx.layout.settings("ocu-auth"),
    })

    ctx.add(SettingsPage, {
      id: "ocu-auth",
      title: "Open Computer Use 授权",
      entries: [
        {
          id: "ocu-auth",
          title: "Open Computer Use 授权",
          description: "管理 PIN 认证、查看和撤销应用的全局允许/拒绝策略",
        },
      ],
      render: () => <PolicySettings ctx={ctx} ui={ui} admin={admin} />,
    })

    agent.start()

    return () => {
      for (const entry of dialogs.values()) {
        entry.markServerSettled()
        entry.close()
      }
      dialogs.clear()
      agent.dispose()
    }
  },

  main(ctx) {
    ctx.provide(OcuAdminIpc, {
      readState: async () => JSON.stringify(await getAdminState()),
      enablePin: async (raw) => {
        const input = parseJsonObject(raw)
        return JSON.stringify(await enablePin(input.pin))
      },
      changePin: async (raw) => {
        const input = parseJsonObject(raw)
        return JSON.stringify(await changePin(input.currentPin, input.newPin))
      },
      disablePin: async (raw) => {
        const input = parseJsonObject(raw)
        return JSON.stringify(await disablePin(input.currentPin))
      },
      disablePinWithHello: async () => JSON.stringify(await disablePinWithHello()),
      revokePolicy: async (raw) => {
        const input = parseJsonObject(raw)
        return JSON.stringify(await revokePolicyAsAdmin(typeof input.appKey === "string" ? input.appKey : ""))
      },
    })
  },
})
