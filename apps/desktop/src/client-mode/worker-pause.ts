/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.6.2 application-level worker pause. The renderer and the communication
// guard must stay alive; Fang's readback is the only accepted proof.

export function planWorkerPause(target) {
  if (target === 'renderer' || target === 'client-ui') {
    return { ok: false, code: 'would-freeze-ui', reason: '不挂起 renderer 或整个客户端' }
  }
  if (target !== 'worker') return { ok: false, code: 'unsupported-target' }
  return { ok: true, plan: 'pause-worker-app-layer', keepAlive: ['renderer', 'comm-guard', 'watchdog'] }
}

export function verifyWorkerPause(input = {}) {
  const { reported, readback } = input
  if (!readback || !['running', 'pausing', 'paused', 'resuming', 'failed', 'unknown'].includes(readback.state)) {
    return { ok: false, code: 'worker-state-unknown', trusted: false }
  }
  if (reported && reported !== readback.state) {
    return { ok: false, code: 'self-report-mismatch', reported, readback: readback.state, trusted: false }
  }
  if (readback.state !== 'paused') return { ok: false, code: 'not-paused-yet', readback: readback.state, trusted: true }
  return { ok: true, readback: readback.state, trusted: true }
}
