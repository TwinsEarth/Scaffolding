/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unnecessary-type-conversion, typescript/no-unsafe-assignment -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-call -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.3.5 Broker lifecycle. The Broker may exit idle only when nothing is being
// frozen, nothing is degraded, and no Journal item waits for recovery. A
// cancelled UAC prompt must leave zero side effects.

export function createBrokerLifecycle(options = {}) {
  const idleExitMs = Math.max(0, Number(options.idleExitMs ?? 60_000))
  const now = options.now ?? Date.now
  const state = {
    transactions: 0,
    activeFreezes: 0,
    degraded: false,
    pendingJournal: false,
    lastActivityAt: now(),
  }

  function blockReason() {
    if (state.transactions > 0) return 'active-transaction'
    if (state.activeFreezes > 0) return 'active-freeze'
    if (state.degraded) return 'degraded'
    if (state.pendingJournal) return 'pending-journal'
    return null
  }

  return {
    beginTransaction() { state.transactions += 1; state.lastActivityAt = now(); return state.transactions },
    endTransaction() {
      state.transactions = Math.max(0, state.transactions - 1)
      state.lastActivityAt = now()
      return state.transactions
    },
    addFreeze(count = 1) { state.activeFreezes += Number(count); state.lastActivityAt = now(); return state.activeFreezes },
    removeFreeze(count = 1) { state.activeFreezes = Math.max(0, state.activeFreezes - Number(count)); return state.activeFreezes },
    setDegraded(value) { state.degraded = value === true },
    setPendingJournal(value) { state.pendingJournal = value === true },

    idleForMs() { return Math.max(0, now() - state.lastActivityAt) },

    canExitIdle() {
      const reason = blockReason()
      if (reason) return { canExit: false, reason }
      if (this.idleForMs() < idleExitMs) return { canExit: false, reason: 'idle-window-not-elapsed', remainingMs: idleExitMs - this.idleForMs() }
      return { canExit: true, reason: 'idle' }
    },

    /** UAC cancellation is not an error state and changes nothing. */
    onUacCancelled() {
      return { ok: true, changed: false, activeFreezes: state.activeFreezes, transactions: state.transactions }
    },

    snapshot() { return { ...state, blockReason: blockReason() } },
  }
}
