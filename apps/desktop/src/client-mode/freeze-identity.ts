/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.3.6 target identity recheck immediately before an action. A recycled PID
// or a replaced executable is recorded and skipped, never "best effort" acted
// upon.

import { normalizeImagePath } from './instance-identity.ts'

export function recheckTarget(input = {}) {
  const { entry, live, platform = process.platform } = input
  if (!entry || !Number.isInteger(Number(entry.pid))) return { ok: false, code: 'invalid-entry' }
  if (!live) return { ok: false, code: 'process-gone' }
  if (Number(live.pid) !== Number(entry.pid)) return { ok: false, code: 'pid-reused' }
  if (String(live.startTicks ?? '') !== String(entry.startTicks ?? '')) return { ok: false, code: 'pid-reused' }
  if (normalizeImagePath(live.image, platform) !== normalizeImagePath(entry.image, platform)) {
    return { ok: false, code: 'path-replaced' }
  }
  return { ok: true }
}

export function classifyMismatch(code) {
  switch (code) {
    case 'process-gone': return { action: 'drop', reason: 'already-gone' }
    case 'pid-reused': return { action: 'record-and-skip', reason: 'identity-mismatch' }
    case 'path-replaced': return { action: 'record-and-skip', reason: 'identity-mismatch' }
    default: return { action: 'record-and-skip', reason: 'unverified' }
  }
}
