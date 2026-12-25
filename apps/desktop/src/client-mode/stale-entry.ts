/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unnecessary-type-conversion, typescript/no-unsafe-argument -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.4.6 stale entries, PID reuse and unlocatable targets. A name by itself is
// never a recovery target; unverifiable entries keep their evidence and wait
// for a human.

import { normalizeImagePath } from './instance-identity.ts'

export const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000

export function classifyStale(input = {}) {
  const { entry, live, now = Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS, platform = process.platform } = input
  if (!entry || !Number.isInteger(Number(entry.pid))) return { kind: 'invalid', action: 'keep-evidence', code: 'invalid-entry' }
  if (!live) return { kind: 'gone', action: 'mark-gone', code: 'process-gone' }
  if (Number(live.pid) !== Number(entry.pid) || String(live.startTicks ?? '') !== String(entry.startTicks ?? '')) {
    return { kind: 'reused', action: 'keep-evidence', code: 'pid-reused', evidence: { entry, live } }
  }
  if (normalizeImagePath(live.image, platform) !== normalizeImagePath(entry.image, platform)) {
    return { kind: 'replaced', action: 'keep-evidence', code: 'path-replaced', evidence: { entry, live } }
  }
  const ageMs = Number(entry.suspendedAt ? now - Date.parse(entry.suspendedAt) : 0)
  if (Number.isFinite(ageMs) && ageMs > maxAgeMs) {
    return { kind: 'stale', action: 'keep-evidence', code: 'entry-too-old', ageMs }
  }
  return { kind: 'fresh', action: 'resume', code: null }
}

export function nameOnlyTarget(name) {
  return {
    ok: false,
    code: 'name-only-not-recoverable',
    name: String(name ?? ''),
    action: 'require-identity',
    note: '同名进程可能是新进程；必须提供 PID + 创建时间 + 路径',
  }
}
