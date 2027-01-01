/**
 * Schedule run center and delivery sinks (v3.4.8 Beta P1-2).
 *
 * Adds durable run records, retry with exponential backoff, dead-letter queue,
 * missed-occurrence compensation, per-task concurrency policy, execution-time
 * permission/budget snapshots, and pluggable delivery sinks on top of the existing
 * Schedule domain. Each occurrence has a deterministic idempotency key so restart
 * neither loses nor duplicates accepted work.
 * @module @deepseek-ai/dsh-schedule/delivery-center
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'

/**
 * Lifecycle status of one scheduled run.
 */
export type RunStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'dead-letter' | 'skipped' | 'missed-compensated'
/**
 * How overlapping runs of the same task are handled.
 */
export type ConcurrencyPolicy = 'allow' | 'queue' | 'skip'
/**
 * How runs missed while the host was down are handled.
 */
export type MissedRunPolicy = 'run-once' | 'run-all' | 'skip'

/**
 * Permission snapshot captured when a run starts.
 */
export interface PermissionSnapshot {
  readonly actor?: string
  readonly sessionId?: string
  readonly grants?: readonly string[]
  readonly policy?: string
  readonly capturedAt: string
}

/**
 * Budget snapshot captured when a run starts.
 */
export interface BudgetSnapshot {
  readonly maxSteps?: number
  readonly maxTokens?: number
  readonly maxCostUsd?: number
  readonly maxWallMs?: number
  readonly capturedAt: string
}

/**
 * Outbound delivery produced by a scheduled run.
 */
export interface DeliveryMessage {
  readonly runId: string
  readonly taskId: string
  readonly title: string
  readonly payload: unknown
  readonly idempotencyKey: string
  readonly permissionSnapshot: PermissionSnapshot
  readonly budgetSnapshot: BudgetSnapshot
  readonly compensated: boolean
  readonly missedCount: number
}

/**
 * Receipt returned by a delivery sink.
 */
export interface DeliveryReceipt {
  readonly sink: string
  readonly ok: boolean
  readonly receiptId?: string
  readonly detail?: string
  readonly at: string
}

/**
 * Pluggable sink that delivers run output to an external channel.
 */
export interface DeliverySink {
  readonly id: string
  deliver(message: DeliveryMessage): Promise<{ readonly ok: boolean; readonly receiptId?: string; readonly detail?: string }>
}

/**
 * Scheduled task definition accepted by the run center.
 */
export interface ScheduleTaskSpec {
  readonly id: string
  readonly title?: string
  /** First occurrence time (epoch milliseconds). Defaults to now when registered. */
  readonly runAtMs?: number
  /** Repeat interval; omit for a one-shot task. */
  readonly intervalMs?: number
  readonly concurrency?: ConcurrencyPolicy
  readonly maxConcurrent?: number
  readonly maxAttempts?: number
  readonly permission?: Omit<PermissionSnapshot, 'capturedAt'>
  readonly budget?: Omit<BudgetSnapshot, 'capturedAt'>
  /** Delivery sink ids used for this task's output. */
  readonly sinks?: readonly string[]
  /** Handler returning payload; sinks receive the returned payload. */
  readonly handler: (context: RunExecutionContext) => unknown
}

/**
 * Execution context passed to a run handler.
 */
export interface RunExecutionContext {
  readonly runId: string
  readonly taskId: string
  readonly occurrenceAt: string
  readonly attempt: number
  readonly idempotencyKey: string
  readonly permissionSnapshot: PermissionSnapshot
  readonly budgetSnapshot: BudgetSnapshot
  readonly compensated: boolean
  readonly missedCount: number
}

/**
 * Durable record of one scheduled run attempt.
 */
export interface ScheduleRunRecord {
  readonly id: string
  readonly taskId: string
  readonly title: string
  readonly occurrenceAt: string
  readonly idempotencyKey: string
  readonly status: RunStatus
  readonly attempts: number
  readonly maxAttempts: number
  readonly createdAt: string
  readonly startedAt?: string
  readonly finishedAt?: string
  readonly nextAttemptAt?: string
  readonly lastError?: string
  readonly compensated: boolean
  readonly missedCount: number
  readonly permissionSnapshot: PermissionSnapshot
  readonly budgetSnapshot: BudgetSnapshot
  readonly receipts: readonly DeliveryReceipt[]
  readonly payloadPreview?: string
  readonly skippedReason?: string
}

/**
 * Options for constructing a schedule run center.
 */
export interface RunCenterOptions {
  readonly dataDir: string
  readonly maxAttempts?: number
  readonly baseBackoffMs?: number
  readonly maxBackoffMs?: number
  readonly maxConcurrentPerTask?: number
  readonly missedGraceMs?: number
  readonly missedRunPolicy?: MissedRunPolicy
  readonly now?: () => number
}

interface TaskMeta {
  readonly id: string
  readonly title: string
  nextRunAtMs?: number | undefined
  readonly intervalMs?: number
  readonly concurrency: ConcurrencyPolicy
  readonly maxConcurrent: number
  readonly maxAttempts: number
  readonly permission: Omit<PermissionSnapshot, 'capturedAt'> | undefined
  readonly budget: Omit<BudgetSnapshot, 'capturedAt'> | undefined
  readonly sinks: readonly string[]
}

interface RegisteredTask {
  meta: TaskMeta
  handler: ScheduleTaskSpec['handler']
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string')
}

function restorePermissionBase(value: unknown): Omit<PermissionSnapshot, 'capturedAt'> | undefined {
  if (!isRecord(value)) return undefined
  const actor = value['actor']
  const sessionId = value['sessionId']
  const policy = value['policy']
  const grants = value['grants']
  if (actor !== undefined && typeof actor !== 'string') return undefined
  if (sessionId !== undefined && typeof sessionId !== 'string') return undefined
  if (policy !== undefined && typeof policy !== 'string') return undefined
  if (grants !== undefined && !isStringArray(grants)) return undefined
  return {
    ...(actor === undefined ? {} : { actor }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(policy === undefined ? {} : { policy }),
    ...(grants === undefined ? {} : { grants }),
  }
}

function restorePermissionSnapshot(value: unknown): PermissionSnapshot | undefined {
  if (!isRecord(value)) return undefined
  const capturedAt = value['capturedAt']
  if (typeof capturedAt !== 'string') return undefined
  const base = restorePermissionBase(value)
  if (base === undefined) return undefined
  return { ...base, capturedAt }
}

function restoreBudgetBase(value: unknown): Omit<BudgetSnapshot, 'capturedAt'> | undefined {
  if (!isRecord(value)) return undefined
  const maxSteps = value['maxSteps']
  const maxTokens = value['maxTokens']
  const maxCostUsd = value['maxCostUsd']
  const maxWallMs = value['maxWallMs']
  if (maxSteps !== undefined && typeof maxSteps !== 'number') return undefined
  if (maxTokens !== undefined && typeof maxTokens !== 'number') return undefined
  if (maxCostUsd !== undefined && typeof maxCostUsd !== 'number') return undefined
  if (maxWallMs !== undefined && typeof maxWallMs !== 'number') return undefined
  return {
    ...(maxSteps === undefined ? {} : { maxSteps }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
    ...(maxWallMs === undefined ? {} : { maxWallMs }),
  }
}

function restoreBudgetSnapshot(value: unknown): BudgetSnapshot | undefined {
  if (!isRecord(value)) return undefined
  const capturedAt = value['capturedAt']
  if (typeof capturedAt !== 'string') return undefined
  const base = restoreBudgetBase(value)
  if (base === undefined) return undefined
  return { ...base, capturedAt }
}

function restoreTaskMeta(value: unknown): TaskMeta | undefined {
  if (!isRecord(value)) return undefined
  const id = value['id']
  const title = value['title']
  const concurrency = value['concurrency']
  const maxConcurrent = value['maxConcurrent']
  const maxAttempts = value['maxAttempts']
  const intervalMs = value['intervalMs']
  const nextRunAtMs = value['nextRunAtMs']
  const sinks = value['sinks']
  if (typeof id !== 'string' || typeof title !== 'string') return undefined
  if (concurrency !== 'allow' && concurrency !== 'queue' && concurrency !== 'skip') return undefined
  if (typeof maxConcurrent !== 'number' || typeof maxAttempts !== 'number') return undefined
  if (intervalMs !== undefined && typeof intervalMs !== 'number') return undefined
  if (nextRunAtMs !== undefined && typeof nextRunAtMs !== 'number') return undefined
  if (!isStringArray(sinks)) return undefined
  const rawPermission: unknown = value['permission']
  const rawBudget: unknown = value['budget']
  const permission = rawPermission === undefined ? undefined : restorePermissionBase(rawPermission)
  const budget = rawBudget === undefined ? undefined : restoreBudgetBase(rawBudget)
  if (rawPermission !== undefined && permission === undefined) return undefined
  if (rawBudget !== undefined && budget === undefined) return undefined
  return {
    id,
    title,
    ...(nextRunAtMs === undefined ? {} : { nextRunAtMs }),
    ...(intervalMs === undefined ? {} : { intervalMs }),
    concurrency,
    maxConcurrent,
    maxAttempts,
    permission,
    budget,
    sinks,
  }
}

function isRunStatus(value: unknown): value is RunStatus {
  return value === 'pending' || value === 'running' || value === 'succeeded' || value === 'failed'
    || value === 'dead-letter' || value === 'skipped' || value === 'missed-compensated'
}

function restoreReceipt(value: unknown): DeliveryReceipt | undefined {
  if (!isRecord(value)) return undefined
  const sink = value['sink']
  const ok = value['ok']
  const receiptId = value['receiptId']
  const detail = value['detail']
  const at = value['at']
  if (typeof sink !== 'string' || typeof ok !== 'boolean' || typeof at !== 'string') return undefined
  if (receiptId !== undefined && typeof receiptId !== 'string') return undefined
  if (detail !== undefined && typeof detail !== 'string') return undefined
  return {
    sink,
    ok,
    ...(receiptId === undefined ? {} : { receiptId }),
    ...(detail === undefined ? {} : { detail }),
    at,
  }
}

function restoreRunRecord(value: unknown): ScheduleRunRecord | undefined {
  if (!isRecord(value)) return undefined
  const id = value['id']
  const taskId = value['taskId']
  const title = value['title']
  const occurrenceAt = value['occurrenceAt']
  const idempotencyKey = value['idempotencyKey']
  const status = value['status']
  const attempts = value['attempts']
  const maxAttempts = value['maxAttempts']
  const createdAt = value['createdAt']
  const compensated = value['compensated']
  const missedCount = value['missedCount']
  if (typeof id !== 'string' || typeof taskId !== 'string' || typeof title !== 'string') return undefined
  if (typeof occurrenceAt !== 'string' || typeof idempotencyKey !== 'string' || !isRunStatus(status)) return undefined
  if (typeof attempts !== 'number' || typeof maxAttempts !== 'number' || typeof createdAt !== 'string') return undefined
  if (typeof compensated !== 'boolean' || typeof missedCount !== 'number') return undefined
  const permissionSnapshot = restorePermissionSnapshot(value['permissionSnapshot'])
  const budgetSnapshot = restoreBudgetSnapshot(value['budgetSnapshot'])
  if (permissionSnapshot === undefined || budgetSnapshot === undefined) return undefined
  const rawReceipts: unknown = value['receipts']
  if (!Array.isArray(rawReceipts)) return undefined
  const receipts: DeliveryReceipt[] = []
  for (const rawReceipt of rawReceipts as readonly unknown[]) {
    const receipt = restoreReceipt(rawReceipt)
    if (receipt === undefined) return undefined
    receipts.push(receipt)
  }
  const optionalFields: Record<string, string | undefined> = {}
  for (const key of ['startedAt', 'finishedAt', 'nextAttemptAt', 'lastError', 'payloadPreview', 'skippedReason']) {
    const raw: unknown = value[key]
    if (raw !== undefined && typeof raw !== 'string') return undefined
    if (typeof raw === 'string') optionalFields[key] = raw
  }
  return {
    id,
    taskId,
    title,
    occurrenceAt,
    idempotencyKey,
    status,
    attempts,
    maxAttempts,
    createdAt,
    compensated,
    missedCount,
    ...(optionalFields['startedAt'] === undefined ? {} : { startedAt: optionalFields['startedAt'] }),
    ...(optionalFields['finishedAt'] === undefined ? {} : { finishedAt: optionalFields['finishedAt'] }),
    ...(optionalFields['nextAttemptAt'] === undefined ? {} : { nextAttemptAt: optionalFields['nextAttemptAt'] }),
    ...(optionalFields['lastError'] === undefined ? {} : { lastError: optionalFields['lastError'] }),
    ...(optionalFields['payloadPreview'] === undefined ? {} : { payloadPreview: optionalFields['payloadPreview'] }),
    ...(optionalFields['skippedReason'] === undefined ? {} : { skippedReason: optionalFields['skippedReason'] }),
    permissionSnapshot,
    budgetSnapshot,
    receipts,
  }
}

function iso(ms: number): string { return new Date(ms).toISOString() }

/**
 * Run center owning durable run records, retries, backoff, dead-letter queue, missed-run catch-up, and delivery.
 */
export class ScheduleRunCenter {
  /**
   * Directory holding run records and dead-letter state.
   */
  readonly dataDir: string
  private readonly options: Required<Omit<RunCenterOptions, 'now'>> & { now: () => number }
  private readonly tasks = new Map<string, RegisteredTask>()
  private readonly sinks = new Map<string, DeliverySink>()
  private readonly runs: ScheduleRunRecord[] = []
  private readonly inFlight = new Map<string, Promise<void>>()

  constructor(options: RunCenterOptions) {
    this.dataDir = resolve(options.dataDir)
    mkdirSync(this.dataDir, { recursive: true })
    this.options = {
      dataDir: this.dataDir,
      maxAttempts: options.maxAttempts ?? 3,
      baseBackoffMs: options.baseBackoffMs ?? 1_000,
      maxBackoffMs: options.maxBackoffMs ?? 60_000,
      maxConcurrentPerTask: options.maxConcurrentPerTask ?? 4,
      missedGraceMs: options.missedGraceMs ?? 5 * 60_000,
      missedRunPolicy: options.missedRunPolicy ?? 'run-once',
      now: options.now ?? Date.now,
    }
    this.load()
  }

  private stateFile(): string { return join(this.dataDir, 'state.json') }

  private load(): void {
    if (!existsSync(this.stateFile())) return
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.stateFile(), 'utf8'))
    } catch { return } // Corrupt JSON starts empty without partial in-memory mutation.
    if (!isRecord(parsed)) return
    const restoredTasks = new Map<string, RegisteredTask>()
    const restoredRuns: ScheduleRunRecord[] = []
    const rawTasks: unknown = parsed['tasks']
    if (isRecord(rawTasks)) {
      for (const [id, rawMeta] of Object.entries(rawTasks)) {
        const meta = restoreTaskMeta(rawMeta)
        if (meta === undefined) continue
        // Metadata is restored; handlers are re-attached by registerTask on startup.
        restoredTasks.set(id, { meta, handler: () => { throw new HarnessError(`task ${id} handler not re-registered`, 'SCHEDULE_HANDLER_NOT_REGISTERED') } })
      }
    }
    const rawRuns: unknown = parsed['runs']
    if (Array.isArray(rawRuns)) {
      const runEntries: readonly unknown[] = rawRuns
      for (const rawRun of runEntries) {
        const run = restoreRunRecord(rawRun)
        if (run === undefined) continue
        // A run interrupted while running is recovered to pending on restart; idempotency key stays stable.
        restoredRuns.push(run.status === 'running' ? { ...run, status: 'pending', nextAttemptAt: iso(this.options.now()) } : run)
      }
    }
    for (const [id, task] of restoredTasks) this.tasks.set(id, task)
    this.runs.push(...restoredRuns)
    this.persist()
  }

  private persist(): void {
    const tasks: Record<string, TaskMeta> = {}
    for (const [id, task] of this.tasks) tasks[id] = task.meta
    const tmp = `${this.stateFile()}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, JSON.stringify({ tasks, runs: this.runs }, null, 2), 'utf8')
    renameSync(tmp, this.stateFile())
  }

  /**
   * Register a pluggable delivery sink (channel, inbox, webhook, etc.).
   * @param sink - Delivery sink.
   * @returns The resulting value.
   */
  registerSink(sink: DeliverySink): () => void {
    if (!sink.id.trim()) throw new HarnessError('Delivery sink id must be non-empty.', 'SCHEDULE_INVALID_SINK_ID')
    this.sinks.set(sink.id, sink)
    return () => { if (this.sinks.get(sink.id) === sink) this.sinks.delete(sink.id) }
  }

  /**
   * Register or re-attach a task. Persisted metadata (nextRunAtMs) wins on restart so occurrences are not duplicated.
   * @param spec - task definition and handler.
   * @returns The resulting value.
   */
  registerTask(spec: ScheduleTaskSpec): TaskMeta {
    const existing = this.tasks.get(spec.id)?.meta
    const now = this.options.now()
    const intervalMs = spec.intervalMs ?? existing?.intervalMs
    if (intervalMs !== undefined && (!Number.isFinite(intervalMs) || intervalMs <= 0)) throw new HarnessError('intervalMs must be positive.', 'SCHEDULE_INVALID_INTERVAL')
    let nextRunAtMs = existing?.nextRunAtMs
    if (nextRunAtMs === undefined) nextRunAtMs = spec.runAtMs
    if (nextRunAtMs === undefined && intervalMs !== undefined) nextRunAtMs = now + intervalMs
    const meta: TaskMeta = {
      id: spec.id,
      title: spec.title ?? existing?.title ?? spec.id,
      ...(nextRunAtMs === undefined ? {} : { nextRunAtMs }),
      ...(intervalMs === undefined ? {} : { intervalMs }),
      concurrency: spec.concurrency ?? existing?.concurrency ?? 'skip',
      maxConcurrent: Math.max(1, spec.maxConcurrent ?? existing?.maxConcurrent ?? this.options.maxConcurrentPerTask),
      maxAttempts: Math.max(1, spec.maxAttempts ?? existing?.maxAttempts ?? this.options.maxAttempts),
      permission: spec.permission ?? existing?.permission,
      budget: spec.budget ?? existing?.budget,
      sinks: spec.sinks ?? existing?.sinks ?? [],
    }
    this.tasks.set(spec.id, { meta, handler: spec.handler })
    this.persist()
    return meta
  }

  private activeCount(taskId: string): number {
    return this.runs.filter(run => run.taskId === taskId && (run.status === 'running' || run.status === 'pending')).length
  }

  private snapshotPermission(meta: TaskMeta): PermissionSnapshot {
    return { ...meta.permission, capturedAt: iso(this.options.now()) }
  }

  private snapshotBudget(meta: TaskMeta): BudgetSnapshot {
    return { ...meta.budget, capturedAt: iso(this.options.now()) }
  }

  private hasOccurrence(taskId: string, occurrenceAt: string): boolean {
    const key = `${taskId}@${occurrenceAt}`
    return this.runs.some(run => run.idempotencyKey === key)
  }

  private createRun(
    task: TaskMeta,
    occurrenceAtMs: number,
    compensated: boolean,
    missedCount: number,
    overrideKey?: string,
  ): ScheduleRunRecord | undefined {
    const occurrenceAt = iso(occurrenceAtMs)
    const key = overrideKey ?? `${task.id}@${occurrenceAt}`
    if (this.runs.some(run => run.idempotencyKey === key)) return undefined
    const now = this.options.now()
    const record: ScheduleRunRecord = {
      id: `run-${task.id}-${occurrenceAtMs}-${this.runs.length + 1}`,
      taskId: task.id,
      title: task.title,
      occurrenceAt,
      idempotencyKey: key,
      status: 'pending',
      attempts: 0,
      maxAttempts: task.maxAttempts,
      createdAt: iso(now),
      compensated,
      missedCount,
      permissionSnapshot: this.snapshotPermission(task),
      budgetSnapshot: this.snapshotBudget(task),
      receipts: [],
    }
    this.runs.push(record)
    return record
  }

  private replaceRun(updated: ScheduleRunRecord): void {
    const index = this.runs.findIndex(run => run.id === updated.id)
    if (index >= 0) this.runs[index] = updated
    this.persist()
  }

  private backoff(attempts: number): number {
    return Math.min(this.options.maxBackoffMs, this.options.baseBackoffMs * (2 ** Math.max(0, attempts - 1)))
  }

  /**
   * Advance schedules to `nowMs`: enqueue due occurrences including missed-run compensation, execute due pending runs/retries.
   * @param nowMs - current epoch milliseconds.
   * @returns runs touched in this tick.
   */
  async tick(nowMs: number = this.options.now()): Promise<readonly ScheduleRunRecord[]> {
    const touched: ScheduleRunRecord[] = []
    for (const { meta } of this.tasks.values()) {
      if (meta.nextRunAtMs === undefined || meta.nextRunAtMs > nowMs) continue
      const occurrence = meta.nextRunAtMs
      const interval = meta.intervalMs
      let next: number | undefined
      if (interval !== undefined) {
        const missedSteps = Math.floor((nowMs - occurrence) / interval)
        next = occurrence + (missedSteps + 1) * interval
      }
      meta.nextRunAtMs = next
      const overdue = nowMs - occurrence > this.options.missedGraceMs
      let runsForOccurrence: Array<{ at: number; compensated: boolean; missedCount: number }>
      if (!overdue) {
        runsForOccurrence = [{ at: occurrence, compensated: false, missedCount: 0 }]
      } else {
        const missedCount = interval === undefined ? 1 : Math.floor((nowMs - occurrence) / interval) + 1
        if (this.options.missedRunPolicy === 'skip') {
          const record: ScheduleRunRecord = {
            id: `run-${meta.id}-${occurrence}-skipped-${this.runs.length + 1}`, taskId: meta.id, title: meta.title, occurrenceAt: iso(occurrence),
            idempotencyKey: `${meta.id}@${iso(occurrence)}`, status: 'skipped', attempts: 0, maxAttempts: meta.maxAttempts,
            createdAt: iso(nowMs), finishedAt: iso(nowMs), compensated: false, missedCount: missedCount - 1,
            permissionSnapshot: this.snapshotPermission(meta), budgetSnapshot: this.snapshotBudget(meta), receipts: [],
            skippedReason: `missed-${missedCount}-occurrences`,
          }
          this.runs.push(record); touched.push(record)
          this.persist()
          continue
        }
        if (this.options.missedRunPolicy === 'run-all' && interval !== undefined && missedCount > 1) {
          const items: Array<{ at: number; compensated: boolean; missedCount: number }> = []
          for (let index = 0; index < Math.min(missedCount, 100); index += 1) {
            items.push({ at: occurrence + index * interval, compensated: true, missedCount: 1 })
          }
          runsForOccurrence = items
        } else {
          runsForOccurrence = [{ at: occurrence, compensated: true, missedCount: interval === undefined ? 1 : missedCount }]
        }
      }
      for (const item of runsForOccurrence) {
        const active = this.activeCount(meta.id)
        if (meta.concurrency === 'skip' && active > 0) {
          const skipped: ScheduleRunRecord = {
            id: `run-${meta.id}-${item.at}-skipped-${this.runs.length + 1}`, taskId: meta.id, title: meta.title, occurrenceAt: iso(item.at),
            idempotencyKey: `${meta.id}@${iso(item.at)}`, status: 'skipped', attempts: 0, maxAttempts: meta.maxAttempts,
            createdAt: iso(nowMs), finishedAt: iso(nowMs), compensated: item.compensated, missedCount: item.missedCount,
            permissionSnapshot: this.snapshotPermission(meta), budgetSnapshot: this.snapshotBudget(meta), receipts: [],
            skippedReason: 'previous-run-active',
          }
          if (!this.hasOccurrence(meta.id, iso(item.at))) { this.runs.push(skipped); touched.push(skipped) }
          continue
        }
        const run = this.createRun(meta, item.at, item.compensated, item.missedCount)
        if (run !== undefined) touched.push(run)
      }
      this.persist()
    }
    const dueRuns = this.runs.filter(run => run.status === 'pending' && (run.nextAttemptAt === undefined || Date.parse(run.nextAttemptAt) <= nowMs))
    const launched: Array<{ id: string; work: Promise<void> }> = []
    for (const run of dueRuns) {
      const task = this.tasks.get(run.taskId)
      if (task === undefined || this.inFlight.has(run.id)) continue
      const runningNow = this.runs.filter(item => item.taskId === run.taskId && item.status === 'running').length
      if (runningNow >= task.meta.maxConcurrent) continue
      launched.push({ id: run.id, work: this.executeRun(run.id, nowMs) })
    }
    await Promise.all(launched.map(item => item.work))
    for (const item of launched) {
      const after = this.runs.find(run => run.id === item.id)
      if (after !== undefined) touched.push(after)
    }
    return touched
  }

  private async executeRun(runId: string, nowMs: number = this.options.now()): Promise<void> {
    const run = this.runs.find(item => item.id === runId)
    if (run === undefined || run.status !== 'pending') return
    const task = this.tasks.get(run.taskId)
    if (task === undefined || this.inFlight.has(runId)) return
    const startedAt = iso(nowMs)
    const running: ScheduleRunRecord = { ...run, status: 'running', attempts: run.attempts + 1, startedAt }
    this.replaceRun(running)
    const context: RunExecutionContext = {
      runId: running.id, taskId: running.taskId, occurrenceAt: running.occurrenceAt, attempt: running.attempts,
      idempotencyKey: running.idempotencyKey, permissionSnapshot: running.permissionSnapshot, budgetSnapshot: running.budgetSnapshot,
      compensated: running.compensated, missedCount: running.missedCount,
    }
    // Only acknowledged sink receipts are retained across retries/restarts so an already
    // delivered sink is never re-delivered on another attempt.
    const acknowledged = run.receipts.filter(receipt => receipt.ok)
    const remainingSinks = task.meta.sinks.filter(sinkId => !acknowledged.some(receipt => receipt.sink === sinkId))
    const attemptReceipts: DeliveryReceipt[] = []
    const work = Promise.resolve().then(async () => {
      try {
        const skipHandler = task.meta.sinks.length > 0 && remainingSinks.length === 0
        const payload = skipHandler ? undefined : await task.handler(context)
        for (const sinkId of remainingSinks) {
          const sink = this.sinks.get(sinkId)
          if (sink === undefined) {
            attemptReceipts.push({ sink: sinkId, ok: false, detail: 'sink-not-registered', at: iso(this.options.now()) })
            continue
          }
          try {
            const result = await sink.deliver({
              runId: running.id, taskId: running.taskId, title: running.title, payload, idempotencyKey: running.idempotencyKey,
              permissionSnapshot: running.permissionSnapshot, budgetSnapshot: running.budgetSnapshot,
              compensated: running.compensated, missedCount: running.missedCount,
            })
            attemptReceipts.push({
              sink: sinkId, ok: result.ok,
              ...(result.receiptId === undefined ? {} : { receiptId: result.receiptId }),
              ...(result.detail === undefined ? {} : { detail: result.detail }),
              at: iso(this.options.now()),
            })
          } catch (error) {
            attemptReceipts.push({
              sink: sinkId, ok: false, detail: error instanceof Error ? error.message : String(error),
              at: iso(this.options.now()),
            })
          }
        }
        const receipts = [...acknowledged, ...attemptReceipts]
        const deliveryFailed = receipts.some(receipt => !receipt.ok)
        if (deliveryFailed) throw new HarnessError(`delivery failed: ${receipts.filter(receipt => !receipt.ok).map(receipt => `${receipt.sink}:${receipt.detail ?? 'unknown'}`).join(', ')}`, 'SCHEDULE_DELIVERY_FAILED')
        let preview: string | undefined
        if (typeof payload === 'string') preview = payload.slice(0, 500)
        else if (payload === undefined) preview = running.payloadPreview
        else preview = JSON.stringify(payload).slice(0, 500)
        const succeeded: ScheduleRunRecord = {
          ...running, status: 'succeeded', finishedAt: iso(this.options.now()), receipts: receipts.filter(receipt => receipt.ok),
          ...(preview === undefined ? {} : { payloadPreview: preview }),
        }
        this.replaceRun(succeeded)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const attempts = running.attempts
        const okBySink = new Map<string, DeliveryReceipt>()
        for (const receipt of [...acknowledged, ...attemptReceipts]) if (receipt.ok) okBySink.set(receipt.sink, receipt)
        const okReceipts = [...okBySink.values()]
        if (attempts < running.maxAttempts) {
          const retryAt = nowMs + this.backoff(attempts)
          const retry: ScheduleRunRecord = {
            ...running, status: 'pending', lastError: message, nextAttemptAt: iso(retryAt), receipts: okReceipts,
          }
          this.replaceRun(retry)
        } else {
          const dead: ScheduleRunRecord = {
            ...running, status: 'dead-letter', finishedAt: iso(nowMs), lastError: message,
            receipts: [...okReceipts, ...attemptReceipts.filter(receipt => !receipt.ok)],
          }
          this.replaceRun(dead)
        }
      }
    })
    this.inFlight.set(runId, work)
    try { await work } finally { this.inFlight.delete(runId) }
  }

  /**
   * Run records, optionally filtered by task or status.
   * @param filter - Optional filter predicate.
   * @returns The matching entries.
   */
  listRuns(filter: { readonly taskId?: string; readonly status?: RunStatus } = {}): readonly ScheduleRunRecord[] {
    return this.runs.filter(run =>
      (filter.taskId === undefined || run.taskId === filter.taskId)
      && (filter.status === undefined || run.status === filter.status))
  }

  /**
   * Dead-letter queue waiting for manual replay.
   * @returns The matching entries.
   */
  deadLetters(): readonly ScheduleRunRecord[] { return this.runs.filter(run => run.status === 'dead-letter') }

  /**
   * Replay a dead-letter run through its original task with a stable new attempt record.
   * @param runId - Scheduled run identifier.
   * @param nowMs - Current time, in epoch milliseconds.
   * @returns The resulting value.
   */
  async replayDeadLetter(runId: string, nowMs: number = this.options.now()): Promise<ScheduleRunRecord> {
    const original = this.runs.find(run => run.id === runId)
    if (original === undefined) throw new HarnessError(`Run ${runId} not found.`, 'SCHEDULE_RUN_NOT_FOUND')
    if (original.status !== 'dead-letter') throw new HarnessError(`Run ${runId} is not in the dead-letter queue.`, 'SCHEDULE_RUN_NOT_DEAD_LETTER')
    const entry = this.tasks.get(original.taskId)
    if (entry === undefined) throw new HarnessError(`Task ${original.taskId} is not registered.`, 'SCHEDULE_TASK_NOT_REGISTERED')
    const replay = this.createRun(entry.meta, Date.parse(original.occurrenceAt), original.compensated, original.missedCount, `replay:${original.id}:${nowMs}:${String(this.runs.length + 1)}`)
    if (replay === undefined) throw new HarnessError(`Replay already exists for ${runId}.`, 'SCHEDULE_REPLAY_DUPLICATE')
    await this.executeRun(replay.id, nowMs)
    const replayed = this.runs.find(run => run.id === replay.id)
    if (replayed === undefined) throw new HarnessError(`Replayed run ${replay.id} disappeared.`, 'SCHEDULE_RUN_LOST')
    return replayed
  }

  /**
   * Immediately retry a failed/pending run without waiting for backoff.
   * @param runId - Scheduled run identifier.
   * @returns The resulting value.
   */
  async retryRun(runId: string): Promise<ScheduleRunRecord> {
    const run = this.runs.find(item => item.id === runId)
    if (run === undefined) throw new HarnessError(`Run ${runId} not found.`, 'SCHEDULE_RUN_NOT_FOUND')
    if (run.status !== 'pending' && run.status !== 'failed') throw new HarnessError(`Run ${runId} is not retryable.`, 'SCHEDULE_RUN_NOT_RETRYABLE')
    if (this.inFlight.has(runId)) throw new HarnessError(`Run ${runId} is already in flight.`, 'SCHEDULE_RUN_IN_FLIGHT')
    const now = this.options.now()
    this.replaceRun({ ...run, status: 'pending', nextAttemptAt: iso(now) })
    await this.executeRun(runId, now)
    const retried = this.runs.find(item => item.id === runId)
    if (retried === undefined) throw new HarnessError(`Retried run ${runId} disappeared.`, 'SCHEDULE_RUN_LOST')
    return retried
  }
}

/** Explicit upper-layer adapter: wraps TeamAgent's cron scheduler as a task on the central run center. */
export interface TeamScheduleServiceLike {
  tick(nowMs?: number): Promise<unknown>
}

/**
 * Adapter that routes TeamAgent scheduled tasks through the shared run center.
 */
export class TeamScheduleAdapter {
  constructor(
    private readonly runCenter: ScheduleRunCenter,
    private readonly teamSchedule: TeamScheduleServiceLike,
    private readonly options: { readonly taskId?: string; readonly intervalMs?: number; readonly sinks?: readonly string[] } = {},
  ) {}

  /** Register the TeamAgent tick as a central scheduled task; TeamAgent remains only an upper-layer adapter. */
  register(): void {
    this.runCenter.registerTask({
      id: this.options.taskId ?? 'teamagent.schedules',
      title: 'TeamAgent schedules (upper-layer adapter)',
      intervalMs: this.options.intervalMs ?? 60_000,
      concurrency: 'skip',
      ...(this.options.sinks === undefined ? {} : { sinks: this.options.sinks }),
      handler: async context => await this.teamSchedule.tick(Date.parse(context.occurrenceAt)),
    })
  }
}
