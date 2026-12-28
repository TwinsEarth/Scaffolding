/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.9.7 LTS runbook. The rollback path and the dry-run checklist are data,
// so the runbook can be checked instead of trusted.

export const RUNBOOK_STEPS = Object.freeze([
  { id: 'detect', action: '确认影响版本与平台', evidence: 'issue + version' },
  { id: 'contain', action: '关闭灰度或回退到上一版本', evidence: 'rollout state' },
  { id: 'rollback', action: '恢复上一个 LTS 版本与配置备份', evidence: 'config backup hash' },
  { id: 'verify', action: '双平台冒烟与模式切换检查', evidence: 'test log' },
  { id: 'review', action: '记录到限制清单与错误本', evidence: 'limitation id' },
])

export function createRunbook() {
  const completed = new Set()
  return {
    complete(stepId) {
      if (!RUNBOOK_STEPS.some(step => step.id === stepId)) return { ok: false, code: 'unknown-step' }
      completed.add(stepId)
      return { ok: true }
    },
    dryRun() {
      const missing = RUNBOOK_STEPS.filter(step => !completed.has(step.id)).map(step => step.id)
      return { ok: missing.length === 0, missing, steps: RUNBOOK_STEPS.map(step => ({ ...step })) }
    },
    render() {
      return RUNBOOK_STEPS.map(step => `${step.id}: ${step.action}（证据：${step.evidence}）`).join('\n')
    },
  }
}
