/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-return -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.7.7 performance regression gate. Missing baselines fail closed and any
// metric above its own threshold blocks; a single global number is not used.

export const DEFAULT_THRESHOLDS = Object.freeze({
  mode_begin_ms: { maxRegressionRatio: 0.2 },
  execution_ms: { maxRegressionRatio: 0.15 },
  working_set_bytes: { maxRegressionRatio: 0.1 },
})

export function evaluatePerformanceGate(results, options = {}) {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...(options.thresholds ?? {}) }
  const noiseBand = Math.max(0, Number(options.noiseBand ?? 0.03))
  const rows = []
  for (const result of Array.isArray(results) ? results : []) {
    const threshold = thresholds[result.metric]
    if (!threshold) { rows.push({ metric: result.metric, status: 'fail', code: 'unregistered-metric' }); continue }
    if (!Number.isFinite(result.baseline) || result.baseline <= 0) {
      rows.push({ metric: result.metric, status: 'fail', code: 'missing-baseline' })
      continue
    }
    if (!Number.isFinite(result.current)) {
      rows.push({ metric: result.metric, status: 'fail', code: 'missing-current' })
      continue
    }
    const ratio = (result.current - result.baseline) / result.baseline
    if (ratio <= noiseBand) rows.push({ metric: result.metric, status: 'pass', ratio })
    else if (ratio <= threshold.maxRegressionRatio) rows.push({ metric: result.metric, status: 'pass', ratio, note: 'within-budget' })
    else rows.push({ metric: result.metric, status: 'fail', code: 'regression', ratio })
  }
  const failed = rows.filter(row => row.status === 'fail')
  return { pass: failed.length === 0, rows, failed: failed.map(row => row.metric) }
}
