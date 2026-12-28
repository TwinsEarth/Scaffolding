/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unnecessary-boolean-literal-compare, typescript/no-unsafe-argument -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.8.9 advanced orchestration closure. Preemption and container-style
// cgroups are declared unsupported rather than approximated.

export const ORCHESTRATION_CAPABILITIES = Object.freeze({
  workloadBudgets: { supported: true },
  priorityLadder: { supported: true },
  workerAffinity: { supported: true },
  schedulingQuota: { supported: true },
  auditChain: { supported: true },
  rollout: { supported: true },
  preemption: { supported: false, reason: '不抢占其他进程' },
  cgroups: { supported: false, reason: 'Windows 客户端不提供 cgroup 语义' },
})

export const ORCHESTRATION_STEPS = ['策略版本', '优先级', '预算', '配额', '审计', '灰度']

export function createOrchestrationClosure(platforms = ['win32', 'darwin']) {
  const cells = new Map()
  for (const platform of platforms) {
    for (const step of ORCHESTRATION_STEPS) cells.set(`${platform}:${step}`, { platform, step, status: 'NOT_RUN' })
  }
  return {
    record(platform, step, status) {
      const cell = cells.get(`${platform}:${step}`)
      if (!cell) return { ok: false, code: 'unknown-cell' }
      if (!['pass', 'fail', 'NOT_RUN'].includes(status)) return { ok: false, code: 'invalid-status' }
      cell.status = status
      return { ok: true }
    },
    closure() {
      const gaps = [...cells.values()].filter(cell => cell.status !== 'pass')
      return { closed: gaps.length === 0, gaps }
    },
    describeUnsupported() {
      return Object.entries(ORCHESTRATION_CAPABILITIES)
        .filter(([, value]) => value.supported === false)
        .map(([name, value]) => `${name}: unsupported（${value.reason}）`)
        .join('\n')
    },
  }
}
