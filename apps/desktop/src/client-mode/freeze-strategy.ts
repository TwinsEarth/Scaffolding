/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.3.8 freeze strategy selection. Win11 state objects are preferred when the
// OS and holder support them; anything older must have both a WAL and a
// Watchdog before a legacy suspend is allowed.

export const WIN11_MIN_BUILD = 22_000

export function selectFreezeStrategy(input = {}) {
  const {
    build,
    stateObjectSupported = false,
    walReady = false,
    watchdogReady = false,
    critical = false,
    lockSharing = false,
  } = input

  if (critical || lockSharing) return { ok: false, strategy: 'refuse', code: 'critical-or-lock-sharing' }
  if (!Number.isInteger(Number(build)) || Number(build) <= 0) return { ok: false, strategy: 'refuse', code: 'unknown-build' }

  const win11 = Number(build) >= WIN11_MIN_BUILD
  if (win11 && stateObjectSupported) {
    return { ok: true, strategy: 'state-object', holderRequired: true, code: null }
  }
  if (!walReady || !watchdogReady) {
    return { ok: false, strategy: 'refuse', code: 'legacy-requires-wal-and-watchdog' }
  }
  return {
    ok: true,
    strategy: 'legacy-suspend',
    holderRequired: false,
    code: win11 ? 'state-object-unavailable-fallback' : null,
  }
}

export function describeFreezeStrategy(plan) {
  if (!plan?.ok) return `拒绝（${plan?.code ?? 'unknown'}）`
  if (plan.strategy === 'state-object') return 'Win11 状态对象（句柄由 Holder 持有至会话结束）'
  return `传统挂起（WAL + Watchdog）${plan.code ? `，原因：${plan.code}` : ''}`
}
