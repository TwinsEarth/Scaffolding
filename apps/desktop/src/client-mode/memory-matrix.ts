/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.5.9 memory matrix. Simulated vectors prove the budget logic only; real
// hardware results are a separate section and are never merged into them.

import { computeMemoryBudget, evaluateBudgetRequest } from './budget-formula.ts'

export const MEMORY_VECTORS_GB = [16, 32, 64, 128]

export function evaluateSimulatedVectors(vectors = MEMORY_VECTORS_GB) {
  return (Array.isArray(vectors) ? vectors : []).map((physicalGB) => {
    const budget = computeMemoryBudget({ physicalGB, pageFileGB: Math.round(physicalGB / 4) })
    const requests = [8, 16, 32, 48, 64, 96]
    return {
      physicalGB,
      budget,
      results: requests.map(requestedGB => ({ requestedGB, ...evaluateBudgetRequest(requestedGB, budget) })),
      simulated: true,
    }
  })
}

export function buildMemoryReport(input = {}) {
  const simulated = evaluateSimulatedVectors(input.vectors)
  const real = (Array.isArray(input.realHardware) ? input.realHardware : []).map(row => ({ ...row, simulated: false }))
  return {
    simulated,
    real,
    note: '模拟结果只证明预算逻辑；真实机器结论必须单独列出配置与原始数据',
    hasRealEvidence: real.length > 0,
  }
}

export function scanReportCopy(report) {
  const text = JSON.stringify(report)
  return { ok: !/释放物理内存|释放内存|free ram/i.test(text) }
}
