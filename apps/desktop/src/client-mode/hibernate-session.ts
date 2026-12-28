/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.6.4 hibernate session surface: heartbeat stays alive, remote status stays
// readable, cancel is always reachable, and a heartbeat never counts as
// business activity.

import { WORKER_STATES } from './worker-contract.ts'

export function createHibernateSession(options = {}) {
  const now = options.now ?? Date.now
  const heartbeatMs = Math.max(1000, Number(options.heartbeatMs ?? 3000))
  let state = 'running'
  let lastHeartbeat = now()
  let activityCount = 0
  let heartbeatCount = 0
  let cancellation = null

  function tick() {
    heartbeatCount += 1
    lastHeartbeat = now()
    return status()
  }

  function status() {
    return {
      state,
      responsive: true,
      lastHeartbeat,
      heartbeatCount,
      businessActivity: activityCount,
      cancellable: state !== 'resuming' && state !== 'running',
      cancellation,
    }
  }

  return {
    enter(workerState) {
      if (!WORKER_STATES.includes(workerState)) return { ok: false, code: 'unknown-worker-state' }
      if (workerState !== 'paused') return { ok: false, code: 'worker-not-paused', workerState }
      state = 'paused'
      return { ok: true, state }
    },
    heartbeat: tick,
    recordBusinessActivity() { activityCount += 1; return status() },
    requestCancel(reason = 'user') {
      cancellation = { reason, at: now() }
      state = 'resuming'
      return { ok: true, state, cancellation }
    },
    completeResume() { state = 'running'; cancellation = null; return { ok: true, state } },
    status,
    get heartbeatIntervalMs() { return heartbeatMs },
  }
}
