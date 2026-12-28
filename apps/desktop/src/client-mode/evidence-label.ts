/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.7.8 evidence labels. Every row states whether it came from a real run, a
// static check, a simulation or is still NOT_RUN; mixing is refused.

export const EVIDENCE_SOURCES = ['real-run', 'static-check', 'simulation', 'NOT_RUN']

export function labelEvidence(row = {}) {
  if (!EVIDENCE_SOURCES.includes(row.source)) return { ok: false, code: 'missing-source-label', row }
  if (row.source === 'simulation' && row.presentedAs === 'real-run') return { ok: false, code: 'simulation-mislabeled' }
  if (row.source === 'NOT_RUN' && row.claimed === true) return { ok: false, code: 'not-run-claimed-as-done' }
  return { ok: true, row: { ...row, simulated: row.source === 'simulation' } }
}

export function mergeEvidence(reports) {
  const rows = []
  for (const report of Array.isArray(reports) ? reports : []) {
    for (const row of Array.isArray(report?.rows) ? report.rows : []) {
      const labeled = labelEvidence(row)
      if (!labeled.ok) return { ok: false, code: labeled.code, row: labeled.row ?? row }
      rows.push(labeled.row)
    }
  }
  const bySource = {}
  for (const source of EVIDENCE_SOURCES) bySource[source] = rows.filter(row => row.source === source).length
  return { ok: true, rows, bySource }
}

export function renderEvidenceMatrix(result) {
  if (!result.ok) return `证据表不可用：${result.code}`
  return EVIDENCE_SOURCES.map(source => `${source}: ${result.bySource[source]}`).join('\n')
}
