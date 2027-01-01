/**
 * `ctx.platformOps` — platform operations service for macOS and Linux release
 * preflight, codesign/AppImage verification, update channel policy (no Windows Beta),
 * crash/performance observability budgets, and hash-chained audit recording.
 *
 * @module @deepseek-ai/dsh-platform-ops/service
 */

import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { HashChainAuditLog, type AuditEntry } from '@deepseek-ai/dsh-extension-trust'
import z from '@deepseek-ai/schemastery'
import {
  evaluateObservabilityBudgets,
  PerformanceTracker,
  readCrashReportsFromDirectory,
  summarizeCrashReports,
} from './observability.ts'
import { evaluateReleasePlan } from './release-gate.ts'
import { verifyAppImageFile, verifyMacOSAppBundle } from './signature.ts'
import type {
  AppImageVerification,
  CrashSummary,
  EvaluateObservabilityOptions,
  MacosSignatureVerification,
  ObservabilityBudget,
  ObservabilityBudgetReport,
  PerfStats,
  PlatformOpsConfig,
  ReleasePlanDecision,
  ReleasePlanInput,
  VerifyAppImageOptions,
  VerifyMacOSBundleOptions,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    platformOps: PlatformOpsService
  }
}

/**
 * `ctx.platformOps` service. Never auto-mounted into base profiles; opt-in only.
 */
export class PlatformOpsService extends Service {
  /** Schemastery configuration schema for `platformOps`. */
  static Config: z<PlatformOpsConfig> = z.object({
    dataDir: z.string().default(''),
    maxPerfSamples: z.number().default(1000),
    requireNotarizedForStableMac: z.boolean().default(true),
  })

  private readonly auditLog: HashChainAuditLog
  private readonly tracker: PerformanceTracker
  private readonly requireNotarizedForStableMac: boolean

  /**
   * Construct and mount `ctx.platformOps`.
   * @param ctx - Cordis context.
   * @param config - validated configuration.
   */
  constructor(ctx: Context, config: PlatformOpsConfig) {
    super(ctx, 'platformOps')
    const dataDir = config.dataDir !== '' ? resolve(config.dataDir) : resolve(process.cwd(), '.scaffold', 'platform-ops')
    mkdirSync(dataDir, { recursive: true })
    this.auditLog = new HashChainAuditLog(join(dataDir, 'audit.jsonl'))
    this.tracker = new PerformanceTracker(config.maxPerfSamples)
    this.requireNotarizedForStableMac = config.requireNotarizedForStableMac
  }

  /**
   * Evaluate one release plan against channel, Windows-Beta ban, digest, signature
   * and observability gates; records the decision to the audit log.
   * @param input - release metadata and evidence.
   * @returns preflight decision.
   */
  evaluateReleasePlan(input: ReleasePlanInput): ReleasePlanDecision {
    const decision = evaluateReleasePlan(input, { requireNotarizedForStableMac: this.requireNotarizedForStableMac })
    this.auditLog.append(
      'platform.release.preflight',
      'ctx.platformOps',
      decision.allowed ? 'Release preflight passed' : 'Release preflight blocked',
      {
        tagName: input.tagName,
        channel: input.channel,
        targetPlatform: input.targetPlatform,
        allowed: decision.allowed,
        violationCodes: decision.violations.map(item => item.code),
      },
    )
    return decision
  }

  /**
   * Verify a macOS app bundle or DMG on a macOS host (fail-closed `checked: false` elsewhere).
   * @param artifactPath - `.app` or `.dmg` path.
   * @param options - Gatekeeper and notarization preferences.
   * @returns signature verification facts (also recorded to the audit log).
   */
  verifyMacOSBundle(artifactPath: string, options: VerifyMacOSBundleOptions = {}): MacosSignatureVerification {
    const result = verifyMacOSAppBundle(artifactPath, options)
    this.auditLog.append('platform.macos.signature', 'ctx.platformOps', 'macOS signature verification executed', {
      checked: result.checked,
      signatureValid: result.signatureValid,
      gatekeeperAccepted: result.gatekeeperAccepted,
      notarized: result.notarized,
    })
    return result
  }

  /**
   * Verify a Linux AppImage on disk (ELF header, AppImage magic, SHA-256 and mode).
   * @param filePath - AppImage path.
   * @param options - expected digest and executable-bit policy.
   * @returns verification result (also recorded to the audit log).
   */
  async verifyLinuxAppImage(filePath: string, options: VerifyAppImageOptions = {}): Promise<AppImageVerification> {
    const result = await verifyAppImageFile(filePath, options)
    this.auditLog.append('platform.linux.appimage', 'ctx.platformOps', 'Linux AppImage verification executed', {
      ok: result.ok,
      sha256: result.sha256,
      elfHeader: result.elfHeader,
      appImageMagic: result.appImageMagic,
    })
    return result
  }

  /**
   * Record one performance latency sample.
   * @param metric - metric name (for example `app.startup` or `turn.duration`).
   * @param durationMs - duration in milliseconds.
   */
  recordPerformance(metric: string, durationMs: number): void {
    this.tracker.record(metric, durationMs)
  }

  /**
   * Read percentile statistics for one metric or all metrics.
   * @param metric - optional metric name; omitted returns all metrics.
   * @returns performance statistics.
   */
  performanceStats(metric?: string): readonly PerfStats[] {
    return metric === undefined ? this.tracker.allStats() : [this.tracker.stats(metric)]
  }

  /**
   * Aggregate raw `crash-*.log` report contents.
   * @param texts - raw crash report texts.
   * @returns aggregated crash summary.
   */
  summarizeCrashes(texts: readonly string[]): CrashSummary {
    return summarizeCrashReports(texts)
  }

  /**
   * Evaluate observability budgets from crash texts, a crash directory and current
   * performance samples, then record the report to the audit log.
   * @param budgets - crash rate and latency budgets.
   * @param options - crash sources and session denominator.
   * @returns budget report.
   */
  async evaluateObservability(
    budgets: ObservabilityBudget,
    options: EvaluateObservabilityOptions = {},
  ): Promise<ObservabilityBudgetReport> {
    const texts: string[] = [...(options.crashTexts ?? [])]
    if (options.crashDirectory !== undefined) {
      const fromDir = await readCrashReportsFromDirectory(options.crashDirectory)
      texts.push(...fromDir)
    }
    const report = evaluateObservabilityBudgets(summarizeCrashReports(texts), this.tracker.allStats(), budgets, options.sessions)
    this.auditLog.append('platform.observability.budget', 'ctx.platformOps', 'Observability budget evaluation executed', {
      ok: report.ok,
      crashTotal: report.crashSummary.total,
      crashRate: report.crashRate,
      violationCodes: report.violations.map(item => item.code),
    })
    return report
  }

  /**
   * List audit entries written by this service.
   * @returns audit log entries.
   */
  auditEntries(): AuditEntry[] {
    return [...this.auditLog.list()]
  }

  /**
   * Verify integrity of the service's hash-chained audit log.
   * @returns chain verification result.
   */
  verifyAuditChain(): { readonly ok: boolean; readonly length: number; readonly firstBadSeq: number | null } {
    return this.auditLog.verify()
  }
}
