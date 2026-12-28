/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.7.9 observability closure: each metric needs definition, sample,
// assertion and evidence label before the train can close.

export const CLOSURE_FIELDS = ['definition', 'sample', 'assertion', 'evidence']

export function createObservabilityClosure(metrics = []) {
  const rows = new Map()
  for (const metric of metrics) {
    rows.set(metric, { metric, definition: false, sample: false, assertion: false, evidence: null })
  }
  return {
    record(metric, field, value = true) {
      const row = rows.get(metric)
      if (!row) return { ok: false, code: 'unknown-metric' }
      if (!CLOSURE_FIELDS.includes(field)) return { ok: false, code: 'unknown-field' }
      row[field] = value
      return { ok: true }
    },
    closure() {
      const gaps = []
      for (const row of rows.values()) {
        for (const field of CLOSURE_FIELDS) {
          if (field === 'evidence') { if (!row.evidence) gaps.push({ metric: row.metric, field }) }
          else if (row[field] !== true) gaps.push({ metric: row.metric, field })
        }
      }
      return { closed: gaps.length === 0, gaps, metrics: [...rows.keys()] }
    },
    render() {
      return [...rows.values()].map(row => `${row.metric}: def=${row.definition} sample=${row.sample} assert=${row.assertion} evidence=${row.evidence ?? 'NOT_RUN'}`).join('\n')
    },
  }
}
