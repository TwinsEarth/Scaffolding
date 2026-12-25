/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.5.4 budget formula: physical + page file − OS reserve − other commit.
// Every unknown stays visible; thresholds are explicit and traceable.

export const OS_RESERVE_DEFAULT_GB = 2
export const SOFT_WARN_RATIO = 0.75
export const PHYSICAL_WARN_RATIO = 0.7

export function computeMemoryBudget(input = {}) {
  const {
    physicalGB,
    pageFileGB,
    osReserveGB = OS_RESERVE_DEFAULT_GB,
    otherCommitGB = 0,
  } = input
  const physical = Number(physicalGB)
  const pageFile = Number(pageFileGB)
  if (!Number.isFinite(physical) || physical <= 0) return { known: false, code: 'physical-unknown' }
  if (!Number.isFinite(pageFile) || pageFile < 0) return { known: false, code: 'pagefile-unknown', physicalGB: physical }

  const availableGB = physical + pageFile - Number(osReserveGB || 0) - Number(otherCommitGB || 0)
  return {
    known: true,
    physicalGB: physical,
    pageFileGB: pageFile,
    osReserveGB: Number(osReserveGB || 0),
    otherCommitGB: Number(otherCommitGB || 0),
    availableGB: Math.round(availableGB * 10) / 10,
    thresholds: {
      softWarnRatio: SOFT_WARN_RATIO,
      physicalWarnRatio: PHYSICAL_WARN_RATIO,
      softWarnGB: Math.round(availableGB * SOFT_WARN_RATIO * 10) / 10,
      physicalWarnGB: Math.round(physical * PHYSICAL_WARN_RATIO * 10) / 10,
    },
  }
}

export function evaluateBudgetRequest(requestedGB, budget) {
  const requested = Number(requestedGB)
  if (!Number.isFinite(requested)) return { level: 'reject', code: 'invalid-request', requested }
  if (!budget?.known) return { level: 'warn', code: budget?.code ?? 'budget-unknown', requested, message: '内存预算未知，不能保证可运行' }
  if (requested > budget.availableGB) {
    return { level: 'reject', code: 'exceeds-available-budget', requested, budget, message: `请求 ${requested} GiB > 可用 ${budget.availableGB} GiB` }
  }
  if (requested > budget.thresholds.softWarnGB || requested > budget.thresholds.physicalWarnGB) {
    return {
      level: 'warn',
      code: 'near-budget-limit',
      requested,
      budget,
      message: `请求 ${requested} GiB 接近上限（可用 ${budget.availableGB} GiB，物理 ${budget.physicalGB} GiB）`,
    }
  }
  return { level: 'ok', code: null, requested, budget }
}
