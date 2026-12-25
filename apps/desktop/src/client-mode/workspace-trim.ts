/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.5.8 advanced working-set trimming: opt-in, explicit selection, risk
// acknowledgement, before/after evidence, and zero action on unselected apps.

import { unselectedExecutions } from './freeze-candidates.ts'

export function planWorkspaceTrim(input = {}) {
  const selected = Array.isArray(input.selected) ? input.selected : []
  if (input.enabled !== true) return { ok: false, code: 'disabled-by-default', selected, warnings: [] }
  if (selected.length === 0) return { ok: false, code: 'no-selection', selected, warnings: [] }
  if (input.acknowledgedRisk !== true) {
    return {
      ok: false,
      code: 'risk-acknowledgement-required',
      selected,
      warnings: ['执行后可能增加 page fault 与磁盘 I/O', '工作集减少不等于可用物理内存增加'],
    }
  }
  return {
    ok: true,
    code: 'planned',
    selected,
    warnings: ['执行后可能增加 page fault 与磁盘 I/O'],
    evidence: { before: input.before ?? null, after: null },
  }
}

export function recordTrimResult(plan, result = {}) {
  return {
    ...plan,
    evidence: {
      before: plan.evidence?.before ?? null,
      after: result.after ?? null,
      pageFaultDelta: Number.isFinite(result.pageFaultDelta) ? result.pageFaultDelta : null,
      diskIoDelta: Number.isFinite(result.diskIoDelta) ? result.diskIoDelta : null,
    },
    unselectedExecutions: unselectedExecutions(plan.selected.map(item => `${item.image}|${item.pathHash}`), result.executed ?? []),
  }
}
