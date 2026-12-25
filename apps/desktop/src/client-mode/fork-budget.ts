/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.5.3 Fang fork heap: range plus actual-available-budget validation. 512 GiB
// is a range ceiling, not a target, and 32 GiB of RAM must reject a 64 GiB ask.

export const FORK_HEAP_MIN_GB = 1
export const FORK_HEAP_MAX_GB = 512

export function evaluateForkHeapRequest(input = {}) {
  const {
    requestedGB,
    physicalGB,
    pageFileGB = 0,
    osReserveGB = 2,
    otherCommitGB = 0,
  } = input
  const requested = Number(requestedGB)
  if (!Number.isFinite(requested)) return { ok: false, code: 'invalid-request', requested: requestedGB }

  if (requested < FORK_HEAP_MIN_GB) return { ok: false, code: 'below-min', requested, reason: `min ${FORK_HEAP_MIN_GB} GiB` }
  if (requested > FORK_HEAP_MAX_GB) return { ok: false, code: 'above-max', requested, reason: `max ${FORK_HEAP_MAX_GB} GiB` }

  const physical = Number(physicalGB)
  if (!Number.isFinite(physical) || physical <= 0) return { ok: false, code: 'physical-unknown', requested }
  const available = physical + Number(pageFileGB || 0) - Number(osReserveGB || 0) - Number(otherCommitGB || 0)

  if (requested > available) {
    return {
      ok: false,
      code: 'exceeds-available-budget',
      requested,
      availableGB: Math.round(available * 10) / 10,
      physicalGB: physical,
      message: `请求 ${requested} GiB 超过可用预算 ${Math.round(available * 10) / 10} GiB（物理 ${physical} GiB）`,
    }
  }
  return { ok: true, code: 'accepted', requested, availableGB: Math.round(available * 10) / 10, physicalGB: physical }
}
