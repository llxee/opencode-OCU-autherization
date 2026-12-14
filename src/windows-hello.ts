import { spawn } from "node:child_process"
import path from "node:path"

export type WindowsHelloResult = {
  ok: boolean
  error?: string
  /** Raw UserConsentVerifierAvailability / UserConsentVerificationResult value for diagnostics. */
  status?: string
}

const HELLO_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Security.Credentials.UI.UserConsentVerifier, Windows.Security.Credentials.UI, ContentType=WindowsRuntime]
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await-WinRt($op, $type) {
  $asTask = $asTaskGeneric.MakeGenericMethod($type)
  $task = $asTask.Invoke($null, @($op))
  $task.Wait(-1) | Out-Null
  $task.Result
}
$avail = Await-WinRt ([Windows.Security.Credentials.UI.UserConsentVerifier]::CheckAvailabilityAsync()) ([Windows.Security.Credentials.UI.UserConsentVerifierAvailability])
$availText = $avail.ToString()
Write-Output ("AVAILABILITY:" + $availText)
if ($availText -ne 'Available') { exit 2 }
$reason = [Environment]::GetEnvironmentVariable('OCU_AUTH_HELLO_REASON')
if ([string]::IsNullOrWhiteSpace($reason)) { $reason = 'Open Computer Use 授权验证' }
$result = Await-WinRt ([Windows.Security.Credentials.UI.UserConsentVerifier]::RequestVerificationAsync($reason)) ([Windows.Security.Credentials.UI.UserConsentVerificationResult])
$resultText = $result.ToString()
Write-Output ("RESULT:" + $resultText)
if ($resultText -eq 'Verified') { exit 0 }
exit 3
`

const AVAILABILITY_MESSAGES: Record<string, string> = {
  DeviceNotPresent: "此设备没有可用的 Windows 安全验证方式",
  NotConfiguredForUser: "当前 Windows 用户尚未配置 Windows Hello / PIN",
  DisabledByPolicy: "Windows 安全验证已被系统策略禁用",
  DeviceBusy: "Windows 安全验证设备正忙，请稍后重试",
}

const RESULT_MESSAGES: Record<string, string> = {
  Canceled: "已取消 Windows 安全验证",
  DeviceNotPresent: "此设备没有可用的 Windows 安全验证方式",
  NotConfiguredForUser: "当前 Windows 用户尚未配置 Windows Hello / PIN",
  DisabledByPolicy: "Windows 安全验证已被系统策略禁用",
  DeviceBusy: "Windows 安全验证设备正忙，请稍后重试",
  RetriesExhausted: "Windows 安全验证重试次数过多，已失败",
  Verified: "Windows 安全验证通过",
}

function parseTaggedOutput(output: string, tag: string): string | undefined {
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.startsWith(`${tag}:`)) return trimmed.slice(tag.length + 1).trim()
  }
  return undefined
}

/**
 * Invokes Windows Security Credential UI (Windows Hello / Windows PIN / fingerprint)
 * through Windows PowerShell 5.1's WinRT projection. The user must complete the OS prompt.
 */
export function verifyWindowsHello(reason: string, timeoutMs = 120_000): Promise<WindowsHelloResult> {
  if (process.platform !== "win32") {
    return Promise.resolve({ ok: false, error: "Windows 安全验证仅支持 Windows" })
  }

  const systemRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows"
  const powershell = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  const encoded = Buffer.from(HELLO_SCRIPT, "utf16le").toString("base64")

  return new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    let settled = false
    const child = spawn(
      powershell,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      {
        windowsHide: true,
        env: { ...process.env, OCU_AUTH_HELLO_REASON: reason },
        stdio: ["ignore", "pipe", "pipe"],
      },
    )

    const finish = (result: WindowsHelloResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // ignore
      }
      finish({ ok: false, error: "等待 Windows 安全验证超时" })
    }, timeoutMs)

    child.stdout?.setEncoding("utf8")
    child.stderr?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk
    })
    child.on("error", (error) => {
      finish({ ok: false, error: `无法启动 Windows 安全验证：${error.message}` })
    })
    child.on("close", (code) => {
      const availability = parseTaggedOutput(stdout, "AVAILABILITY")
      const result = parseTaggedOutput(stdout, "RESULT")
      if (code === 0 && result === "Verified") {
        finish({ ok: true, status: result })
        return
      }
      if (availability && availability !== "Available") {
        finish({
          ok: false,
          status: availability,
          error: AVAILABILITY_MESSAGES[availability] || `Windows 安全验证不可用（${availability}）`,
        })
        return
      }
      if (result) {
        finish({
          ok: false,
          status: result,
          error: RESULT_MESSAGES[result] || `Windows 安全验证未通过（${result}）`,
        })
        return
      }
      const detail = (stderr || stdout || `exit code ${code ?? "unknown"}`).trim().slice(0, 300)
      finish({ ok: false, error: `Windows 安全验证失败：${detail}` })
    })
  })
}
