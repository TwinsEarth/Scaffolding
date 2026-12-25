/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.5.0 memory metric dictionary. All values are bytes; display is GiB only,
// and copy that promises "releasing physical memory" is rejected outright.

export const MEMORY_UNIT = 'bytes'
export const MEMORY_FIELDS = ['workingSetBytes', 'privateBytes', 'commitBytes', 'pageFileBytes', 'osReserveBytes']
export const FORBIDDEN_MEMORY_PHRASES = ['释放物理内存', '释放内存', 'free ram', 'freed ram', 'release physical memory']

export function createMemorySnapshot(values = {}) {
  const metrics = {}
  const unknown = []
  for (const field of MEMORY_FIELDS) {
    const raw = values[field]
    // Number(null) is 0; an absent query must stay unknown, never become a
    // measured zero. Only finite, non-negative numbers are accepted.
    if (raw === null || raw === undefined || raw === '') {
      metrics[field] = null
      unknown.push(field)
      continue
    }
    const value = Number(raw)
    if (!Number.isFinite(value) || value < 0) {
      metrics[field] = null
      unknown.push(field)
    } else {
      metrics[field] = Math.round(value)
    }
  }
  return { unit: MEMORY_UNIT, metrics, unknown, complete: unknown.length === 0 }
}

export function formatGiB(bytes) {
  if (bytes === null || bytes === undefined) return 'unknown'
  if (!Number.isFinite(Number(bytes)) || Number(bytes) < 0) return 'unknown'
  return `${(Number(bytes) / (1024 ** 3)).toFixed(1)} GiB`
}

export function scanMemoryCopy(text) {
  const source = String(text ?? '').toLowerCase()
  const violations = []
  for (const phrase of FORBIDDEN_MEMORY_PHRASES) {
    const index = source.indexOf(phrase.toLowerCase())
    if (index >= 0) violations.push({ phrase, index })
  }
  return { ok: violations.length === 0, violations }
}

export function assertMemoryCopy(text) {
  const result = scanMemoryCopy(text)
  if (!result.ok) throw /* plain-error: client-mode process control reports this string at its runtime/UI boundary; the desktop renderer does not bundle HarnessError. */ new Error(`misleading memory copy: ${result.violations.map(item => item.phrase).join(', ')}`)
  return true
}
