/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/restrict-plus-operands -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.7.5 before/after comparison. A percentage only appears when a baseline,
// the same machine key and enough repeats exist; otherwise the comparison is
// reported as unavailable.

export function median(values) {
  const numbers = (Array.isArray(values) ? values : []).map(Number).filter(value => Number.isFinite(value)).sort((a, b) => a - b)
  if (numbers.length === 0) return null
  const middle = Math.floor(numbers.length / 2)
  return numbers.length % 2 === 0 ? (numbers[middle - 1] + numbers[middle]) / 2 : numbers[middle]
}

export function compareRuns(before, after, options = {}) {
  const requiredRepeats = Math.max(1, Number(options.requiredRepeats ?? 3))
  const noiseBand = Math.max(0, Number(options.noiseBand ?? 0.05))
  if (!Array.isArray(before) || before.length === 0) return { ok: false, code: 'no-baseline' }
  if (!Array.isArray(after) || after.length === 0) return { ok: false, code: 'no-current-samples' }
  if (before.length < requiredRepeats || after.length < requiredRepeats) {
    return { ok: false, code: 'insufficient-repeats', before: before.length, after: after.length, requiredRepeats }
  }
  if (options.beforeMachine && options.afterMachine && options.beforeMachine !== options.afterMachine) {
    return { ok: false, code: 'machine-mismatch', before: options.beforeMachine, after: options.afterMachine }
  }
  const beforeMedian = median(before)
  const afterMedian = median(after)
  if (beforeMedian === null || afterMedian === null) return { ok: false, code: 'invalid-samples' }
  const delta = afterMedian - beforeMedian
  const ratio = beforeMedian === 0 ? null : delta / beforeMedian
  const withinNoise = ratio === null ? delta === 0 : Math.abs(ratio) <= noiseBand
  let verdict: 'within-noise' | 'slower' | 'faster' = 'faster'
  if (withinNoise) verdict = 'within-noise'
  else if (delta > 0) verdict = 'slower'
  return {
    ok: true,
    beforeMedian,
    afterMedian,
    delta,
    ratio,
    withinNoise,
    verdict,
  }
}
