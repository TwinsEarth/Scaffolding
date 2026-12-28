/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.5.2 Host heap contract. Existing legal values are never changed; any
// clamp must expose requested / effective / reason.

export const HOST_HEAP_MIN_GB = 1
export const HOST_HEAP_MAX_GB = 16

export function evaluateHostHeapRequest(requestedGB, options = {}) {
  const requested = Number(requestedGB)
  if (!Number.isFinite(requested)) {
    return { ok: false, code: 'invalid-request', requested: requestedGB, effective: null, reason: 'not-a-number' }
  }
  const clamp = options.clamp === true
  if (requested < HOST_HEAP_MIN_GB) {
    if (!clamp) return { ok: false, code: 'below-min', requested, effective: null, reason: `min ${HOST_HEAP_MIN_GB} GiB` }
    return { ok: true, code: 'clamped', requested, effective: HOST_HEAP_MIN_GB, reason: `min ${HOST_HEAP_MIN_GB} GiB` }
  }
  if (requested > HOST_HEAP_MAX_GB) {
    if (!clamp) return { ok: false, code: 'above-max', requested, effective: null, reason: `max ${HOST_HEAP_MAX_GB} GiB` }
    return { ok: true, code: 'clamped', requested, effective: HOST_HEAP_MAX_GB, reason: `max ${HOST_HEAP_MAX_GB} GiB` }
  }
  return { ok: true, code: 'accepted', requested, effective: requested, reason: null }
}

export function describeHostHeapDecision(decision) {
  if (decision.effective === null) return `拒绝：请求 ${decision.requested} GiB（${decision.reason}）`
  if (decision.requested !== decision.effective) {
    return `请求 ${decision.requested} GiB → 生效 ${decision.effective} GiB（${decision.reason}）`
  }
  return `生效 ${decision.effective} GiB（未修改）`
}
