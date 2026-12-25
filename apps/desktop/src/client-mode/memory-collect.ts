/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.5.1 memory collector. A failed query becomes `null` (unknown); it is
// never coerced to 0 and never enters a budget calculation.

import { createMemorySnapshot } from './memory-metrics.ts'

export async function collectMemory(options = {}) {
  const { readSystem, readProcesses, now = Date.now } = options
  const failures = []
  let system = createMemorySnapshot({})
  let processes = []

  try {
    const raw = await readSystem?.()
    system = createMemorySnapshot(raw ?? {})
    if (!system.complete) failures.push({ scope: 'system', unknown: system.unknown })
  } catch (error) {
    failures.push({ scope: 'system', code: 'query-failed', detail: String(error?.message ?? error) })
  }

  try {
    const rows = await readProcesses?.()
    processes = (Array.isArray(rows) ? rows : []).map(row => ({
      pid: Number(row.pid),
      image: String(row.image ?? ''),
      ...createMemorySnapshot(row).metrics,
    }))
  } catch (error) {
    failures.push({ scope: 'processes', code: 'query-failed', detail: String(error?.message ?? error) })
  }

  return { ok: failures.length === 0, at: now(), system, processes, failures }
}

export function reconcileWithReference(sample, reference, tolerance = 0.05) {
  const fields = ['workingSetBytes', 'commitBytes', 'pageFileBytes']
  const mismatches = []
  for (const field of fields) {
    const a = sample?.metrics?.[field]
    const b = reference?.[field]
    if (a === null || b === undefined || b === null) continue
    const delta = Math.abs(a - b)
    const base = Math.max(1, Math.abs(b))
    if (delta / base > tolerance) mismatches.push({ field, sample: a, reference: b, delta })
  }
  return { ok: mismatches.length === 0, mismatches }
}

/** Unknown values are removed from budget math instead of counted as zero. */
export function budgetInputs(system) {
  const values = system?.metrics ?? {}
  const usable = {}
  for (const field of ['commitBytes', 'pageFileBytes', 'osReserveBytes']) {
    usable[field] = Number.isFinite(values[field]) ? values[field] : null
  }
  return usable
}
