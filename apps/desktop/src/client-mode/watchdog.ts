/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.4.0 in-process watchdog heartbeat. A heartbeat is only trusted when it
// carries the session secret; the watchdog itself must never suspend Explorer
// or kill DSH.
//
// Scope is deliberately limited: this timer lives inside the DSH main process.
// It detects a stalled operation while the process is alive; it cannot recover
// a main process that has exited or been killed. The external supervisor is a
// separate limitation (docs/DSH-MODE-V2-V2.4-SEMANTICS.md), not a claim of this
// module.

export const WATCHDOG_HEARTBEAT_MS = 2_000
export const WATCHDOG_TIMEOUT_MS = 10_000
export const WATCHDOG_SCOPE = 'in-process'
export const WATCHDOG_EXTERNAL_SUPERVISOR = 'not-implemented'
const FORBIDDEN_TARGETS = ['explorer.exe', 'deepseek harness.exe']

export function createWatchdog(options = {}) {
  const heartbeatMs = Math.max(1, Number(options.heartbeatMs ?? WATCHDOG_HEARTBEAT_MS))
  const timeoutMs = Math.max(heartbeatMs, Number(options.timeoutMs ?? WATCHDOG_TIMEOUT_MS))
  const now = options.now ?? Date.now
  const secret = String(options.secret ?? '')
  if (secret.length < 8) throw /* plain-error: client-mode process control reports this string at its runtime/UI boundary; the desktop renderer does not bundle HarnessError. */ new Error('watchdog secret must be at least 8 characters')
  let lastBeatAt = null

  return {
    heartbeatMs,
    timeoutMs,
    scope: WATCHDOG_SCOPE,
    externalSupervisor: WATCHDOG_EXTERNAL_SUPERVISOR,
    recoveryOnMainCrash: false,
    beat(input = {}) {
      if (input.token !== secret) return { ok: false, code: 'forged-heartbeat' }
      lastBeatAt = now()
      return { ok: true, at: lastBeatAt }
    },
    check() {
      if (lastBeatAt === null) return { alive: false, code: 'no-heartbeat' }
      const age = now() - lastBeatAt
      if (age > timeoutMs) return { alive: false, code: 'timeout', ageMs: age }
      return { alive: true, ageMs: age }
    },
    assertSafeTarget(target) {
      const image = String(target?.image ?? '').toLowerCase().replace(/^.*[\\/]/, '')
      if (FORBIDDEN_TARGETS.includes(image)) return { ok: false, code: 'watchdog-forbidden-target' }
      return { ok: true }
    },
  }
}
