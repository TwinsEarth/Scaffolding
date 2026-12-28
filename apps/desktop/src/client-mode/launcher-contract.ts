/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unnecessary-type-conversion, typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.6.5 launcher contract: one mode entry for both platforms. CLI wins over
// the environment, the legacy HTTP endpoint is rejected, and unknown values
// fail closed instead of guessing a mode.

export const LAUNCHER_MODES = ['standard', 'performance', 'hibernate']
export const LEGACY_MODE_ENDPOINT = '/fang/api/dsh-mode'

export function parseLauncherInvocation(argv: string[] = [], env: Record<string, string | undefined> = {}) {
  const args = Array.isArray(argv) ? argv : []
  const legacy = args.find(arg => String(arg).includes(LEGACY_MODE_ENDPOINT))
  if (legacy) return { ok: false, code: 'legacy-endpoint-removed', arg: legacy }

  const fromCli = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index] ?? '')
    const inline = /^--mode=(.+)$/.exec(arg)
    if (inline) { fromCli.push(inline[1]); continue }
    if (arg === '--mode' && index + 1 < args.length) {
      fromCli.push(String(args[index + 1] ?? ''))
      index += 1
    }
  }
  if (fromCli.length > 1) return { ok: false, code: 'conflicting-mode-arguments' }
  const cliMode = fromCli[0] ?? null
  const envMode = env.JIAOSHOUJIA_MODE === undefined ? null : String(env.JIAOSHOUJIA_MODE)
  let source = 'default'
  if (cliMode !== null) source = 'cli'
  else if (envMode !== null) source = 'env'
  const raw = cliMode ?? envMode ?? 'standard'
  const mode = raw.trim().toLowerCase()
  if (!LAUNCHER_MODES.includes(mode)) return { ok: false, code: 'unknown-mode', raw }
  return { ok: true, mode, source, platformAgnostic: true }
}

export function describeLauncherInvocation(result) {
  if (!result.ok) return `启动参数无效：${result.code}`
  return `模式 ${result.mode}（来源 ${result.source}），Windows 与 macOS 使用同一契约`
}

/**
 * Whether a launcher mode still has to be applied to the current status.
 *
 * A watchdog crash recovery leaves the client in standard/degraded with
 * lastError=watchdog-recovered-after-crash. Re-applying the same launcher mode
 * at startup would make setMode commit standard/idle and wipe the degraded
 * marker before the user ever sees it, so that one case must be left alone.
 */
export function shouldApplyStartupMode(current, startupMode) {
  if (String(startupMode ?? '') === '' || current?.supported !== true) return false
  if (current.mode !== startupMode) return true
  if (current.phase !== 'degraded') return false
  return current.lastError !== 'watchdog-recovered-after-crash'
}
