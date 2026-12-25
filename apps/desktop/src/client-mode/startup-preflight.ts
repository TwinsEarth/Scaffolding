/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.5.5 startup preflight. Decisions are explainable and never execute a
// remedy: no auto Turbo, no auto heap change, no auto freeze.

import { computeMemoryBudget, evaluateBudgetRequest } from './budget-formula.ts'

export const PREFLIGHT_ACTIONS = Object.freeze([])

export function evaluateStartupPreflight(input = {}) {
  const budget = computeMemoryBudget({
    physicalGB: input.physicalGB,
    pageFileGB: input.pageFileGB,
    osReserveGB: input.osReserveGB,
    otherCommitGB: input.otherCommitGB,
  })
  const verdict = evaluateBudgetRequest(input.requestedGB, budget)
  let level = 'allow'
  if (verdict.level === 'reject') level = 'hard-reject'
  else if (verdict.level === 'warn') level = 'soft-warn'
  return {
    level,
    code: verdict.code,
    requestedGB: Number(input.requestedGB),
    budget,
    message: verdict.message ?? `请求 ${input.requestedGB} GiB 在预算内`,
    actions: [...PREFLIGHT_ACTIONS],
    autoRemedy: false,
  }
}

export function describePreflight(result) {
  let suffix = '允许'
  if (result.level === 'hard-reject') suffix = '拒绝启动'
  else if (result.level === 'soft-warn') suffix = '告警但允许'
  return `${suffix}：${result.message}（不自动切模式/改堆/冻结）`
}
