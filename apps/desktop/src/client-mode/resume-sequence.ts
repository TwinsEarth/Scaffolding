/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.6.3 resume ordering: Worker ready → release queue dispatch. Duplicate
// ready events and duplicate dispatch calls must not run a task twice.

export function createResumeSequence() {
  let phase = 'idle' // idle → waiting-worker → ready → dispatching → done
  const dispatched = new Set()

  return {
    get phase() { return phase },
    beginResume() {
      if (phase === 'ready' || phase === 'dispatching') return { ok: true, phase, already: true }
      phase = 'waiting-worker'
      return { ok: true, phase }
    },
    workerReady() {
      if (phase === 'waiting-worker' || phase === 'idle') phase = 'ready'
      return { ok: true, phase }
    },
    dispatch(tasks) {
      if (phase !== 'ready' && phase !== 'dispatching') return { ok: false, code: 'worker-not-ready', phase }
      phase = 'dispatching'
      const accepted = []
      const skipped = []
      for (const task of Array.isArray(tasks) ? tasks : []) {
        const key = String(task?.idempotencyKey ?? '')
        if (key === '') { skipped.push({ task, reason: 'missing-idempotency-key' }); continue }
        if (dispatched.has(key)) { skipped.push({ task, reason: 'already-dispatched' }); continue }
        dispatched.add(key)
        accepted.push(task)
      }
      if (accepted.length > 0) phase = 'ready'
      return { ok: true, accepted, skipped, phase }
    },
    finish() { phase = 'done'; return { ok: true, phase } },
    dispatchedKeys() { return [...dispatched] },
  }
}
