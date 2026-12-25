/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.1 self-priority policy. REALTIME is refused at the protocol level, HIGH
// needs an explicit controlled-policy grant, and a request may only ever name
// the calling instance itself.
export const SELF_PRIORITY_LEVELS = ['idle', 'below-normal', 'normal', 'above-normal', 'high']

export const MODE_SELF_PRIORITY = Object.freeze({
  standard: 'normal',
  performance: 'above-normal',
  hibernate: 'normal',
})

export function resolveSelfPriority(input = {}) {
  const { mode, request, allowHigh = false } = input
  if (!Object.prototype.hasOwnProperty.call(MODE_SELF_PRIORITY, mode)) {
    return { ok: false, code: 'invalid-mode' }
  }
  if (request === undefined || request === null) {
    return { ok: true, priority: MODE_SELF_PRIORITY[mode], source: 'mode-default', verifyBy: 'GetPriorityClass' }
  }
  const normalized = String(request).toLowerCase()
  if (normalized === 'realtime') return { ok: false, code: 'realtime-forbidden' }
  if (!SELF_PRIORITY_LEVELS.includes(normalized)) return { ok: false, code: 'invalid-priority' }
  if (normalized === 'high' && allowHigh !== true) return { ok: false, code: 'high-requires-policy' }
  return { ok: true, priority: normalized, source: allowHigh ? 'policy-grant' : 'request', verifyBy: 'GetPriorityClass' }
}

export function assertSelfTarget(input = {}) {
  const { targetPid, selfPid } = input
  if (!Number.isInteger(Number(targetPid)) || Number(targetPid) <= 0) return { ok: false, code: 'invalid-pid' }
  if (Number(targetPid) !== Number(selfPid)) return { ok: false, code: 'foreign-process-target' }
  return { ok: true }
}

export function verifySelfPriority(input = {}) {
  const { expected, readback } = input
  const canon = value => String(value).toLowerCase().replace(/[^a-z]/g, '')
  if (!SELF_PRIORITY_LEVELS.includes(expected)) return { ok: false, code: 'invalid-priority' }
  if (typeof readback !== 'string') return { ok: false, code: 'priority-unverified' }
  if (canon(readback) !== canon(expected)) {
    return { ok: false, code: 'priority-mismatch', expected, actual: readback }
  }
  return { ok: true, expected, actual: readback }
}

export function describeSelfPriorityPlan(mode, options = {}) {
  const resolved = resolveSelfPriority({ mode, allowHigh: options.allowHigh, request: options.request })
  if (!resolved.ok) return `不允许：${resolved.code}`
  return `${mode} → ${resolved.priority}（回读 GetPriorityClass）`
}
