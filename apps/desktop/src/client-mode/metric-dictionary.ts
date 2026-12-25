/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.7.0 metric dictionary. Metrics that are not registered are rejected so a
// dashboard can never invent a number.

export const METRIC_DEFINITIONS = Object.freeze({
  mode_begin_ms: { unit: 'ms', kind: 'duration', labels: ['mode'] },
  queue_depth: { unit: 'count', kind: 'gauge', labels: [] },
  execution_ms: { unit: 'ms', kind: 'duration', labels: ['mode', 'result'] },
  journal_entries: { unit: 'count', kind: 'gauge', labels: [] },
  freeze_restore_ratio: { unit: 'ratio', kind: 'gauge', labels: [] },
  working_set_bytes: { unit: 'bytes', kind: 'gauge', labels: ['pid'] },
  commit_bytes: { unit: 'bytes', kind: 'gauge', labels: [] },
  page_faults: { unit: 'count', kind: 'counter', labels: ['pid'] },
})

export function validateMetricSample(sample = {}) {
  const def = METRIC_DEFINITIONS[sample.name]
  if (!def) return { ok: false, code: 'unregistered-metric', name: sample.name ?? null }
  if (typeof sample.value !== 'number' || !Number.isFinite(sample.value)) {
    return { ok: false, code: 'invalid-value', name: sample.name }
  }
  if (def.kind !== 'counter' && sample.value < 0) return { ok: false, code: 'negative-value', name: sample.name }
  const labels = sample.labels ?? {}
  const unknown = Object.keys(labels).filter(key => !def.labels.includes(key))
  if (unknown.length > 0) return { ok: false, code: 'unknown-label', fields: unknown }
  const missing = def.labels.filter(key => labels[key] === undefined)
  if (missing.length > 0) return { ok: false, code: 'missing-label', fields: missing }
  return { ok: true, name: sample.name, unit: def.unit }
}

export function describeMetricDictionary() {
  return Object.entries(METRIC_DEFINITIONS).map(([name, def]) => `${name} (${def.unit}, ${def.kind})`).join('\n')
}
