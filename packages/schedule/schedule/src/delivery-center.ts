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

export type RunStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'dead-letter' | 'skipped' | 'missed-compensated'
export type ConcurrencyPolicy = 'allow' | 'queue' | 'skip'
export type MissedRunPolicy = 'run-once' | 'run-all' | 'skip'

export interface PermissionSnapshot {
  readonly actor?: string
  readonly sessionId?: string
  readonly grants?: readonly string[]
  readonly policy?: string
  readonly capturedAt: string
}

export interface BudgetSnapshot {
  readonly maxSteps?: number
  readonly maxTokens?: number
  readonly maxCostUsd?: number
  readonly maxWallMs?: number
  readonly capturedAt: string
}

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

export interface DeliveryReceipt {
  readonly sink: string
  readonly ok: boolean
  readonly receiptId?: string
  readonly detail?: string
  readonly at: string
}

export interface DeliverySink {
  readonly id: string
  deliver(message: DeliveryMessage): Promise<{ readonly ok: boolean; readonly receiptId?: string; readonly detail?: string }>
}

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

interface StoredState {
  tasks: Record<string, TaskMeta>
  runs: ScheduleRunRecord[]
}

interface RegisteredTask {
  meta: TaskMeta
  handler: ScheduleTaskSpec['handler']
}

function iso(ms: number): string { return new Date(ms).toISOString() }

export class ScheduleRunCenter {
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
    try {
      const parsed = JSON.parse(readFileSync(this.stateFile(), 'utf8')) as Partial<StoredState>
      if (parsed.tasks !== undefined) {
        for (const [id, meta] of Object.entries(parsed.tasks)) {
          // Metadata is restored; handlers are re-attached by registerTask on startup.
          this.tasks.set(id, { meta, handler: () => { throw new Error(`task ${id} handler not re-registered`) } })
        }
      }
      if (Array.isArray(parsed.runs)) {
        for (const run of parsed.runs) {
          // A run interrupted while running is recovered to pending on restart; idempotency key stays stable.
          this.runs.push(run.status === 'running' ? { ...run, status: 'pending', nextAttemptAt: iso(this.options.now()) } : run)
        }
      }
      this.persist()
    } catch { /* ignore corrupt state and start empty */ }
  }

  private persist(): void {
    const tasks: Record<string, TaskMeta> = {}
    for (const [id, task] of this.tasks) tasks[id] = task.meta
    const tmp = `${this.stateFile()}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, JSON.stringify({ tasks, runs: this.runs }, null, 2), 'utf8')
    renameSync(tmp, this.stateFile())
  }

  /** Register a pluggable delivery sink (channel, inbox, webhook, etc.). */
  registerSink(sink: DeliverySink): () => void {
    if (!sink.id.trim()) throw new Error('Delivery sink id must be non-empty.')
    this.sinks.set(sink.id, sink)
    return () => { if (this.sinks.get(sink.id) === sink) this.sinks.delete(sink.id) }
  }

  /**
   * Register or re-attach a task. Persisted metadata (nextRunAtMs) wins on restart so occurrences are not duplicated.
   * @param spec - task definition and handler.
   */
  registerTask(spec: ScheduleTaskSpec): TaskMeta {
    const existing = this.tasks.get(spec.id)?.meta
    const now = this.options.now()
    const intervalMs = spec.intervalMs ?? existing?.intervalMs
    if (intervalMs !== undefined && (!Number.isFinite(intervalMs) || intervalMs <= 0)) throw new Error('intervalMs must be positive.')
    const meta: TaskMeta = {
      id: spec.id,
      title: spec.title ?? existing?.title ?? spec.id,
      ...(existing?.nextRunAtMs !== undefined
        ? { nextRunAtMs: existing.nextRunAtMs }
        : spec.runAtMs !== undefined
          ? { nextRunAtMs: spec.runAtMs }
          : intervalMs !== undefined ? { nextRunAtMs: now + intervalMs } : {}),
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
    for (const run of dueRuns) {
      const task = this.tasks.get(run.taskId)
      if (task === undefined) continue
      if (this.inFlight.has(run.id)) continue
      const runningNow = this.runs.filter(item => item.taskId === run.taskId && item.status === 'running').length
      if (runningNow >= task.meta.maxConcurrent) continue
      await this.executeRun(run.id, nowMs)
      const after = this.runs.find(item => item.id === run.id)
      if (after !== undefined) touched.push(after)
    }
    return touched
  }

  private async executeRun(runId: string, nowMs: number = this.options.now()): Promise<void> {
    const run = this.runs.find(item => item.id === runId)
    if (run === undefined || run.status !== 'pending') return
    const task = this.tasks.get(run.taskId)
    if (task === undefined) return
    const startedAt = iso(nowMs)
    const running: ScheduleRunRecord = { ...run, status: 'running', attempts: run.attempts + 1, startedAt }
    this.replaceRun(running)
    const context: RunExecutionContext = {
      runId: running.id, taskId: running.taskId, occurrenceAt: running.occurrenceAt, attempt: running.attempts,
      idempotencyKey: running.idempotencyKey, permissionSnapshot: running.permissionSnapshot, budgetSnapshot: running.budgetSnapshot,
      compensated: running.compensated, missedCount: running.missedCount,
    }
    const work = (async () => {
      try {
        const payload = await task.handler(context)
        const receipts: DeliveryReceipt[] = []
        for (const sinkId of task.meta.sinks) {
          const sink = this.sinks.get(sinkId)
          if (sink === undefined) {
            receipts.push({ sink: sinkId, ok: false, detail: 'sink-not-registered', at: iso(this.options.now()) })
            continue
          }
          try {
            const result = await sink.deliver({
              runId: running.id, taskId: running.taskId, title: running.title, payload, idempotencyKey: running.idempotencyKey,
              permissionSnapshot: running.permissionSnapshot, budgetSnapshot: running.budgetSnapshot,
              compensated: running.compensated, missedCount: running.missedCount,
            })
            receipts.push({
              sink: sinkId, ok: result.ok,
              ...(result.receiptId === undefined ? {} : { receiptId: result.receiptId }),
              ...(result.detail === undefined ? {} : { detail: result.detail }),
              at: iso(this.options.now()),
            })
          } catch (error) {
            receipts.push({
              sink: sinkId, ok: false, detail: error instanceof Error ? error.message : String(error),
              at: iso(this.options.now()),
            })
          }
        }
        const deliveryFailed = receipts.some(receipt => !receipt.ok)
        if (deliveryFailed) throw new Error(`delivery failed: ${receipts.filter(receipt => !receipt.ok).map(receipt => `${receipt.sink}:${receipt.detail ?? 'unknown'}`).join(', ')}`)
        const preview = typeof payload === 'string' ? payload.slice(0, 500) : payload === undefined ? undefined : JSON.stringify(payload).slice(0, 500)
        const succeeded: ScheduleRunRecord = {
          ...running, status: 'succeeded', finishedAt: iso(nowMs), receipts,
          ...(preview === undefined ? {} : { payloadPreview: preview }),
        }
        this.replaceRun(succeeded)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const attempts = running.attempts
        if (attempts < running.maxAttempts) {
          const retryAt = nowMs + this.backoff(attempts)
          const retry: ScheduleRunRecord = {
            ...running, status: 'pending', lastError: message, nextAttemptAt: iso(retryAt), receipts: running.receipts,
          }
          this.replaceRun(retry)
        } else {
          const dead: ScheduleRunRecord = {
            ...running, status: 'dead-letter', finishedAt: iso(nowMs), lastError: message,
          }
          this.replaceRun(dead)
        }
      }
    })()
    this.inFlight.set(runId, work)
    try { await work } finally { this.inFlight.delete(runId) }
  }

  /** Run records, optionally filtered by task or status. */
  listRuns(filter: { readonly taskId?: string; readonly status?: RunStatus } = {}): readonly ScheduleRunRecord[] {
    return this.runs.filter(run =>
      (filter.taskId === undefined || run.taskId === filter.taskId)
      && (filter.status === undefined || run.status === filter.status))
  }

  /** Dead-letter queue waiting for manual replay. */
  deadLetters(): readonly ScheduleRunRecord[] { return this.runs.filter(run => run.status === 'dead-letter') }

  /** Replay a dead-letter run through its original task with a stable new attempt record. */
  async replayDeadLetter(runId: string, nowMs: number = this.options.now()): Promise<ScheduleRunRecord> {
    const original = this.runs.find(run => run.id === runId)
    if (original === undefined) throw new Error(`Run ${runId} not found.`)
    if (original.status !== 'dead-letter') throw new Error(`Run ${runId} is not in the dead-letter queue.`)
    const entry = this.tasks.get(original.taskId)
    if (entry === undefined) throw new Error(`Task ${original.taskId} is not registered.`)
    const replay = this.createRun(entry.meta, Date.parse(original.occurrenceAt), original.compensated, original.missedCount, `replay:${original.id}:${this.options.now()}`)
    if (replay === undefined) throw new Error(`Replay already exists for ${runId}.`)
    await this.executeRun(replay.id, nowMs)
    const replayed = this.runs.find(run => run.id === replay.id)
    if (replayed === undefined) throw new Error(`Replayed run ${replay.id} disappeared.`)
    return replayed
  }

  /** Immediately retry a failed/pending run without waiting for backoff. */
  async retryRun(runId: string): Promise<ScheduleRunRecord> {
    const run = this.runs.find(item => item.id === runId)
    if (run === undefined) throw new Error(`Run ${runId} not found.`)
    if (run.status !== 'pending' && run.status !== 'failed') throw new Error(`Run ${runId} is not retryable.`)
    const now = this.options.now()
    this.replaceRun({ ...run, status: 'pending', nextAttemptAt: iso(now) })
    await this.executeRun(runId, now)
    const retried = this.runs.find(item => item.id === runId)
    if (retried === undefined) throw new Error(`Retried run ${runId} disappeared.`)
    return retried
  }
}

/** Explicit upper-layer adapter: wraps TeamAgent's cron scheduler as a task on the central run center. */
export interface TeamScheduleServiceLike {
  tick(nowMs?: number): Promise<unknown>
}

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
