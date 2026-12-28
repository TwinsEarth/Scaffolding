/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable @stylistic/max-len, typescript/no-unnecessary-type-conversion -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/restrict-plus-operands -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.8.2 workload-class budgets. Interactive work keeps a reserved share;
// background work is refused when the sum would oversubscribe the budget.

export const WORKLOAD_CLASSES = Object.freeze({
  interactive: { reserveRatio: 0.5, maxRatio: 0.5 },
  background: { reserveRatio: 0, maxRatio: 0.35 },
  maintenance: { reserveRatio: 0, maxRatio: 0.15 },
})

export function planWorkloadBudget(request = {}) {
  const totalRatio = Number(request.totalRatio ?? 0.8)
  const allocations = Array.isArray(request.allocations) ? request.allocations : []
  const seen = new Set()
  let used = 0
  for (const allocation of allocations) {
    const definition = WORKLOAD_CLASSES[allocation.class]
    if (!definition) return { ok: false, code: 'unknown-workload-class', class: allocation.class ?? null }
    if (seen.has(allocation.class)) return { ok: false, code: 'duplicate-class', class: allocation.class }
    seen.add(allocation.class)
    if (!Number.isFinite(allocation.ratio) || allocation.ratio < 0) return { ok: false, code: 'invalid-ratio', class: allocation.class }
    if (allocation.ratio > definition.maxRatio) return { ok: false, code: 'class-cap-exceeded', class: allocation.class, maxRatio: definition.maxRatio }
    used += allocation.ratio
  }
  if (used > totalRatio) return { ok: false, code: 'oversubscribed', used, totalRatio }
  if (used > 1) return { ok: false, code: 'invalid-budget' }
  const interactive = allocations.find(allocation => allocation.class === 'interactive')
  const reserve = Number(WORKLOAD_CLASSES.interactive.reserveRatio)
  if (interactive && interactive.ratio < reserve) {
    return { ok: false, code: 'interactive-reserve-breach', required: reserve, actual: interactive.ratio }
  }
  return { ok: true, used, totalRatio, headroom: Number((totalRatio - used).toFixed(3)), allocations: allocations.map(allocation => ({ ...allocation })) }
}
