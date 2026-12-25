/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.4.9 recovery matrix closure: X-01…X-07 plus dual instance and
// crash-during-recovery. Gaps are listed by name.

export const REQUIRED_RECOVERY_SCENARIOS = [
  'X-01', 'X-02', 'X-03', 'X-04', 'X-05', 'X-06', 'X-07',
  'dual-instance', 'crash-during-recovery',
]

export function evaluateRecoveryMatrix(results) {
  const byId = new Map()
  for (const item of Array.isArray(results) ? results : []) {
    if (!item?.id) continue
    const status = item.status === 'pass' || item.status === 'fail' ? item.status : 'not-run'
    byId.set(String(item.id), { id: String(item.id), status, evidence: item.evidence ?? null })
  }
  const cells = REQUIRED_RECOVERY_SCENARIOS.map(id => byId.get(id) ?? { id, status: 'not-run', evidence: null })
  const gaps = cells.filter(cell => cell.status !== 'pass').map(cell => `${cell.id}:${cell.status}`)
  return { ok: gaps.length === 0, cells, gaps, passed: cells.filter(cell => cell.status === 'pass').length, total: cells.length }
}

export function renderRecoveryMatrix(result) {
  const lines = ['| 场景 | 结论 | 证据 |', '|---|---|---|']
  for (const cell of result.cells) {
    let label = 'NOT_RUN'
    if (cell.status === 'pass') label = 'PASS'
    else if (cell.status === 'fail') label = 'FAIL'
    lines.push(`| ${cell.id} | ${label} | ${cell.evidence ?? '—'} |`)
  }
  if (result.gaps.length > 0) lines.push(`\n未收口：${result.gaps.join('，')}`)
  return lines.join('\n')
}
