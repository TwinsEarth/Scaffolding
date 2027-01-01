/**
 * Crash and performance observability: parses the exact `crash-*.log` format written
 * by `apps/desktop/src/crash-report.ts`, aggregates signatures, tracks bounded
 * performance latency samples with nearest-rank percentiles, and evaluates release
 * observability budgets (fail-closed when a budgeted metric is missing).
 *
 * @module @deepseek-ai/dsh-platform-ops/observability
 */

import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  PlatformOpsError,
  type CrashSignatureCount,
  type CrashSummary,
  type ObservabilityBudget,
  type ObservabilityBudgetReport,
  type PerfStats,
  type ReleaseGateViolation,
} from './types.ts'

const CRASH_FILE_NAME = /^crash-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-(?:host|web-boot|renderer|main)\.log$/u
const CRASH_SOURCES: ReadonlySet<string> = new Set(['host', 'web-boot', 'renderer', 'main'])
const CRASH_PHASES: ReadonlySet<string> = new Set(['startup', 'running'])

/** One parsed crash report. */
export interface ParsedCrashReport {
  /** Crash source (`host`, `web-boot`, `renderer`, `main`). */
  readonly source: string
  /** Crash phase (`startup` or `running`). */
  readonly phase: string
  /** Application version string. */
  readonly version: string
  /** Stable normalized signature hash (12 hex chars). */
  readonly signature: string
  /** Truncated first error line. */
  readonly sample: string
}

function normalizeErrorText(text: string): string {
  return text
    .replace(/0x[0-9a-f]+/giu, '0xADDR')
    .replace(/\b\d+\b/gu, 'N')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 300)
}

/**
 * Parse one Desktop crash report produced by `renderCrashReport`.
 * @param text - raw `crash-*.log` contents.
 * @returns structured report, or `undefined` when header/section markers are invalid.
 */
export function parseCrashReport(text: string): ParsedCrashReport | undefined {
  const timeMatch = /^time: (\S.+)$/mu.exec(text)
  const sourceMatch = /^source: (\S+)\s*$/mu.exec(text)
  const phaseMatch = /^phase: (\S+)\s*$/mu.exec(text)
  const appMatch = /^app: (\S+) (\S+)\s*$/mu.exec(text)
  if (timeMatch === null || sourceMatch === null || phaseMatch === null || appMatch === null) return undefined
  const source = sourceMatch[1]
  const phase = phaseMatch[1]
  const version = appMatch[2]
  if (source === undefined || phase === undefined || version === undefined) return undefined
  if (!CRASH_SOURCES.has(source) || !CRASH_PHASES.has(phase)) return undefined

  const marker = '\n--- error ---\n'
  const markerIndex = text.indexOf(marker)
  if (markerIndex < 0) return undefined
  const afterMarker = text.slice(markerIndex + marker.length)
  const nextSection = afterMarker.indexOf('\n--- ')
  const errorBody = (nextSection >= 0 ? afterMarker.slice(0, nextSection) : afterMarker).trim()
  if (errorBody === '') return undefined

  const firstLine = errorBody.split('\n').find(line => line.trim() !== '') ?? errorBody
  const sample = firstLine.trim().slice(0, 160)
  const normalized = normalizeErrorText(errorBody.split('\n').slice(0, 2).join(' '))
  const signature = createHash('sha256').update(normalized).digest('hex').slice(0, 12)
  return { source, phase, version, signature, sample }
}

/**
 * Aggregate multiple raw crash reports.
 * @param texts - raw report contents.
 * @returns aggregated counts and top 10 signatures.
 */
export function summarizeCrashReports(texts: readonly string[]): CrashSummary {
  const bySource = new Map<string, number>()
  const byPhase = new Map<string, number>()
  const byVersion = new Map<string, number>()
  const bySignature = new Map<string, CrashSignatureCount>()
  let total = 0

  for (const text of texts) {
    const report = parseCrashReport(text)
    if (report === undefined) continue
    total += 1
    bySource.set(report.source, (bySource.get(report.source) ?? 0) + 1)
    byPhase.set(report.phase, (byPhase.get(report.phase) ?? 0) + 1)
    byVersion.set(report.version, (byVersion.get(report.version) ?? 0) + 1)
    const prev = bySignature.get(report.signature)
    if (prev === undefined) {
      bySignature.set(report.signature, { signature: report.signature, count: 1, sample: report.sample })
    } else {
      bySignature.set(report.signature, { signature: prev.signature, count: prev.count + 1, sample: prev.sample })
    }
  }

  const topSignatures = [...bySignature.values()]
    .sort((a, b) => (b.count - a.count) || a.signature.localeCompare(b.signature))
    .slice(0, 10)

  return {
    total,
    bySource: Object.fromEntries(bySource),
    byPhase: Object.fromEntries(byPhase),
    byVersion: Object.fromEntries(byVersion),
    topSignatures,
  }
}

/**
 * Read `crash-*.log` files from a directory (up to the newest 500 matching reports).
 * A missing directory yields an empty list.
 * @param directory - crash report directory.
 * @returns raw file contents.
 */
export async function readCrashReportsFromDirectory(directory: string): Promise<readonly string[]> {
  let names: string[]
  try {
    names = await readdir(directory)
  } catch {
    return []
  }
  const matched = names.filter(name => CRASH_FILE_NAME.test(name)).sort().slice(-500)
  const texts: string[] = []
  for (const name of matched) {
    try {
      texts.push(await readFile(join(directory, name), 'utf8'))
    } catch (_unreadableReport) {
      // Unreadable individual report is skipped; budget evaluation still sees the rest.
    }
  }
  return texts
}

function nearestRank(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0
  const index = Math.max(0, Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1))
  return sorted[index] ?? 0
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

/** Bounded per-metric performance sample tracker (in-memory ring buffers). */
export class PerformanceTracker {
  private readonly maxSamples: number
  private readonly samples = new Map<string, number[]>()

  /**
   * Construct a tracker.
   * @param maxSamples - retained samples per metric (must be positive integer).
   */
  constructor(maxSamples: number = 1000) {
    if (!Number.isInteger(maxSamples) || maxSamples <= 0) {
      throw new PlatformOpsError('maxPerfSamples must be a positive integer', 'INVALID_OBSERVABILITY_INPUT')
    }
    this.maxSamples = maxSamples
  }

  /**
   * Record one latency sample in milliseconds.
   * @param metric - metric name (non-empty).
   * @param durationMs - finite non-negative duration in ms.
   */
  record(metric: string, durationMs: number): void {
    if (metric.trim() === '' || !Number.isFinite(durationMs) || durationMs < 0) {
      throw new PlatformOpsError('performance sample requires non-empty metric and finite durationMs >= 0', 'INVALID_OBSERVABILITY_INPUT')
    }
    const list = this.samples.get(metric) ?? []
    list.push(durationMs)
    while (list.length > this.maxSamples) list.shift()
    this.samples.set(metric, list)
  }

  /**
   * Compute percentile statistics for one metric (`count: 0` and zeros when absent).
   * @param metric - metric name.
   * @returns statistics for the metric.
   */
  stats(metric: string): PerfStats {
    const values = [...(this.samples.get(metric) ?? [])].sort((a, b) => a - b)
    const sum = values.reduce((acc, value) => acc + value, 0)
    return {
      metric,
      count: values.length,
      meanMs: values.length === 0 ? 0 : round3(sum / values.length),
      p50Ms: nearestRank(values, 0.5),
      p95Ms: nearestRank(values, 0.95),
      p99Ms: nearestRank(values, 0.99),
      maxMs: values[values.length - 1] ?? 0,
    }
  }

  /**
   * Compute statistics for all recorded metrics in alphabetical order.
   * @returns all metric statistics.
   */
  allStats(): readonly PerfStats[] {
    return [...this.samples.keys()].sort().map(metric => this.stats(metric))
  }
}

/**
 * Evaluate crash rate and latency budgets against aggregated telemetry.
 * Setting a latency budget without any samples for that metric fails closed.
 * @param crashes - aggregated crash summary.
 * @param perfStats - performance statistics.
 * @param budgets - budgets to enforce.
 * @param sessions - optional completed session denominator for crash rate.
 * @returns budget report (`ok: true` only when all configured budgets pass).
 */
export function evaluateObservabilityBudgets(
  crashes: CrashSummary,
  perfStats: readonly PerfStats[],
  budgets: ObservabilityBudget,
  sessions?: number,
): ObservabilityBudgetReport {
  const violations: ReleaseGateViolation[] = []
  let crashRate = 0
  if (sessions !== undefined) {
    if (!Number.isFinite(sessions) || sessions < 0) {
      violations.push({ code: 'SESSIONS_COUNT_INVALID', message: 'sessions must be a non-negative number' })
      crashRate = 1
    } else {
      if (sessions === 0) crashRate = crashes.total > 0 ? 1 : 0
      else crashRate = crashes.total / sessions
    }
  } else if (crashes.total > 0) {
    crashRate = 1
  }

  if (budgets.maxCrashRate !== undefined && crashRate > budgets.maxCrashRate) {
    violations.push({
      code: 'CRASH_RATE_BUDGET_EXCEEDED',
      message: `crash rate ${String(crashRate)} exceeds ${String(budgets.maxCrashRate)}`,
    })
  }

  if (budgets.maxStartupP95Ms !== undefined) {
    const metric = budgets.startupMetric ?? 'app.startup'
    const stat = perfStats.find(item => item.metric === metric)
    if (stat === undefined || stat.count === 0) {
      violations.push({ code: 'STARTUP_METRIC_MISSING', message: `no samples recorded for startup metric ${metric}` })
    } else if (stat.p95Ms > budgets.maxStartupP95Ms) {
      violations.push({
        code: 'STARTUP_P95_BUDGET_EXCEEDED',
        message: `${metric} p95 ${String(stat.p95Ms)}ms exceeds ${String(budgets.maxStartupP95Ms)}ms`,
      })
    }
  }

  if (budgets.maxOperationP95Ms !== undefined) {
    const metric = budgets.operationMetric ?? 'turn.duration'
    const stat = perfStats.find(item => item.metric === metric)
    if (stat === undefined || stat.count === 0) {
      violations.push({ code: 'OPERATION_METRIC_MISSING', message: `no samples recorded for operation metric ${metric}` })
    } else if (stat.p95Ms > budgets.maxOperationP95Ms) {
      violations.push({
        code: 'OPERATION_P95_BUDGET_EXCEEDED',
        message: `${metric} p95 ${String(stat.p95Ms)}ms exceeds ${String(budgets.maxOperationP95Ms)}ms`,
      })
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    crashSummary: crashes,
    perfStats,
    crashRate,
    ...(sessions === undefined ? {} : { sessions }),
  }
}
