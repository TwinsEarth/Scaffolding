/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-return -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/restrict-plus-operands -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.7.6 soak summary. A rising working set is a trend that needs review, not
// a proven leak.

function slope(points) {
  const n = points.length
  const meanX = points.reduce((sum, point) => sum + point.x, 0) / n
  const meanY = points.reduce((sum, point) => sum + point.y, 0) / n
  let numerator = 0
  let denominator = 0
  for (const point of points) {
    numerator += (point.x - meanX) * (point.y - meanY)
    denominator += (point.x - meanX) ** 2
  }
  return denominator === 0 ? 0 : numerator / denominator
}

export function analyzeSoak(samples, options = {}) {
  const minSamples = Math.max(3, Number(options.minSamples ?? 10))
  const minDurationMs = Math.max(60_000, Number(options.minDurationMs ?? 30 * 60_000))
  const thresholdBytesPerHour = Number(options.thresholdBytesPerHour ?? 32 * 1024 * 1024)
  const series = (Array.isArray(samples) ? samples : [])
    .map(sample => ({ at: Number(sample.at), bytes: Number(sample.workingSetBytes) }))
    .filter(sample => Number.isFinite(sample.at) && Number.isFinite(sample.bytes))
  if (series.length < minSamples) return { ok: false, code: 'insufficient-samples', count: series.length, minSamples }
  const duration = series[series.length - 1].at - series[0].at
  if (duration < minDurationMs) return { ok: false, code: 'insufficient-duration', durationMs: duration, minDurationMs }
  const points = series.map(sample => ({ x: (sample.at - series[0].at) / 3_600_000, y: sample.bytes }))
  const bytesPerHour = slope(points)
  const first = series[0].bytes
  const last = series[series.length - 1].bytes
  return {
    ok: true,
    samples: series.length,
    durationMs: duration,
    bytesPerHour,
    growthRatio: first > 0 ? (last - first) / first : null,
    verdict: bytesPerHour > thresholdBytesPerHour ? 'growth-trend-requires-review' : 'stable',
    leakProven: false,
  }
}

export function renderSoak(result) {
  if (!result.ok) return `浸泡结论不可用：${result.code}`
  return `${result.verdict}（${result.samples} 个样本，趋势 ${(result.bytesPerHour / (1024 * 1024)).toFixed(1)} MiB/小时；不据此判定内存泄漏）`
}
