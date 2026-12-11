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
    byId.set(String(item.id), { id: String(item.id), status: item.status === 'pass' ? 'pass' : item.status === 'fail' ? 'fail' : 'not-run', evidence: item.evidence ?? null })
  }
  const cells = REQUIRED_RECOVERY_SCENARIOS.map((id) => byId.get(id) ?? { id, status: 'not-run', evidence: null })
  const gaps = cells.filter((cell) => cell.status !== 'pass').map((cell) => `${cell.id}:${cell.status}`)
  return { ok: gaps.length === 0, cells, gaps, passed: cells.filter((cell) => cell.status === 'pass').length, total: cells.length }
}

export function renderRecoveryMatrix(result) {
  const lines = ['| 场景 | 结论 | 证据 |', '|---|---|---|']
  for (const cell of result.cells) {
    const label = cell.status === 'pass' ? 'PASS' : cell.status === 'fail' ? 'FAIL' : 'NOT_RUN'
    lines.push(`| ${cell.id} | ${label} | ${cell.evidence ?? '—'} |`)
  }
  if (result.gaps.length > 0) lines.push(`\n未收口：${result.gaps.join('，')}`)
  return lines.join('\n')
}
