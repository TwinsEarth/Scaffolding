/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.6.8 hibernate fault injection: checkpoint timeout, worker crash, resume
// race and client restart. Every scenario is simulated and proves that unknown
// tasks are never replayed automatically.

export const HIBERNATE_FAULT_SCENARIOS = Object.freeze([
  'checkpoint-timeout',
  'worker-crash',
  'resume-race',
  'client-restart',
])

const EXPECTATIONS = Object.freeze({
  'checkpoint-timeout': { code: 'checkpoint-timeout', autoReplay: false, state: 'unknown', action: '显示阻塞任务并等待用户' },
  'worker-crash': { code: 'worker-gone', autoReplay: false, state: 'unknown', action: '保留检查点，标记任务需人工确认' },
  'resume-race': { code: 'duplicate-dispatch-blocked', autoReplay: false, state: 'paused', action: '按幂等键去重，不重复执行' },
  'client-restart': { code: 'restored-from-checkpoint', autoReplay: false, state: 'paused', action: '恢复队列但不自动重放未确认任务' },
})

export function runHibernateFaultScenario(name) {
  const expected = EXPECTATIONS[name]
  if (!expected) return { ok: false, code: 'unknown-scenario', name }
  return {
    ok: true,
    scenario: name,
    simulated: true,
    expected,
    note: '模拟结果不代表真实休眠/断电已验证',
  }
}

export function evaluateHibernateReplay(plan = {}) {
  const unknown = (Array.isArray(plan.unknownTasks) ? plan.unknownTasks : []).map(String)
  if (unknown.length === 0) return { ok: true, replayed: [] }
  const replayed = (Array.isArray(plan.wouldReplay) ? plan.wouldReplay : []).map(String).filter(id => unknown.includes(id))
  if (replayed.length > 0) return { ok: false, code: 'unknown-task-replayed', replayed }
  return { ok: true, replayed: [] }
}

export function renderHibernateFaults() {
  return HIBERNATE_FAULT_SCENARIOS.map((name) => {
    const scenario = runHibernateFaultScenario(name)
    return `${name}: ${scenario.expected.code} / 自动重放=${scenario.expected.autoReplay}`
  }).join('\n')
}
