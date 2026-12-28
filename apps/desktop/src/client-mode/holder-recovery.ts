/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.4.3 Broker / Freeze Session Holder crash recovery. A closed Win11 handle
// may auto-resume; otherwise the Watchdog or the Journal must converge within
// the 10 second budget or report degraded.

export const HOLDER_RECOVERY_BUDGET_MS = 10_000

export function planHolderRecovery(input = {}) {
  const {
    osBuild,
    handlesClosed = false,
    journalEntries = 0,
    watchdogAvailable = false,
    startedAt = 0,
    now = 0,
  } = input

  const elapsed = Math.max(0, Number(now) - Number(startedAt))
  if (elapsed > HOLDER_RECOVERY_BUDGET_MS) {
    return { ok: false, plan: 'degraded', code: 'recovery-budget-exceeded', elapsedMs: elapsed }
  }
  if (Number(osBuild) >= 22_000 && handlesClosed) {
    return { ok: true, plan: 'auto-restore', code: 'state-object-handle-closed', elapsedMs: elapsed }
  }
  if (watchdogAvailable) {
    return { ok: true, plan: 'watchdog-compensation', code: 'watchdog-owns-recovery', elapsedMs: elapsed }
  }
  if (Number(journalEntries) > 0) {
    return { ok: true, plan: 'journal-replay', code: 'legacy-journal-replay', elapsedMs: elapsed }
  }
  return { ok: false, plan: 'degraded', code: 'no-recovery-path', elapsedMs: elapsed }
}
