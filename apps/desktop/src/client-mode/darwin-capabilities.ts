/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-confusing-void-expression, typescript/no-unnecessary-condition -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.6.6 macOS capability adaptation. Only what macOS really offers: nice,
// application-level pause, and an opt-in allowlisted SIGSTOP/SIGCONT. EcoQoS
// and CPU Sets are reported as unsupported, never emulated or renamed.

export const DARWIN_CAPABILITIES = Object.freeze({
  platform: 'darwin',
  nice: { supported: true },
  appPause: { supported: true },
  sigstop: { supported: true, allowlistOnly: true, requiresResume: true },
  ecoQos: { supported: false, reason: 'Windows-only' },
  cpuSet: { supported: false, reason: 'Windows-only' },
})

export function planDarwinPriority(mode) {
  if (mode === 'performance') return { ok: true, nice: -5, note: '仅调整本进程，失败即保持原值' }
  if (mode === 'hibernate') return { ok: true, nice: 10, note: '休眠下调优先级' }
  if (mode === 'standard') return { ok: true, nice: 0, note: '保持默认' }
  return { ok: false, code: 'unknown-mode' }
}

export function planSigstop(target = {}, allowlist = []) {
  const pid = Number(target.pid)
  const path = String(target.path ?? '')
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, code: 'invalid-pid' }
  const entry = (Array.isArray(allowlist) ? allowlist : []).find(item => String(item.path) === path)
  if (!entry) return { ok: false, code: 'not-allowlisted', path }
  if (entry.resumeCommand !== 'SIGCONT') return { ok: false, code: 'resume-not-declared' }
  return { ok: true, signal: 'SIGSTOP', resume: 'SIGCONT', pid, path }
}

export function describeDarwinCapabilities() {
  const lines = []
  for (const [name, value] of Object.entries(DARWIN_CAPABILITIES)) {
    if (name === 'platform') continue
    lines.push(`${name}: ${value.supported ? 'supported' : `unsupported（${value.reason}）`}`)
  }
  lines.push('不宣称 EcoQoS / CPU Set 等价能力')
  return lines.join('\n')
}
