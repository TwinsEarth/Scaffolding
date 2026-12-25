/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unnecessary-type-conversion, typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.6.1 hibernate queue control. Running tasks are never killed; new tasks
// stay queued; the queue can be persisted and rebuilt; timeouts name the task
// that blocks.

export function createDispatchQueue(options = {}) {
  const maxPending = Math.max(1, Number(options.maxPending ?? 100))
  let paused = false
  let sequence = 0
  const pending = []

  return {
    enqueue(task) {
      if (!task?.id || !task?.idempotencyKey) return { ok: false, code: 'invalid-task' }
      if (pending.some(item => item.idempotencyKey === task.idempotencyKey)) {
        return { ok: false, code: 'duplicate-idempotency-key' }
      }
      if (pending.length >= maxPending) return { ok: false, code: 'queue-full' }
      sequence += 1
      pending.push({ ...task, seq: sequence })
      return { ok: true, queued: true, position: pending.length }
    },
    pauseDispatch() { paused = true; return { ok: true, paused } },
    resumeDispatch() { paused = false; return { ok: true, paused } },
    canDispatch() { return !paused },
    drain(limit = 1) {
      if (paused) return { dispatched: [] }
      const dispatched = pending.splice(0, Math.max(0, Number(limit)))
      return { dispatched }
    },
    checkpoint() {
      return { paused, sequence, pending: pending.map(item => ({ ...item })) }
    },
    restore(state) {
      paused = state?.paused === true
      sequence = Number(state?.sequence ?? 0)
      pending.length = 0
      for (const item of Array.isArray(state?.pending) ? state.pending : []) pending.push({ ...item })
      return { ok: true, pending: pending.length }
    },
    get depth() { return pending.length },
    blockingTask() {
      return pending.length > 0 ? { ...pending[0] } : null
    },
  }
}
