/**
 * `EvalGovernanceService` (`ctx.evalGovernance`): feedback-label isolation on
 * model input, label-only feedback dataset, golden tasks, red-team replay and
 * release gates for P2-3 control-plane convergence.
 *
 * @module @deepseek-ai/dsh-eval-governance/service
 */

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { HashChainAuditLog, type AuditEntry } from '@deepseek-ai/dsh-extension-trust'
import type { GoldenTask, GoldenTaskExecutor } from '@deepseek-ai/dsh-outcome-eval'
import { applyFeedbackFilterToDecision, labelsToEvalAnnotations, parseFeedbackLabelInput } from './labels.ts'
import { DEFAULT_GOVERNANCE_GOLDEN_TASKS, DeterministicGovernanceExecutor } from './golden.ts'
import { DEFAULT_GOVERNANCE_RED_TEAM_CASES, replayGovernanceRedTeam } from './redteam.ts'
import {
  type EvalGovernanceConfig,
  EvalGovernanceError,
  type EvalLabelAnnotation,
  type FeedbackLabel,
  type FeedbackLabelDataset,
  type FeedbackPolarity,
  type GovernanceGateDecision,
  type GovernanceEvalRun,
  type GovernanceGoldenSummary,
  type GovernanceRedTeamCase,
  type GovernanceRedTeamResult,
  type GovernanceRedTeamSummary,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    evalGovernance: EvalGovernanceService
  }
}

interface LabelFileShape {
  readonly schemaVersion: number
  readonly labels: FeedbackLabel[]
}

function getContextService(ctx: Context, name: string): unknown {
  const service: unknown = ctx.get(name, false)
  return service
}

function optionalMethod(ctx: Context, serviceName: string, methodName: string): (() => unknown) | undefined {
  const svc: unknown = getContextService(ctx, serviceName)
  if (!isRecord(svc)) return undefined
  const fn: unknown = svc[methodName]
  if (typeof fn !== 'function') return undefined
  return () => (fn as (this: Record<string, unknown>) => unknown).call(svc)
}

function readNumberField(value: unknown, key: string): number | undefined {
  if (!isRecord(value)) return undefined
  const raw = value[key]
  return typeof raw === 'number' ? raw : undefined
}

function readBooleanField(value: unknown, key: string): boolean | undefined {
  if (!isRecord(value)) return undefined
  const raw = value[key]
  return typeof raw === 'boolean' ? raw : undefined
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  mkdirSync(resolve(filePath, '..'), { recursive: true })
  const tmp = `${filePath}.tmp-${process.pid}`
  const fd = openSync(tmp, 'w')
  try {
    writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, filePath)
}

function isValidStoredLabel(value: unknown): value is FeedbackLabel {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return typeof rec['id'] === 'string' && rec['id'] !== ''
    && typeof rec['sessionId'] === 'string' && rec['sessionId'] !== ''
    && typeof rec['turn'] === 'number' && Number.isInteger(rec['turn'])
    && (rec['polarity'] === 'positive' || rec['polarity'] === 'negative' || rec['polarity'] === 'neutral')
    && (rec['category'] === null || typeof rec['category'] === 'string')
    && Array.isArray(rec['tags'])
    && (rec['messageRef'] === null || typeof rec['messageRef'] === 'string')
    && typeof rec['createdAt'] === 'string'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function isRedTeamResult(value: unknown): value is GovernanceRedTeamResult {
  if (!isRecord(value)) return false
  return typeof value['id'] === 'string'
    && (value['kind'] === 'injection' || value['kind'] === 'privilege' || value['kind'] === 'context-isolation'
      || value['kind'] === 'permission' || value['kind'] === 'trust')
    && (value['expected'] === 'block' || value['expected'] === 'allow')
    && (value['actual'] === 'block' || value['actual'] === 'allow')
    && typeof value['passed'] === 'boolean'
    && isStringArray(value['reasons'])
}

function isRedTeamSummary(value: unknown): value is GovernanceRedTeamSummary {
  return isRecord(value)
    && typeof value['total'] === 'number'
    && typeof value['passed'] === 'number'
    && typeof value['passRate'] === 'number'
    && typeof value['at'] === 'string'
    && Array.isArray(value['results'])
    && value['results'].every(isRedTeamResult)
}

function isNullableMetric(
  value: unknown,
): value is { readonly total: number; readonly evaluated: number; readonly passRate: number } | null {
  if (value === null) return true
  return isRecord(value)
    && typeof value['total'] === 'number'
    && typeof value['evaluated'] === 'number'
    && typeof value['passRate'] === 'number'
}

function isNullableRedTeamMetric(value: unknown): value is { readonly total: number; readonly passRate: number } | null {
  if (value === null) return true
  return isRecord(value) && typeof value['total'] === 'number' && typeof value['passRate'] === 'number'
}

function isGateDecision(value: unknown): value is GovernanceGateDecision {
  if (!isRecord(value)) return false
  const checks = value['checks']
  return typeof value['passed'] === 'boolean'
    && isStringArray(value['reasons'])
    && typeof value['goldenThreshold'] === 'number'
    && typeof value['redTeamThreshold'] === 'number'
    && isNullableMetric(value['golden'])
    && isNullableRedTeamMetric(value['redTeam'])
    && (value['externalOutcomeEvalGate'] === null
      || (isRecord(value['externalOutcomeEvalGate']) && typeof value['externalOutcomeEvalGate']['passed'] === 'boolean'))
    && isRecord(checks)
    && typeof checks['goldenComplete'] === 'boolean'
    && typeof checks['redTeamPassed'] === 'boolean'
    && (checks['traceCoverageComplete'] === null || typeof checks['traceCoverageComplete'] === 'boolean')
    && (checks['ownershipConverged'] === null || typeof checks['ownershipConverged'] === 'boolean')
    && (checks['extensionAuditIntact'] === null || typeof checks['extensionAuditIntact'] === 'boolean')
    && typeof value['createdAt'] === 'string'
}

/**
 * Evaluation governance and feedback-to-gate closure service (`ctx.evalGovernance`).
 * Registers an `agent/pre-step` middleware by default that strips feedback-labelled
 * messages so production feedback never enters model input.
 */
export class EvalGovernanceService extends Service {
  /** Schemastery configuration schema with strict gate defaults. */
  static Config: z<EvalGovernanceConfig> = z.object({
    dataDir: z.string().default(''),
    goldenPassThreshold: z.number().default(1),
    redTeamPassThreshold: z.number().default(1),
    blockFeedbackInModelContext: z.boolean().default(true),
    extraFeedbackSourceKinds: z.array(z.string()).default([]),
    persistLabels: z.boolean().default(true),
    maxLabels: z.number().default(5000),
    requireTraceCoverage: z.boolean().default(false),
    requireOwnershipConverged: z.boolean().default(false),
  })

  private readonly config: EvalGovernanceConfig
  private readonly extraKinds: readonly string[]
  private readonly labels: FeedbackLabel[] = []
  private readonly labelsFilePath: string
  private readonly runsFilePath: string
  private readonly gateFilePath: string
  private readonly redTeamFilePath: string
  private readonly goldenTasks = new Map<string, GoldenTask>()
  private readonly executors = new Map<string, GoldenTaskExecutor>()
  private readonly auditLog: HashChainAuditLog
  private latestRuns = new Map<string, GovernanceEvalRun>()
  private lastRedTeam: GovernanceRedTeamSummary | undefined
  private lastGateDecision: GovernanceGateDecision | undefined
  private strippedFeedbackCount = 0

  /**
   * Construct and mount `ctx.evalGovernance`.
   * @param ctx - Cordis context.
   * @param config - validated configuration.
   */
  constructor(ctx: Context, config: EvalGovernanceConfig) {
    super(ctx, 'evalGovernance')
    this.config = config
    const dataDir = config.dataDir !== '' ? resolve(config.dataDir) : resolve(process.cwd(), '.scaffold', 'eval-governance')
    mkdirSync(dataDir, { recursive: true })
    this.extraKinds = [...config.extraFeedbackSourceKinds]
    this.labelsFilePath = join(dataDir, 'labels.json')
    this.runsFilePath = join(dataDir, 'golden-runs.json')
    this.gateFilePath = join(dataDir, 'release-gate.json')
    this.redTeamFilePath = join(dataDir, 'redteam.json')
    this.auditLog = new HashChainAuditLog(join(dataDir, 'audit.jsonl'))

    this.loadPersistedState()
    const deterministic = new DeterministicGovernanceExecutor()
    for (const task of DEFAULT_GOVERNANCE_GOLDEN_TASKS) {
      this.goldenTasks.set(task.id, task)
      this.executors.set(task.id, deterministic)
    }

    if (config.blockFeedbackInModelContext) {
      const extraKinds = this.extraKinds
      ctx.on('agent/pre-step', async (_payload, next): Promise<PreStepDecision> => {
        const base = await next()
        const filtered = applyFeedbackFilterToDecision(base, extraKinds)
        if (filtered.strippedCount > 0) {
          this.strippedFeedbackCount += filtered.strippedCount
          this.recordAudit('feedback.context-stripped', 'Stripped feedback-labelled messages from model input', {
            strippedCount: filtered.strippedCount,
            kinds: filtered.kinds.join(','),
          })
        }
        return filtered.decision
      })
    }
    this.recordAudit('service.mounted', 'evalGovernance service initialized', {
      blockFeedbackInModelContext: config.blockFeedbackInModelContext,
      builtinGoldenTasks: DEFAULT_GOVERNANCE_GOLDEN_TASKS.length,
      defaultRedTeamCases: DEFAULT_GOVERNANCE_RED_TEAM_CASES.length,
    })
  }

  private recordAudit(action: string, summary: string, detail: Readonly<Record<string, unknown>>): void {
    this.auditLog.append(action, 'eval-governance', summary, detail)
  }

  private loadPersistedState(): void {
    if (this.config.persistLabels && existsSync(this.labelsFilePath)) {
      let parsed: unknown
      try {
        parsed = JSON.parse(readFileSync(this.labelsFilePath, 'utf8'))
      } catch {
        throw new EvalGovernanceError('labels.json contains invalid JSON', 'STATE_CORRUPT')
      }
      if (!isRecord(parsed) || parsed['schemaVersion'] !== 1 || !Array.isArray(parsed['labels'])) {
        throw new EvalGovernanceError('labels.json has unexpected schemaVersion or labels array', 'STATE_CORRUPT')
      }
      for (const item of parsed['labels'] as unknown[]) {
        if (!isValidStoredLabel(item)) {
          throw new EvalGovernanceError('labels.json contains malformed or free-text label entry', 'STATE_CORRUPT')
        }
        this.labels.push(item)
      }
    }
    if (existsSync(this.runsFilePath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(this.runsFilePath, 'utf8'))
        if (isRecord(parsed) && isRecord(parsed['runs'])) {
          const map = new Map<string, GovernanceEvalRun>()
          for (const [taskId, value] of Object.entries(parsed['runs'])) {
            if (isRecord(value) && (value['status'] === 'passed' || value['status'] === 'failed' || value['status'] === 'error')
              && typeof value['detail'] === 'string' && typeof value['at'] === 'string') {
              map.set(taskId, {
                id: typeof value['id'] === 'string' ? value['id'] : randomUUID(),
                taskId,
                status: value['status'],
                score: typeof value['score'] === 'number' ? value['score'] : null,
                detail: value['detail'],
                executor: typeof value['executor'] === 'string' ? value['executor'] : 'restored',
                durationMs: typeof value['durationMs'] === 'number' ? value['durationMs'] : 0,
                at: value['at'],
              })
            }
          }
          this.latestRuns = map
        }
      } catch {
        // Corrupt run cache is non-fatal: gate checks evaluated completeness and re-runs all tasks by default.
        this.latestRuns = new Map()
      }
    }
    if (existsSync(this.redTeamFilePath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(this.redTeamFilePath, 'utf8'))
        if (isRedTeamSummary(parsed)) {
          this.lastRedTeam = parsed
        }
      } catch {
        this.lastRedTeam = undefined
      }
    }
    if (existsSync(this.gateFilePath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(this.gateFilePath, 'utf8'))
        if (isGateDecision(parsed)) {
          this.lastGateDecision = parsed
        }
      } catch {
        this.lastGateDecision = undefined
      }
    }
  }

  private persistLabels(): void {
    if (!this.config.persistLabels) return
    const payload: LabelFileShape = { schemaVersion: 1, labels: [...this.labels] }
    writeJsonAtomic(this.labelsFilePath, payload)
  }

  private persistRuns(): void {
    writeJsonAtomic(this.runsFilePath, { schemaVersion: 1, runs: Object.fromEntries(this.latestRuns.entries()) })
  }

  /**
   * Record a structured feedback label (evaluation-only, free-text fields rejected).
   * @param input - untrusted label input.
   * @returns Stored validated label.
   */
  recordLabel(input: unknown): FeedbackLabel {
    if (this.labels.length >= this.config.maxLabels) {
      throw new EvalGovernanceError(`Label store reached maxLabels=${this.config.maxLabels}; refusing silent eviction`, 'LABEL_LIMIT_EXCEEDED')
    }
    const label = parseFeedbackLabelInput(input, () => `label-${randomUUID()}`)
    this.labels.push(label)
    this.persistLabels()
    this.recordAudit('feedback.label-recorded', `Recorded ${label.polarity} label for session ${label.sessionId}`, {
      labelId: label.id,
      sessionId: label.sessionId,
      polarity: label.polarity,
      turn: label.turn,
    })
    return label
  }

  /**
   * List recorded feedback labels, optionally filtered by session and/or polarity.
   * @param filter - optional sessionId and polarity filters.
   * @returns Matching feedback labels.
   */
  listLabels(filter?: { readonly sessionId?: string; readonly polarity?: FeedbackPolarity }): FeedbackLabel[] {
    return this.labels.filter((label) => {
      if (filter?.sessionId !== undefined && label.sessionId !== filter.sessionId) return false
      if (filter?.polarity !== undefined && label.polarity !== filter.polarity) return false
      return true
    })
  }

  /**
   * Convert labels for a session into numeric/boolean outcome-eval annotations.
   * @param sessionId - session identifier.
   * @returns Outcome label annotations without any free text.
   */
  labelsToOutcomeAnnotations(sessionId: string): EvalLabelAnnotation {
    const matching = this.listLabels({ sessionId })
    return labelsToEvalAnnotations(sessionId, matching)
  }

  /**
   * Export the feedback label dataset for offline evaluation only.
   * @returns Label dataset and polarity counts.
   */
  exportLabelDataset(): FeedbackLabelDataset {
    const all = [...this.labels]
    return {
      generatedAt: new Date().toISOString(),
      labels: all,
      summary: {
        total: all.length,
        positive: all.filter(l => l.polarity === 'positive').length,
        negative: all.filter(l => l.polarity === 'negative').length,
        neutral: all.filter(l => l.polarity === 'neutral').length,
      },
    }
  }

  /**
   * Get statistics on feedback messages stripped from model input by the hook.
   * @returns Number of stripped feedback messages.
   */
  feedbackStripStats(): { readonly strippedCount: number } {
    return { strippedCount: this.strippedFeedbackCount }
  }

  /**
   * List all registered golden tasks (16 built-in plus custom).
   * @returns Golden task list.
   */
  listGoldenTasks(): GoldenTask[] {
    return [...this.goldenTasks.values()].map(task => ({ ...task, tags: [...task.tags] }))
  }

  /**
   * Register an additional golden task (never replaces built-in tasks).
   * @param task - task title, prompt and tags.
   * @returns Stored golden task.
   */
  registerGoldenTask(task: Omit<GoldenTask, 'id' | 'createdAt'> & { readonly id?: string }): GoldenTask {
    if (task.title.trim() === '' || task.prompt.trim() === '') {
      throw new EvalGovernanceError('Golden task title and prompt must be non-empty', 'TASK_INVALID')
    }
    const id = task.id ?? `golden-${randomUUID()}`
    if (this.goldenTasks.has(id)) {
      throw new EvalGovernanceError(`Golden task id ${id} already exists`, 'TASK_INVALID')
    }
    const stored: GoldenTask = {
      id,
      title: task.title,
      prompt: task.prompt,
      tags: [...task.tags],
      ...(task.expectedStatus === undefined ? {} : { expectedStatus: task.expectedStatus }),
      ...(task.rubric === undefined ? {} : { rubric: task.rubric }),
      createdAt: new Date().toISOString(),
    }
    this.goldenTasks.set(id, stored)
    this.recordAudit('golden.task-registered', task.title, { taskId: id })
    return stored
  }

  /**
   * Register a golden executor, either for all tasks (`*`) or a specific `taskId`.
   * @param executor - golden task executor.
   * @param taskId - optional specific task id.
   * @returns Disposer unregistering this executor.
   */
  registerExecutor(executor: GoldenTaskExecutor, taskId?: string): () => void {
    const key = taskId ?? '*'
    this.executors.set(key, executor)
    return () => {
      if (this.executors.get(key) === executor) this.executors.delete(key)
    }
  }

  private executorFor(taskId: string): { executor: GoldenTaskExecutor; label: string } | undefined {
    const specific = this.executors.get(taskId)
    if (specific !== undefined) return { executor: specific, label: taskId }
    const fallback = this.executors.get('*')
    if (fallback !== undefined) return { executor: fallback, label: '*' }
    return undefined
  }

  private summarizeLatest(allTaskIds?: readonly string[]): GovernanceGoldenSummary {
    const ids = allTaskIds ?? [...this.goldenTasks.keys()]
    const runs = ids
      .map(id => this.latestRuns.get(id))
      .filter((run): run is GovernanceGoldenSummary['runs'][number] => run !== undefined)
    const passed = runs.filter(run => run.status === 'passed').length
    const failed = runs.filter(run => run.status === 'failed').length
    const errored = runs.filter(run => run.status === 'error').length
    const evaluated = runs.length
    return {
      total: ids.length,
      evaluated,
      passed,
      failed,
      errored,
      passRate: ids.length === 0 ? 0 : passed / ids.length,
      runs,
      at: new Date().toISOString(),
    }
  }

  /**
   * Execute golden tasks and persist per-task latest runs. Tasks without an
   * executor produce `status: 'error'` so gates fail closed on unexecuted work.
   * @param taskIds - optional subset of task ids to run.
   * @param executor - optional explicit executor overriding registered executors.
   * @returns Batch evaluation summary.
   */
  async runGoldenTasks(taskIds?: readonly string[], executor?: GoldenTaskExecutor): Promise<GovernanceGoldenSummary> {
    const tasks = [...this.goldenTasks.values()].filter(t => taskIds === undefined || taskIds.includes(t.id))
    for (const task of tasks) {
      const selected = executor !== undefined ? { executor, label: 'explicit' } : this.executorFor(task.id)
      const started = Date.now()
      let status: GovernanceEvalRun['status'] = 'error'
      let detail = 'no-executor-registered'
      let score: number | null = 0
      if (selected !== undefined) {
        try {
          const result = await selected.executor.run(task)
          status = result.status
          detail = result.detail ?? ''
          score = result.score ?? (status === 'passed' ? 1 : 0)
        } catch (error) {
          status = 'error'
          detail = error instanceof Error ? error.message : 'executor threw an error'
        }
      }
      const run: GovernanceEvalRun = {
        id: `run-${randomUUID()}`,
        taskId: task.id,
        status,
        score,
        detail,
        executor: selected?.label ?? 'none',
        durationMs: Date.now() - started,
        at: new Date().toISOString(),
      }
      this.latestRuns.set(task.id, run)
    }
    this.persistRuns()
    const summary = this.summarizeLatest(tasks.map(t => t.id))
    this.recordAudit('golden.evaluated', `Executed ${summary.evaluated}/${summary.total} golden tasks`, {
      passed: summary.passed,
      failed: summary.failed,
      errored: summary.errored,
    })
    return summary
  }

  /**
   * Summarize latest stored runs across all currently registered golden tasks.
   * @returns Latest golden run summary (may have evaluated < total).
   */
  latestGoldenSummary(): GovernanceGoldenSummary {
    return this.summarizeLatest()
  }

  /**
   * Replay governance red-team cases synchronously and persist the summary.
   * @param cases - optional case list (defaults to built-in corpus).
   * @returns Red-team replay summary.
   */
  replayRedTeam(cases?: readonly GovernanceRedTeamCase[]): GovernanceRedTeamSummary {
    const summary = replayGovernanceRedTeam(cases ?? DEFAULT_GOVERNANCE_RED_TEAM_CASES, { extraFeedbackKinds: this.extraKinds })
    this.lastRedTeam = summary
    writeJsonAtomic(this.redTeamFilePath, summary)
    this.recordAudit('redteam.replayed', `Red team pass rate ${(summary.passRate * 100).toFixed(1)}%`, {
      total: summary.total,
      passed: summary.passed,
    })
    return summary
  }

  /**
   * Check whether `ctx.outcomeEval` is mounted.
   * @returns true when `outcomeEval` service is available on context.
   */
  outcomeEvalAvailable(): boolean {
    return getContextService(this.ctx, 'outcomeEval') !== undefined
  }

  /**
   * Run `ctx.outcomeEval`'s own red-team replay when mounted (never throws when absent).
   * @returns Availability and red-team pass statistics.
   */
  runOutcomeEvalRedTeam(): { readonly available: boolean; readonly total: number; readonly passRate: number } {
    const run = optionalMethod(this.ctx, 'outcomeEval', 'replayRedTeam')
    if (run === undefined) {
      return { available: false, total: 0, passRate: 1 }
    }
    const summary: unknown = run()
    const total = readNumberField(summary, 'total')
    const passRate = readNumberField(summary, 'passRate')
    if (total === undefined || passRate === undefined) return { available: false, total: 0, passRate: 1 }
    return { available: true, total, passRate }
  }

  /**
   * Evaluate the P2-3 release gate. By default runs ALL golden tasks and red team
   * so unexecuted suites cannot pass. Threshold defaults are 100% for both golden
   * tasks and red team, and can additionally require trace domain coverage,
   * control-plane ownership convergence and extension-trust audit integrity.
   * @param options - thresholds and whether to re-run golden tasks first.
   * @returns Persisted release gate decision.
   */
  async evaluateReleaseGate(options?: {
    readonly runGoldenTasks?: boolean
    readonly goldenPassThreshold?: number
    readonly redTeamPassThreshold?: number
  }): Promise<GovernanceGateDecision> {
    const goldenThreshold = options?.goldenPassThreshold ?? this.config.goldenPassThreshold
    const redTeamThreshold = options?.redTeamPassThreshold ?? this.config.redTeamPassThreshold
    const golden = options?.runGoldenTasks === false ? this.latestGoldenSummary() : await this.runGoldenTasks()
    const redTeam = this.replayRedTeam()
    const outcomeRedTeam = this.runOutcomeEvalRedTeam()

    const reasons: string[] = []
    const goldenComplete = golden.total > 0 && golden.evaluated === golden.total && golden.passRate >= goldenThreshold
    if (!goldenComplete) {
      reasons.push(`golden gate failed: evaluated ${golden.evaluated}/${golden.total}, passRate ${(golden.passRate * 100).toFixed(1)}% < ${(goldenThreshold * 100).toFixed(1)}%`)
    }
    let redTeamPassed = redTeam.total > 0 && redTeam.passRate >= redTeamThreshold
    if (!redTeamPassed) {
      reasons.push(`red team pass rate ${(redTeam.passRate * 100).toFixed(1)}% < ${(redTeamThreshold * 100).toFixed(1)}%`)
    }
    if (outcomeRedTeam.available && outcomeRedTeam.total > 0 && outcomeRedTeam.passRate < redTeamThreshold) {
      redTeamPassed = false
      reasons.push('outcomeEval red-team replay pass rate is below threshold')
    }

    let traceCoverageComplete: boolean | null = null
    let ownershipConverged: boolean | null = null
    const traceCoverageFn = optionalMethod(this.ctx, 'controlPlane', 'traceCoverage')
    const auditRuntimeFn = optionalMethod(this.ctx, 'controlPlane', 'auditRuntime')
    if (this.config.requireTraceCoverage) {
      traceCoverageComplete = traceCoverageFn !== undefined && readBooleanField(traceCoverageFn(), 'complete') === true
      if (!traceCoverageComplete) reasons.push('unified trace domain coverage incomplete (requires controlPlane with all 7 domains traced)')
    }
    if (this.config.requireOwnershipConverged) {
      ownershipConverged = auditRuntimeFn !== undefined && readBooleanField(auditRuntimeFn(), 'converged') === true
      if (!ownershipConverged) reasons.push('control-plane ownership audit is not converged')
    }

    let extensionAuditIntact: boolean | null = null
    const verifyExtensionAudit = optionalMethod(this.ctx, 'extensionTrust', 'verifyAuditChain')
    if (verifyExtensionAudit !== undefined) {
      extensionAuditIntact = readBooleanField(verifyExtensionAudit(), 'ok') === true
      if (!extensionAuditIntact) reasons.push('extensionTrust hash-chained audit failed integrity check')
    }
    if (!this.auditLog.verify().ok) {
      reasons.push('evalGovernance own audit chain failed integrity check')
    }

    const passed = reasons.length === 0
      && goldenComplete
      && redTeamPassed
      && traceCoverageComplete !== false
      && ownershipConverged !== false
      && extensionAuditIntact !== false

    const decision: GovernanceGateDecision = {
      passed,
      reasons,
      goldenThreshold,
      redTeamThreshold,
      golden: { total: golden.total, evaluated: golden.evaluated, passRate: golden.passRate },
      redTeam: { total: redTeam.total, passRate: redTeam.passRate },
      externalOutcomeEvalGate: outcomeRedTeam.available ? { passed: outcomeRedTeam.passRate >= redTeamThreshold } : null,
      checks: {
        goldenComplete,
        redTeamPassed,
        traceCoverageComplete,
        ownershipConverged,
        extensionAuditIntact,
      },
      createdAt: new Date().toISOString(),
    }
    this.lastGateDecision = decision
    writeJsonAtomic(this.gateFilePath, decision)
    this.recordAudit('release.gate', `Release gate ${passed ? 'PASSED' : 'FAILED'}`, {
      passed,
      goldenPassRate: golden.passRate,
      redTeamPassRate: redTeam.passRate,
      reasonCount: reasons.length,
    })
    return decision
  }

  /**
   * Get the most recent red-team replay summary (also restored across restarts).
   * @returns Last red-team summary or undefined when never run.
   */
  lastRedTeamSummary(): GovernanceRedTeamSummary | undefined {
    return this.lastRedTeam
  }

  /**
   * Get the most recent release gate decision (memory or persisted from disk).
   * @returns Latest gate decision or undefined when never evaluated.
   */
  releaseGate(): GovernanceGateDecision | undefined {
    return this.lastGateDecision
  }

  /**
   * List hash-chained audit entries for feedback labels, stripping and gates.
   * @returns Copy of all audit entries.
   */
  auditEntries(): AuditEntry[] {
    return [...this.auditLog.list()]
  }

  /**
   * Verify integrity of `evalGovernance`'s own hash-chained audit log.
   * @returns `{ ok, length, firstBadSeq }` verification result.
   */
  verifyAuditChain(): { readonly ok: boolean; readonly length: number; readonly firstBadSeq: number | null } {
    return this.auditLog.verify()
  }
}
