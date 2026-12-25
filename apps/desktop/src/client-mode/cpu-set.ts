/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.3 CPU Set selection. Core numbers are never hardcoded: the set is
// derived from the reported efficiency classes, and a homogeneous topology is
// reported as "nothing to optimize" instead of inventing a win.

export function selectPerformanceCpuSets(topology) {
  const cpus = Array.isArray(topology?.cpus) ? topology.cpus : []
  if (cpus.length === 0) return { ok: false, code: 'cpu-set-unsupported', reason: 'no-topology' }
  const withClass = cpus.filter(cpu => Number.isInteger(Number(cpu?.efficiencyClass)))
  if (withClass.length !== cpus.length) {
    return { ok: false, code: 'cpu-set-unsupported', reason: 'no-efficiency-data' }
  }
  const best = Math.max(...withClass.map(cpu => Number(cpu.efficiencyClass)))
  const worst = Math.min(...withClass.map(cpu => Number(cpu.efficiencyClass)))
  if (best === worst) {
    return { ok: false, code: 'cpu-set-unsupported', reason: 'homogeneous-topology' }
  }
  const ids = withClass.filter(cpu => Number(cpu.efficiencyClass) === best).map(cpu => Number(cpu.id)).sort((a, b) => a - b)
  if (ids.length === 0 || ids.length === cpus.length) {
    return { ok: false, code: 'cpu-set-unsupported', reason: 'degenerate-selection' }
  }
  return { ok: true, cpuIds: ids, efficiencyClass: best, skipped: cpus.length - ids.length }
}

export function verifyCpuSets(input = {}) {
  const { expected, readback } = input
  if (!Array.isArray(expected) || expected.length === 0) return { ok: false, code: 'cpu-set-unsupported', reason: 'empty-expected' }
  if (!Array.isArray(readback)) return { ok: false, code: 'cpu-set-unverified' }
  const a = [...expected].map(Number).sort((x, y) => x - y)
  const b = [...readback].map(Number).sort((x, y) => x - y)
  if (a.length !== b.length || a.some((value, index) => value !== b[index])) {
    return { ok: false, code: 'cpu-set-mismatch', expected: a, actual: b }
  }
  return { ok: true, expected: a, actual: b }
}

export function describeCpuSetPlan(plan) {
  if (!plan?.ok) return `跳过（${plan?.reason ?? plan?.code ?? 'unknown'}）`
  return `高性能核 ${plan.cpuIds.join(',')}（EfficiencyClass=${plan.efficiencyClass}，跳过 ${plan.skipped} 个）`
}
