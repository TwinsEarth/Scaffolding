import {
  AgentOsError,
  LOOP_LIMIT_CEILINGS,
  canonicalJson,
  isRecord,
  normalizeLoopLimits,
  randomId,
  sha256Hex,
  toIso,
  type AuditLedger,
  type LoopLimits,
} from '@deepseek-ai/dsh-agentos-core'
import { SqliteStore } from './db.ts'
import { CreditLedger } from './credits.ts'
import type {
  ArtifactRef,
  CreditReceipt,
  CreditReward,
  DisputeRecord,
  FrozenNotification,
  TaskEnvelope,
  TaskLease,
  TaskResult,
  TaskScope,
  TaskState,
} from './types.ts'

/**
 * Public lifecycle transition table (design section 10.1: every non-terminal state allows cancelled/expired).
 */
export const TASK_TRANSITIONS: Record<TaskState, readonly TaskState[]> = {
  draft: ['proposed', 'cancelled', 'expired'],
  proposed: ['open', 'cancelled', 'expired'],
  open: ['leased', 'cancelled', 'expired'],
  leased: ['in_progress', 'cancelled', 'expired'],
  in_progress: ['submitted', 'cancelled', 'expired', 'failed'],
  submitted: ['verifying', 'cancelled', 'expired'],
  verifying: ['accepted', 'rejected', 'disputed', 'cancelled', 'expired'],
  accepted: ['settled', 'cancelled', 'expired'],
  settled: ['archived'],
  rejected: ['open', 'failed', 'cancelled', 'expired'],
  disputed: ['accepted', 'rejected', 'cancelled', 'expired'],
  failed: [],
  cancelled: [],
  archived: [],
  expired: [],
  unknown: ['submitted', 'in_progress', 'cancelled', 'expired'],
}

const NON_TERMINAL_STATES = new Set<TaskState>([
  'draft', 'proposed', 'open', 'leased', 'in_progress', 'submitted', 'verifying',
  'accepted', 'rejected', 'disputed', 'unknown',
])

/**
 * Fixed dispute jury, weight, recusal, and timeout-freeze rules (design section 10.2).
 */
export const DISPUTE_RULES = {
  defaultPanelSize: 3,
  minJurorReputation: 50,
  weightPerJuror: 1 as const,
  defaultTimeoutMs: 24 * 60 * 60 * 1000,
} as const

/**
 * Input for creating a TaskEnvelope.
 */
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function optionalText(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

/**
 * Input parameters for creating a TaskMesh task (root task or child task) with scope, budget, and acceptance criteria.
 */
export interface CreateTaskInput {
  readonly taskId?: string
  readonly rootTaskId?: string
  readonly parentTaskId?: string
  readonly scope?: TaskScope
  readonly title: string
  readonly goal: string
  readonly constraints?: readonly string[]
  readonly acceptanceCriteria: readonly string[]
  readonly deterministicChecks: readonly string[]
  readonly inputRefs?: readonly ArtifactRef[]
  readonly requiredCapabilities?: readonly string[]
  readonly budget: {
    readonly tokens: number
    readonly wallClockMs: number
    readonly maxAttempts: number
    readonly reward?: CreditReward | undefined
  }
  readonly deadline?: string
  readonly riskClass?: 'low' | 'medium' | 'high'
  readonly createdBy: string
  readonly visibility?: 'private' | 'fleet' | 'network'
}

/**
 * Deterministic check runner for custom (non-`builtin:`) verification checks.
 */
export type DeterministicCheckRunner = (check: string, task: TaskEnvelope) => boolean | Promise<boolean>

/**
 * Result of attempting to merge child task results.
 */
export interface MergeResult {
  readonly merged: boolean
  readonly pendingTaskIds: string[]
  readonly failedTaskIds: string[]
  readonly aggregatedEvidence: string[]
  readonly aggregatedArtifacts: ArtifactRef[]
  readonly digest: string
  readonly parentState: TaskState
}

/**
 * Outcome of a jury vote or arbitration action.
 */
export interface DisputeActionResult {
  readonly dispute: DisputeRecord
  readonly decided: boolean
  readonly taskState: TaskState
}

/**
 * TaskMeshOptions type contract.
 */
export interface TaskMeshOptions {
  readonly dbPath: string
  readonly audit?: AuditLedger
  readonly now?: () => number
  readonly loopLimits?: Partial<LoopLimits>
  readonly onDisputeFrozen?: (notifications: readonly FrozenNotification[]) => void
  readonly allowScopeDispatch?: (task: TaskEnvelope, workerId: string) => { ok: boolean; reason?: string }
}

/**
 * Compute the canonical result digest from artifacts and evidence.
 * @param result - submission result without digest requirement.
 * @returns sha256 hex digest.
 */
export function computeResultDigest(result: { artifacts: readonly ArtifactRef[]; evidence: readonly string[] }): string {
  return sha256Hex(canonicalJson({ artifacts: result.artifacts, evidence: result.evidence }))
}

/**
  * TaskMesh (design section 10.1-10.2): SQLite WAL state machine, fencing tokens, operationId idempotency with unknown-receipt
  * reconciliation, depth-limited split/merge, credits escrow ledger, and dispute voting/arbiter/freeze rules.
 */
export class TaskMesh {
  /**
   * TaskMesh.store contract.
   */
  readonly store: SqliteStore
  /**
   * TaskMesh.credits contract.
   */
  readonly credits: CreditLedger
  /**
   * TaskMesh.limits contract.
   */
  readonly limits: LoopLimits
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number
  private readonly onDisputeFrozen: ((notifications: readonly FrozenNotification[]) => void) | undefined
  private readonly allowScopeDispatch: TaskMeshOptions['allowScopeDispatch']

  /**
   * Open or create a TaskMesh database and initialize schema + escrow credit tables.
   * @param options - database path (`:memory:` supported for ephemeral tests) and hooks.
   */
  constructor(options: TaskMeshOptions) {
    this.store = new SqliteStore(options.dbPath)
    this.now = options.now ?? (() => Date.now())
    this.credits = new CreditLedger(this.store, this.now)
    this.audit = options.audit
    this.limits = normalizeLoopLimits(options.loopLimits)
    this.onDisputeFrozen = options.onDisputeFrozen
    this.allowScopeDispatch = options.allowScopeDispatch
    this.store.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        root_task_id TEXT NOT NULL,
        parent_task_id TEXT,
        state TEXT NOT NULL,
        depth INTEGER NOT NULL DEFAULT 1,
        attempt INTEGER NOT NULL DEFAULT 1,
        lease_expires_ms INTEGER,
        json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state);
      CREATE TABLE IF NOT EXISTS task_checks (
        task_id TEXT PRIMARY KEY,
        checks_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_fencing (
        task_id TEXT PRIMARY KEY,
        token INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS operations (
        operation_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        status TEXT NOT NULL,
        result_json TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jurors (
        juror_id TEXT PRIMARY KEY,
        reputation REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS disputes (
        task_id TEXT PRIMARY KEY,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dispute_notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        recipient TEXT NOT NULL,
        role TEXT NOT NULL,
        json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `)
  }

  /**
   * Close database connection.
   */
  close(): void {
    this.store.close()
  }

  /**
   * Create a task in `draft` state and persist deterministic verification checks.
   * @param input - task fields, acceptance criteria, and deterministic checks.
   * @returns created draft TaskEnvelope.
   */
  createTask(input: CreateTaskInput): TaskEnvelope {
    return this.store.transaction(() => {
      const taskId = input.taskId ?? `task_${randomId('t').slice(0, 20)}`
      const rewardInput: unknown = input.budget.reward
      if (rewardInput !== undefined && (!isRecord(rewardInput) || rewardInput['unit'] !== 'credit')) {
        throw new AgentOsError('AGENTOS_FIAT_PAYMENT_FORBIDDEN', '悬赏奖励单位仅允许 credit（Decision 3）')
      }
      const criteriaInput: unknown = input.acceptanceCriteria
      if (!isStringArray(criteriaInput) || criteriaInput.length === 0) {
        throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', 'acceptanceCriteria 不能为空')
      }
      if (!input.title.trim() || !input.goal.trim()) {
        throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', '任务 title 与 goal 不能为空')
      }
      const existing = this.store.db.prepare('SELECT task_id FROM tasks WHERE task_id = ?').get(taskId)
      if (existing !== undefined) {
        throw new AgentOsError('AGENTOS_OPERATION_CONFLICT', `任务 ${taskId} 已存在`)
      }

      let depth = 1
      let rootTaskId = input.rootTaskId ?? taskId
      if (input.parentTaskId !== undefined) {
        const parentRow = this.store.db.prepare('SELECT depth, root_task_id FROM tasks WHERE task_id = ?').get(input.parentTaskId)
        if (!isRecord(parentRow)) {
          throw new AgentOsError('AGENTOS_TASK_NOT_FOUND', `父任务 ${input.parentTaskId} 不存在`)
        }
        depth = Number(parentRow['depth'] ?? 1) + 1
        rootTaskId = String(parentRow['root_task_id'])
        if (depth > this.limits.maxSubtaskDepth) {
          throw new AgentOsError('AGENTOS_TASK_DEPTH_EXCEEDED', `子任务深度 ${String(depth)} 超过上限 ${String(this.limits.maxSubtaskDepth)}`, {
            depth, maxSubtaskDepth: this.limits.maxSubtaskDepth,
          })
        }
      }

      const nowIso = toIso(this.now())
      const scope: TaskScope = input.scope ?? 'local'
      let visibility: TaskEnvelope['visibility']
      if (input.visibility !== undefined) visibility = input.visibility
      else if (scope === 'network') visibility = 'network'
      else if (scope === 'fleet') visibility = 'fleet'
      else visibility = 'private'
      const task: TaskEnvelope = {
        taskId,
        rootTaskId,
        ...(input.parentTaskId !== undefined ? { parentTaskId: input.parentTaskId } : {}),
        scope,
        title: input.title,
        goal: input.goal,
        constraints: [...(input.constraints ?? [])],
        acceptanceCriteria: [...criteriaInput],
        inputRefs: [...(input.inputRefs ?? [])],
        requiredCapabilities: [...(input.requiredCapabilities ?? [])],
        budget: {
          tokens: input.budget.tokens,
          wallClockMs: input.budget.wallClockMs,
          maxAttempts: Math.max(1, Math.min(LOOP_LIMIT_CEILINGS.maxStepRetries + 1, Math.floor(input.budget.maxAttempts))),
          ...(input.budget.reward !== undefined ? { reward: input.budget.reward } : {}),
        },
        ...(input.deadline !== undefined ? { deadline: input.deadline } : {}),
        riskClass: input.riskClass ?? 'low',
        createdBy: input.createdBy,
        visibility,
        state: 'draft',
        createdAt: nowIso,
        updatedAt: nowIso,
      }
      this.persistTask(task, depth, 1)
      this.store.db.prepare('INSERT INTO task_checks (task_id, checks_json) VALUES (?, ?)').run(taskId, JSON.stringify([...input.deterministicChecks]))
      this.store.db.prepare('INSERT INTO task_fencing (task_id, token) VALUES (?, 0)').run(taskId)
      this.audit?.append('task.created', { taskId, scope, depth }, 'system', this.now())
      return task
    })
  }

  /**
   * Read a task by id.
   * @param taskId - task identifier.
   * @returns TaskEnvelope.
   * @throws `AgentOsError` with `AGENTOS_TASK_NOT_FOUND` if missing.
   */
  getTask(taskId: string): TaskEnvelope {
    const row: unknown = this.store.db.prepare('SELECT json FROM tasks WHERE task_id = ?').get(taskId)
    if (!isRecord(row)) {
      throw new AgentOsError('AGENTOS_TASK_NOT_FOUND', `任务不存在：${taskId}`, { taskId })
    }
    return JSON.parse(String(row['json'])) as TaskEnvelope
  }

  /**
   * List tasks, optionally filtered by state or parent task id.
   * @param filter - optional state or parent filter.
   * @returns matching tasks ordered by creation time.
   */
  listTasks(filter: { state?: TaskState; parentTaskId?: string } = {}): TaskEnvelope[] {
    let sql = 'SELECT json FROM tasks'
    const args: string[] = []
    if (filter.state !== undefined) {
      sql += ' WHERE state = ?'
      args.push(filter.state)
    } else if (filter.parentTaskId !== undefined) {
      sql += ' WHERE parent_task_id = ?'
      args.push(filter.parentTaskId)
    }
    sql += ' ORDER BY created_at ASC, rowid ASC'
    const rows: unknown = this.store.db.prepare(sql).all(...args)
    if (!Array.isArray(rows)) return []
    return rows
      .filter((item): item is Record<string, unknown> => isRecord(item))
      .map(item => JSON.parse(String(item['json'])) as TaskEnvelope)
  }

  /**
   * Get task depth and current attempt number (1-indexed).
   * @param taskId - task id.
   * @returns `{ depth, attempt }`.
   */
  getTaskMeta(taskId: string): { depth: number; attempt: number } {
    const row: unknown = this.store.db.prepare('SELECT depth, attempt FROM tasks WHERE task_id = ?').get(taskId)
    if (!isRecord(row)) throw new AgentOsError('AGENTOS_TASK_NOT_FOUND', `任务不存在：${taskId}`)
    return { depth: Number(row['depth']), attempt: Number(row['attempt']) }
  }

  /**
   * Read deterministic verification check strings configured at task creation.
   * @param taskId - task id.
   * @returns list of deterministic check identifiers.
   */
  getDeterministicChecks(taskId: string): string[] {
    const row: unknown = this.store.db.prepare('SELECT checks_json FROM task_checks WHERE task_id = ?').get(taskId)
    if (!isRecord(row)) return []
    const parsed: unknown = JSON.parse(String(row['checks_json']))
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  }

  /**
    * Publish a draft task: validates non-empty acceptance criteria, at least one deterministic check, locks bounty credits (failing
    * if payer balance insufficient), and transitions `draft -> proposed -> open`.
   * @param taskId - draft task id.
   * @param operationId - idempotency key.
   * @returns open TaskEnvelope.
   */
  publishTask(taskId: string, operationId = randomId('pub')): TaskEnvelope {
    return this.runIdempotent(operationId, 'publish', { taskId }, () => {
      const task = this.getTask(taskId)
      if (task.state !== 'draft' && task.state !== 'proposed') {
        if (task.state === 'open') return task
        throw new AgentOsError('AGENTOS_TASK_STATE_INVALID', `状态 ${task.state} 不能发布`)
      }
      const checks = this.getDeterministicChecks(taskId)
      if (task.acceptanceCriteria.length === 0 || task.acceptanceCriteria.every(c => c.trim().length === 0) || checks.length === 0) {
        throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', '发布失败：acceptanceCriteria 必须非空且至少包含一项确定性检查', { taskId })
      }
      if (task.budget.reward !== undefined && task.budget.reward.amount > 0) {
        this.credits.lockCredits(taskId, task.createdBy, task.budget.reward.amount, `lock:${taskId}`)
      }
      if (task.state === 'draft') this.applyTransition(task, 'proposed')
      this.applyTransition(task, 'open')
      this.save(task)
      this.audit?.append('task.published', { taskId, rewardCredits: task.budget.reward?.amount ?? 0 }, 'system', this.now())
      return task
    })
  }

  /**
   * Claim an `open` task and obtain a lease with a fresh monotonically increasing fencing token.
   * @param taskId - task to claim.
   * @param workerId - claiming worker/agent id.
   * @param operationId - idempotency key (repeating with same key returns same lease without bumping token).
   * @param leaseMs - lease duration in milliseconds.
   * @returns claimed TaskEnvelope with lease.
   */
  claim(taskId: string, workerId: string, operationId: string, leaseMs = 60_000): TaskEnvelope {
    return this.runIdempotent(operationId, 'claim', { taskId, workerId, leaseMs }, () => {
      this.store.transaction(() => {
        this.reapExpiredLeasesForTask(taskId)
        const task = this.getTask(taskId)
        if (task.state !== 'open') {
          throw new AgentOsError('AGENTOS_TASK_STATE_INVALID', `任务状态 ${task.state} 不可领取（仅 open 可领取）`, { taskId, state: task.state })
        }
        if (this.allowScopeDispatch !== undefined) {
          const permitted = this.allowScopeDispatch(task, workerId)
          if (!permitted.ok) {
            throw new AgentOsError('AGENTOS_NETWORK_CONSENT_REQUIRED', permitted.reason ?? '当前 scope/能力白名单不允许领取', { taskId })
          }
        }
        const token = this.bumpFencingToken(taskId)
        const nowMs = this.now()
        const lease: TaskLease = {
          owner: workerId,
          fencingToken: token,
          expiresAt: toIso(nowMs + Math.max(1000, leaseMs)),
        }
        task.lease = lease
        this.applyTransition(task, 'leased')
        this.save(task)
        this.store.db.prepare('UPDATE tasks SET lease_expires_ms = ? WHERE task_id = ?').run(Date.parse(lease.expiresAt), taskId)
        this.audit?.append('task.claimed', { taskId, workerId, fencingToken: token }, 'system', nowMs)
      })
      return this.getTask(taskId)
    })
  }

  /**
   * Move a leased task into `in_progress` (worker started work).
   * @param taskId - task id.
   * @param workerId - lease owner.
   * @param fencingToken - current fencing token.
   * @returns updated task in `in_progress`.
   */
  startTask(taskId: string, workerId: string, fencingToken: number): TaskEnvelope {
    const task = this.getTask(taskId)
    if (task.state !== 'leased' && task.state !== 'in_progress') {
      throw new AgentOsError('AGENTOS_TASK_STATE_INVALID', `任务状态 ${task.state} 不能启动`)
    }
    this.assertFreshLease(task, workerId, fencingToken)
    if (task.state === 'leased') {
      this.applyTransition(task, 'in_progress')
      this.save(task)
    }
    return task
  }

  /**
    * Submit a task result (requires latest fencing token, valid unexpired lease, and idempotent operationId). Old fencing tokens are
    * rejected with `AGENTOS_FENCING_STALE`; repeated identical `operationId` submissions return the original result without
    * re-execution.
   * @param taskId - task id.
   * @param workerId - submitting worker id.
   * @param fencingToken - fencing token from claim.
   * @param result - result artifacts, evidence, and optional precomputed digest.
   * @param operationId - idempotency key for this submission.
   * @returns task in `submitted` state.
   */
  submit(taskId: string, workerId: string, fencingToken: number, result: TaskResult, operationId: string): TaskEnvelope {
    const payloadDigest = sha256Hex(canonicalJson({ taskId, workerId, fencingToken, resultDigest: result.digest }))
    const prior = this.getOperation(operationId)
    if (prior !== undefined) {
      if (prior.kind !== 'submit' || prior.requestDigest !== payloadDigest) {
        throw new AgentOsError('AGENTOS_OPERATION_CONFLICT', `operationId ${operationId} 已用于不同参数的请求`)
      }
      if (prior.status === 'completed') {
        return this.getTask(taskId)
      }
    }

    const task = this.getTask(taskId)
    if (task.state !== 'leased' && task.state !== 'in_progress') {
      throw new AgentOsError('AGENTOS_TASK_STATE_INVALID', `任务状态 ${task.state} 不可提交结果`)
    }
    this.assertFreshLease(task, workerId, fencingToken)

    return this.runIdempotent(operationId, 'submit', { taskId, workerId, fencingToken, resultDigest: result.digest }, () => {
      if (task.state === 'leased') this.applyTransition(task, 'in_progress')
      const normalizedResult: TaskResult = {
        artifacts: [...result.artifacts],
        evidence: [...result.evidence],
        digest: result.digest.trim().length > 0 ? result.digest : computeResultDigest(result),
      }
      task.result = normalizedResult
      this.applyTransition(task, 'submitted')
      this.save(task)
      this.audit?.append('task.submitted', { taskId, workerId, fencingToken, resultDigest: normalizedResult.digest }, 'system', this.now())
      return task
    })
  }

  /**
    * Execute an external/distributed side-effecting submission with crash-safe `unknown` semantics: if the call times out or outcome
    * is unknown, record `unknown` and NEVER re-run `execute` blindly on retry — only reconcile via `reconcileUnknownOperation`
    * querying the remote receipt.
   * @param operationId - global idempotency key shared with remote executor.
   * @param timeoutMs - timeout before classifying outcome as `unknown`.
   * @param execute - side-effecting function called at most once per operationId.
   * @returns remote receipt payload when known within timeout or already cached.
   */
  async submitWithUnknownHandling(operationId: string, timeoutMs: number, execute: () => Promise<unknown>): Promise<{ status: 'completed' | 'unknown'; result?: unknown }> {
    const prior = this.getOperation(operationId)
    if (prior !== undefined) {
      if (prior.status === 'completed') {
        return { status: 'completed', result: prior.resultJson !== undefined ? JSON.parse(prior.resultJson) : undefined }
      }
      // Already in-flight/unknown: do NOT invoke execute again (no duplicate side effects!).
      return { status: 'unknown' }
    }
    this.putOperation(operationId, 'submit-remote', sha256Hex(operationId), 'unknown', undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        execute(),
        new Promise<'__TIMEOUT__'>((resolvePromise) => {
          timer = setTimeout(() => { resolvePromise('__TIMEOUT__') }, timeoutMs)
        }),
      ])
      if (result === '__TIMEOUT__') {
        this.audit?.append('task.submit-unknown', { operationId }, 'system', this.now())
        return { status: 'unknown' }
      }
      this.putOperation(operationId, 'submit-remote', sha256Hex(operationId), 'completed', JSON.stringify(result ?? null))
      return { status: 'completed', result }
    } catch (error) {
      // Execution threw after sending or before: outcome remains unknown until receipt reconciliation.
      this.audit?.append('task.submit-error-unknown', { operationId, error: String(error) }, 'system', this.now())
      return { status: 'unknown' }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /**
   * Reconcile an `unknown` operation by querying remote receipt (never re-running the side effect).
   * @param operationId - operation id previously classified as `unknown`.
   * @param queryReceipt - remote receipt lookup returning the receipt or undefined if confirmed absent.
   * @returns `{ status: 'completed' | 'unknown' }` with recovered result when receipt exists.
   */
  reconcileUnknownOperation(operationId: string, queryReceipt: () => unknown): { status: 'completed' | 'unknown'; result?: unknown } {
    const prior = this.getOperation(operationId)
    if (prior !== undefined && prior.status === 'completed') {
      return { status: 'completed', result: prior.resultJson !== undefined ? JSON.parse(prior.resultJson) : undefined }
    }
    const receipt = queryReceipt()
    if (receipt === undefined || receipt === null) {
      return { status: 'unknown' }
    }
    this.putOperation(operationId, prior?.kind ?? 'submit-remote', prior?.requestDigest ?? sha256Hex(operationId), 'completed', JSON.stringify(receipt))
    this.audit?.append('task.submit-reconciled', { operationId }, 'system', this.now())
    return { status: 'completed', result: receipt }
  }

  /**
    * Begin verification (`submitted -> verifying`). Exposed publicly so callers can inspect `verifying` (e.g. to open a dispute)
    * before running `verify`.
   * @param taskId - task id in `submitted`.
   * @returns task in `verifying` state.
   */
  beginVerification(taskId: string): TaskEnvelope {
    const task = this.getTask(taskId)
    if (task.state !== 'submitted') {
      throw new AgentOsError('AGENTOS_TASK_STATE_INVALID', `任务状态 ${task.state} 不能进入验证`)
    }
    this.applyTransition(task, 'verifying')
    this.save(task)
    return task
  }

  /**
    * Run deterministic checks on a task in `submitted`/`verifying` state. Only when every deterministic check passes does the task
    * transition to `accepted`. Otherwise it transitions to `rejected`. Never calls settle (settle is explicit `accepted -> settled`).
   * @param taskId - task id.
   * @param runCheck - optional runner for non-`builtin:` checks (defaults to fail-closed false).
   * @param operationId - idempotency key.
   * @returns updated task in `accepted` or `rejected`.
   */
  async verify(taskId: string, runCheck?: DeterministicCheckRunner, operationId = randomId('ver')): Promise<TaskEnvelope> {
    const prior = this.getOperation(operationId)
    if (prior !== undefined && prior.status === 'completed' && prior.kind === 'verify') {
      return this.getTask(taskId)
    }
    let task = this.getTask(taskId)
    if (task.state === 'submitted') task = this.beginVerification(taskId)
    if (task.state !== 'verifying') {
      throw new AgentOsError('AGENTOS_TASK_STATE_INVALID', `任务状态 ${task.state} 不能验证`)
    }
    const checks = this.getDeterministicChecks(taskId)
    let allPassed = checks.length > 0 && task.acceptanceCriteria.length > 0
    for (const check of checks) {
      let passed = false
      if (check === 'builtin:result-digest') {
        passed = task.result !== undefined && computeResultDigest(task.result) === task.result.digest
      } else if (check === 'builtin:nonempty-evidence') {
        passed = task.result !== undefined && task.result.evidence.length > 0 && task.result.evidence.every(e => e.trim().length > 0)
      } else if (runCheck !== undefined) {
        passed = await runCheck(check, task)
      }
      if (!passed) {
        allPassed = false
        break
      }
    }
    return this.store.transaction(() => {
      const fresh = this.getTask(taskId)
      const nextState: TaskState = allPassed ? 'accepted' : 'rejected'
      this.applyTransition(fresh, nextState)
      this.save(fresh)
      this.putOperation(operationId, 'verify', sha256Hex(canonicalJson({ taskId })), 'completed', JSON.stringify({ state: nextState }))
      this.audit?.append('task.verified', { taskId, passed: allPassed, checkCount: checks.length }, 'system', this.now())
      return fresh
    })
  }

  /**
    * Settle an accepted task (`accepted -> settled`), transferring escrowed credits to the lease owner. Idempotent: repeated calls
    * return the existing receipt.
   * @param taskId - task id in `accepted`.
   * @param operationId - operation id for settlement.
   * @returns `{ task, receipt }` (receipt undefined if task had zero reward).
   */
  settle(taskId: string, operationId = randomId('set')): { task: TaskEnvelope; receipt: CreditReceipt | undefined } {
    return this.store.transaction(() => {
      const task = this.getTask(taskId)
      if (task.state === 'settled' || task.state === 'archived') {
        const lock = this.credits.findLockByTask(taskId)
        const receipt = lock !== undefined ? this.credits.getReceiptForLock(lock.lockId) : undefined
        return { task, receipt }
      }
      if (task.state !== 'accepted') {
        throw new AgentOsError('AGENTOS_TASK_STATE_INVALID', `仅 accepted 任务可结算（当前 ${task.state}）`)
      }
      this.applyTransition(task, 'settled')
      let receipt: CreditReceipt | undefined
      const lock = this.credits.findLockByTask(taskId)
      if (lock !== undefined && task.lease !== undefined) {
        receipt = this.credits.settleLock(lock.lockId, task.lease.owner, operationId)
      }
      this.save(task)
      this.audit?.append('task.settled', { taskId, amount: receipt?.amount ?? 0 }, 'system', this.now())
      return { task, receipt }
    })
  }

  /**
    * Retry a rejected task (`rejected -> open`) respecting maxAttempts (capped at 3). When attempts are exhausted, transitions
    * `rejected -> failed`.
   * @param taskId - rejected task id.
   * @returns updated task (`open` or `failed`).
   */
  retry(taskId: string): TaskEnvelope {
    return this.store.transaction(() => {
      const task = this.getTask(taskId)
      if (task.state !== 'rejected') {
        throw new AgentOsError('AGENTOS_TASK_STATE_INVALID', `仅 rejected 任务可重试（当前 ${task.state}）`)
      }
      const meta = this.getTaskMeta(taskId)
      const maxAttempts = Math.min(LOOP_LIMIT_CEILINGS.maxStepRetries, task.budget.maxAttempts)
      if (meta.attempt >= maxAttempts) {
        this.applyTransition(task, 'failed')
        this.save(task)
        this.releaseLockIfPresent(taskId, 'task-failed', `fail:${taskId}`)
        return this.getTask(taskId)
      }
      task.lease = undefined
      this.store.db.prepare('UPDATE tasks SET attempt = ? WHERE task_id = ?').run(meta.attempt + 1, taskId)
      this.applyTransition(task, 'open')
      this.save(task, meta.attempt + 1)
      return this.getTask(taskId)
    })
  }

  /**
   * Cancel a non-terminal task and release its escrow credits back to payer.
   * @param taskId - task id.
   * @returns cancelled task.
   */
  cancelTask(taskId: string): TaskEnvelope {
    return this.store.transaction(() => {
      const task = this.getTask(taskId)
      if (!NON_TERMINAL_STATES.has(task.state)) {
        throw new AgentOsError('AGENTOS_TASK_STATE_INVALID', `终态任务 ${task.state} 不可取消`)
      }
      if (!TASK_TRANSITIONS[task.state].includes('cancelled')) {
        throw new AgentOsError('AGENTOS_TASK_STATE_INVALID', `状态 ${task.state} 不可取消`)
      }
      this.applyTransition(task, 'cancelled')
      this.save(task)
      this.releaseLockIfPresent(taskId, 'task-cancelled', `cancel:${taskId}`)
      return this.getTask(taskId)
    })
  }

  /**
   * Expire all non-terminal tasks whose `deadline` has passed and unlock their escrows.
   * @param nowMs - clock override.
   * @returns expired task ids.
   */
  expireDue(nowMs: number = this.now()): string[] {
    const candidates = this.listTasks().filter(
      task => NON_TERMINAL_STATES.has(task.state) && task.deadline !== undefined && Date.parse(task.deadline) <= nowMs,
    )
    const expired: string[] = []
    for (const candidate of candidates) {
      this.store.transaction(() => {
        const task = this.getTask(candidate.taskId)
        if (!NON_TERMINAL_STATES.has(task.state)) return
        this.applyTransition(task, 'expired')
        this.save(task)
        this.releaseLockIfPresent(task.taskId, 'task-expired', `expire:${task.taskId}`)
        expired.push(task.taskId)
      })
    }
    return expired
  }

  /**
   * Archive a settled task (`settled -> archived`).
   * @param taskId - settled task id.
   * @returns archived task.
   */
  archive(taskId: string): TaskEnvelope {
    const task = this.getTask(taskId)
    if (task.state !== 'settled') {
      throw new AgentOsError('AGENTOS_TASK_STATE_INVALID', `仅 settled 任务可归档（当前 ${task.state}）`)
    }
    this.applyTransition(task, 'archived')
    this.save(task)
    return task
  }

  /**
    * Atomically split a parent task into child tasks. Enforces `maxSubtaskDepth` (default 2: root depth 1, child depth 2). Any child
    * validation/lock failure rolls back the entire split so no orphan children are created.
   * @param parentTaskId - parent task id.
   * @param childInputs - child task definitions.
   * @param operationId - idempotency key for the split.
   * @returns created and published child tasks.
   */
  split(parentTaskId: string, childInputs: readonly CreateTaskInput[], operationId: string): TaskEnvelope[] {
    return this.runIdempotent(operationId, 'split', { parentTaskId, count: childInputs.length }, () => {
      return this.store.transaction(() => {
        const parent = this.getTask(parentTaskId)
        if (['archived', 'cancelled', 'expired', 'failed'].includes(parent.state)) {
          throw new AgentOsError('AGENTOS_TASK_STATE_INVALID', `父任务状态 ${parent.state} 不可拆分`)
        }
        const parentMeta = this.getTaskMeta(parentTaskId)
        if (parentMeta.depth + 1 > this.limits.maxSubtaskDepth) {
          throw new AgentOsError('AGENTOS_TASK_DEPTH_EXCEEDED', `拆分子任务深度 ${String(parentMeta.depth + 1)} 超过 maxSubtaskDepth=${String(this.limits.maxSubtaskDepth)}`)
        }
        const children: TaskEnvelope[] = []
        for (const childInput of childInputs) {
          const created = this.createTask({
            ...childInput,
            parentTaskId: parent.taskId,
            rootTaskId: parent.rootTaskId,
            scope: childInput.scope ?? parent.scope,
            visibility: childInput.visibility ?? parent.visibility,
            createdBy: childInput.createdBy || parent.createdBy,
          })
          children.push(this.publishTask(created.taskId, `${operationId}:publish:${created.taskId}`))
        }
        this.audit?.append('task.split', { parentTaskId, childCount: children.length, childTaskIds: children.map(c => c.taskId) }, 'system', this.now())
        return children
      })
    })
  }

  /**
    * Merge child task results into the parent once all non-excluded children have reached accepted/settled/archived. When children
    * are still running or failed (and not excluded), returns `merged: false` without touching parent state.
   * @param parentTaskId - parent task id.
   * @param excludeTaskIds - optional child task ids intentionally excluded from merge.
   * @returns merge outcome and (when merged) updated parent.
   */
  merge(parentTaskId: string, excludeTaskIds: readonly string[] = []): MergeResult {
    const parent = this.getTask(parentTaskId)
    const excluded = new Set(excludeTaskIds)
    const children = this.listTasks({ parentTaskId }).filter(c => !excluded.has(c.taskId))
    const pendingTaskIds = children
      .filter(c => !['accepted', 'settled', 'archived', 'failed', 'cancelled', 'expired'].includes(c.state))
      .map(c => c.taskId)
    const failedTaskIds = children
      .filter(c => ['failed', 'cancelled', 'expired'].includes(c.state))
      .map(c => c.taskId)

    if (children.length === 0 || pendingTaskIds.length > 0 || failedTaskIds.length > 0) {
      const digest = computeResultDigest({ artifacts: [], evidence: [] })
      return {
        merged: false,
        pendingTaskIds,
        failedTaskIds,
        aggregatedEvidence: [],
        aggregatedArtifacts: [],
        digest,
        parentState: parent.state,
      }
    }

    const artifacts: ArtifactRef[] = []
    const seenRefs = new Set<string>()
    const evidence: string[] = []
    for (const child of children) {
      for (const art of child.result?.artifacts ?? []) {
        if (!seenRefs.has(art.ref)) {
          seenRefs.add(art.ref)
          artifacts.push(art)
        }
      }
      for (const ev of child.result?.evidence ?? []) {
        evidence.push(`[${child.taskId}] ${ev}`)
      }
    }
    const mergedResult: TaskResult = { artifacts, evidence, digest: computeResultDigest({ artifacts, evidence }) }

    return this.store.transaction(() => {
      const current = this.getTask(parentTaskId)
      current.result = mergedResult
      if (current.state === 'leased') {
        this.applyTransition(current, 'in_progress')
      }
      if (current.state === 'in_progress') {
        this.applyTransition(current, 'submitted')
      } else if (!['submitted', 'verifying', 'accepted', 'settled'].includes(current.state)) {
        throw new AgentOsError('AGENTOS_TASK_STATE_INVALID', `父任务状态 ${current.state} 无法合并提交`)
      }
      this.save(current)
      this.audit?.append('task.merged', { parentTaskId, childCount: children.length }, 'system', this.now())
      return {
        merged: true,
        pendingTaskIds: [],
        failedTaskIds: [],
        aggregatedEvidence: evidence,
        aggregatedArtifacts: artifacts,
        digest: mergedResult.digest,
        parentState: current.state,
      }
    })
  }

  /**
   * Register a juror eligible for dispute voting if reputation meets threshold.
   * @param jurorId - juror agent/user identifier.
   * @param reputation - reputation score (must be >= minJurorReputation to vote).
   */
  registerJuror(jurorId: string, reputation: number): void {
    this.store.db.prepare('INSERT OR REPLACE INTO jurors (juror_id, reputation) VALUES (?, ?)').run(jurorId, reputation)
  }

  /**
   * Open a dispute from `verifying` (`verifying -> disputed`) and freeze escrow credits.
   * @param taskId - task id in `verifying`.
   * @param raisedBy - party opening dispute.
   * @param reason - dispute reason text.
   * @param options - optional arbiters, panel size, and timeout ms.
   * @returns created DisputeRecord.
   */
  openDispute(
    taskId: string,
    raisedBy: string,
    reason: string,
    options: { arbiters?: readonly string[]; panelSize?: number; timeoutMs?: number } = {},
  ): DisputeRecord {
    return this.store.transaction(() => {
      const task = this.getTask(taskId)
      if (task.state !== 'verifying') {
        throw new AgentOsError('AGENTOS_TASK_STATE_INVALID', `仅 verifying 任务可进入争议（当前 ${task.state}）`)
      }
      const lock = this.credits.findLockByTask(taskId)
      const payer = task.createdBy
      const payee = task.lease?.owner ?? ''
      let panelSize: number = DISPUTE_RULES.defaultPanelSize
      if (options.panelSize !== undefined && options.panelSize >= 1) {
        panelSize = options.panelSize % 2 === 0 ? options.panelSize + 1 : options.panelSize
      }
      const timeoutMs = options.timeoutMs ?? DISPUTE_RULES.defaultTimeoutMs
      const createdAtMs = this.now()
      if (lock !== undefined) {
        this.credits.freezeLock(lock.lockId, `freeze:${taskId}`)
      }
      this.applyTransition(task, 'disputed')
      this.save(task)
      const dispute: DisputeRecord = {
        taskId,
        raisedBy,
        reason,
        payer,
        payee,
        amount: lock?.amount ?? 0,
        panelSize,
        publisherVerdict: undefined,
        votes: [],
        arbiters: [...(options.arbiters ?? [])],
        state: 'open',
        resolutionReason: undefined,
        deadlineMs: createdAtMs + timeoutMs,
        createdAt: toIso(createdAtMs),
      }
      this.saveDispute(dispute)
      this.audit?.append('dispute.opened', { taskId, raisedBy, frozenAmount: dispute.amount }, 'system', this.now())
      return dispute
    })
  }

  /**
   * Read dispute record for a task.
   * @param taskId - task id.
   * @returns DisputeRecord or undefined.
   */
  getDispute(taskId: string): DisputeRecord | undefined {
    const row: unknown = this.store.db.prepare('SELECT json FROM disputes WHERE task_id = ?').get(taskId)
    if (!isRecord(row)) return undefined
    return JSON.parse(String(row['json'])) as DisputeRecord
  }

  /**
    * Publisher's first-instance verdict on a dispute ("争议先发布方判"): when the publisher sides with the payee, resolves immediately to
    * payee; when publisher rules against payee, records `publisherVerdict = 'payer'` and leaves the dispute open for payee appeal via
    * jury vote or designated arbiter (never auto-refunds over an active dispute without worker position unless publisher accepts).
   * @param taskId - disputed task id.
   * @param verdict - `'payee'` (accept work) or `'payer'` (reject work, await appeal/jury).
   * @returns updated dispute action result.
   */
  publisherVerdict(taskId: string, verdict: 'payee' | 'payer'): DisputeActionResult {
    return this.store.transaction(() => {
      const dispute = this.mustOpenDispute(taskId)
      if (verdict === 'payee') {
        const next = { ...dispute, publisherVerdict: 'payee' as const }
        return this.resolveDisputeRecord(next, 'payee', 'publisher-accepted-work')
      }
      const next = { ...dispute, publisherVerdict: 'payer' as const }
      this.saveDispute(next)
      this.audit?.append('dispute.publisher-verdict-payer', { taskId }, 'system', this.now())
      const task = this.getTask(taskId)
      return { dispute: next, decided: false, taskState: task.state }
    })
  }

  /**
    * Cast a jury vote applying fixed rules: registered juror, reputation >= 50, recusal (cannot be payer, payee, or dispute
    * initiator's party position), one vote per juror, weight = 1, strict-majority-of-panel quorum.
   * @param taskId - disputed task id.
   * @param jurorId - voting juror id.
   * @param vote - `'payee'` (for worker) or `'payer'` (for publisher).
   * @returns updated dispute outcome.
   */
  castVote(taskId: string, jurorId: string, vote: 'payee' | 'payer'): DisputeActionResult {
    return this.store.transaction(() => {
      const dispute = this.mustOpenDispute(taskId)
      const jurorRow: unknown = this.store.db.prepare('SELECT reputation FROM jurors WHERE juror_id = ?').get(jurorId)
      const reputation = isRecord(jurorRow) ? Number(jurorRow['reputation']) : -1
      if (reputation < DISPUTE_RULES.minJurorReputation) {
        throw new AgentOsError('AGENTOS_VOTE_RULE_REJECTED', `陪审资格不足：信誉分 ${String(reputation)} < ${String(DISPUTE_RULES.minJurorReputation)}`)
      }
      if (jurorId === dispute.payer || jurorId === dispute.payee) {
        throw new AgentOsError('AGENTOS_VOTE_RULE_REJECTED', '回避规则：争议双方不得担任陪审投票')
      }
      if (dispute.votes.some(v => v.jurorId === jurorId)) {
        throw new AgentOsError('AGENTOS_VOTE_RULE_REJECTED', '一人一票：该陪审员已投过票')
      }
      const next: DisputeRecord = {
        ...dispute,
        votes: [...dispute.votes, { jurorId, vote, weight: DISPUTE_RULES.weightPerJuror }],
      }
      const threshold = Math.floor(next.panelSize / 2) + 1
      const payeeVotes = next.votes.filter(v => v.vote === 'payee').length
      const payerVotes = next.votes.filter(v => v.vote === 'payer').length
      if (payeeVotes >= threshold) {
        return this.resolveDisputeRecord(next, 'payee', 'jury-majority')
      }
      if (payerVotes >= threshold) {
        return this.resolveDisputeRecord(next, 'payer', 'jury-majority')
      }
      this.saveDispute(next)
      return { dispute: next, decided: false, taskState: 'disputed' }
    })
  }

  /**
   * Cast a designated arbiter's verdict (arbiter must be in dispute.arbiters allowlist).
   * @param taskId - disputed task id.
   * @param arbiterId - designated arbiter identifier.
   * @param verdict - winning party (`'payee'` or `'payer'`).
   * @returns updated dispute outcome.
   */
  castArbiterVerdict(taskId: string, arbiterId: string, verdict: 'payee' | 'payer'): DisputeActionResult {
    return this.store.transaction(() => {
      const dispute = this.mustOpenDispute(taskId)
      if (!dispute.arbiters.includes(arbiterId)) {
        throw new AgentOsError('AGENTOS_VOTE_RULE_REJECTED', `裁判 ${arbiterId} 不在指定裁判名单内`)
      }
      const next = { ...dispute, arbitratorVerdict: verdict }
      return this.resolveDisputeRecord(next, verdict, 'designated-arbiter')
    })
  }

  /**
    * Sweep open disputes past their `deadlineMs` without majority decision: freezes credit locks permanently pending human review and
    * emits notifications to BOTH users (payer and payee) — credits are never lost or arbitrarily awarded.
   * @param nowMs - clock override.
   * @returns notifications emitted in this sweep.
   */
  sweepDisputeDeadlines(nowMs: number = this.now()): FrozenNotification[] {
    const rows: unknown = this.store.db.prepare('SELECT json FROM disputes').all()
    if (!Array.isArray(rows)) return []
    const emitted: FrozenNotification[] = []
    for (const item of rows) {
      if (!isRecord(item)) continue
      const dispute = JSON.parse(String(item['json'])) as DisputeRecord
      if (dispute.state !== 'open' || nowMs < dispute.deadlineMs) continue
      // Check if a majority already exists before freezing.
      const threshold = Math.floor(dispute.panelSize / 2) + 1
      if (dispute.votes.filter(v => v.vote === 'payee').length >= threshold || dispute.votes.filter(v => v.vote === 'payer').length >= threshold) {
        continue
      }
      this.store.transaction(() => {
        const lock = this.credits.findLockByTask(dispute.taskId)
        if (lock !== undefined && lock.state === 'locked') {
          this.credits.freezeLock(lock.lockId, `deadline-freeze:${dispute.taskId}`)
        }
        const frozenDispute: DisputeRecord = { ...dispute, state: 'frozen', resolutionReason: 'jury-deadline-no-majority' }
        this.saveDispute(frozenDispute)
        const notifications: FrozenNotification[] = [
          { taskId: dispute.taskId, recipient: dispute.payer, role: 'payer', frozenAmount: dispute.amount, reason: '争议投票超时未达多数，积分已冻结待双方协商', createdAt: toIso(nowMs) },
          { taskId: dispute.taskId, recipient: dispute.payee, role: 'payee', frozenAmount: dispute.amount, reason: '争议投票超时未达多数，积分已冻结待双方协商', createdAt: toIso(nowMs) },
        ]
        for (const notice of notifications) {
          this.store.db.prepare('INSERT INTO dispute_notifications (task_id, recipient, role, json, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(dispute.taskId, notice.recipient, notice.role, JSON.stringify(notice), notice.createdAt)
          emitted.push(notice)
        }
        this.audit?.append('dispute.frozen', { taskId: dispute.taskId, frozenAmount: dispute.amount }, 'system', nowMs)
        this.onDisputeFrozen?.(notifications)
      })
    }
    return emitted
  }

  /**
   * List frozen-dispute notifications (for testing/verification).
   * @returns all recorded FrozenNotification records.
   */
  listFrozenNotifications(): FrozenNotification[] {
    const rows: unknown = this.store.db.prepare('SELECT json FROM dispute_notifications ORDER BY id ASC').all()
    if (!Array.isArray(rows)) return []
    return rows.filter(isRecord).map(r => JSON.parse(String(r['json'])) as FrozenNotification)
  }

  private resolveDisputeRecord(dispute: DisputeRecord, winner: 'payee' | 'payer', reason: string): DisputeActionResult {
    const lock = this.credits.findLockByTask(dispute.taskId)
    const task = this.getTask(dispute.taskId)
    if (winner === 'payee') {
      if (lock !== undefined) this.credits.unfreezeLock(lock.lockId, `unfreeze:${dispute.taskId}`)
      if (task.state === 'disputed') {
        this.applyTransition(task, 'accepted')
        this.save(task)
      }
      const updated: DisputeRecord = { ...dispute, state: 'resolved-payee', resolutionReason: reason }
      this.saveDispute(updated)
      this.audit?.append('dispute.resolved', { taskId: dispute.taskId, winner, reason }, 'system', this.now())
      return { dispute: updated, decided: true, taskState: task.state }
    }
    if (lock !== undefined) {
      this.credits.unfreezeLock(lock.lockId, `unfreeze-refund:${dispute.taskId}`)
      this.credits.unlockLock(lock.lockId, 'dispute-rejected-refund', `refund:${dispute.taskId}`)
    }
    if (task.state === 'disputed') {
      this.applyTransition(task, 'rejected')
      this.save(task)
    }
    const updated: DisputeRecord = { ...dispute, state: 'resolved-payer', resolutionReason: reason }
    this.saveDispute(updated)
    this.audit?.append('dispute.resolved', { taskId: dispute.taskId, winner, reason }, 'system', this.now())
    return { dispute: updated, decided: true, taskState: task.state }
  }

  private mustOpenDispute(taskId: string): DisputeRecord {
    const dispute = this.getDispute(taskId)
    if (dispute === undefined) throw new AgentOsError('AGENTOS_TASK_NOT_FOUND', `任务 ${taskId} 无争议记录`)
    if (dispute.state !== 'open') {
      throw new AgentOsError('AGENTOS_VOTE_RULE_REJECTED', `争议已结束或冻结（状态 ${dispute.state}），不再接受投票`)
    }
    return dispute
  }

  private assertFreshLease(task: TaskEnvelope, workerId: string, fencingToken: number): void {
    const lease = task.lease
    if (lease === undefined || lease.owner !== workerId) {
      throw new AgentOsError('AGENTOS_LEASE_INVALID', `提交者 ${workerId} 不持有任务 ${task.taskId} 的租约`)
    }
    const currentToken = this.getCurrentFencingToken(task.taskId)
    if (fencingToken !== lease.fencingToken || fencingToken !== currentToken) {
      throw new AgentOsError('AGENTOS_FENCING_STALE', `过期 fencingToken ${String(fencingToken)}（当前有效 ${String(currentToken)}），拒绝旧持有者提交`)
    }
    if (Date.parse(lease.expiresAt) <= this.now()) {
      throw new AgentOsError('AGENTOS_LEASE_EXPIRED', `租约已过期（expiresAt=${lease.expiresAt}）`)
    }
  }

  private reapExpiredLeasesForTask(taskId: string): void {
    const task = this.getTask(taskId)
    if ((task.state !== 'leased' && task.state !== 'in_progress') || task.lease === undefined) return
    if (Date.parse(task.lease.expiresAt) > this.now()) return
    // Lease expiry returns task to open for a new lease; next claim bumps fencing token
    // so the old holder's submissions fail with AGENTOS_FENCING_STALE.
    task.lease = undefined
    task.state = 'open'
    this.save(task)
    this.audit?.append('task.lease-expired-reopen', { taskId }, 'system', this.now())
  }

  private releaseLockIfPresent(taskId: string, reason: string, operationId: string): void {
    const lock = this.credits.findLockByTask(taskId)
    if (lock !== undefined && (lock.state === 'locked' || lock.state === 'frozen')) {
      if (lock.state === 'frozen') this.credits.unfreezeLock(lock.lockId, `${operationId}:unfreeze`)
      this.credits.unlockLock(lock.lockId, reason, operationId)
    }
  }

  private applyTransition(task: TaskEnvelope, to: TaskState): void {
    if (!TASK_TRANSITIONS[task.state].includes(to)) {
      throw new AgentOsError('AGENTOS_TASK_STATE_INVALID', `非法任务状态迁移：${task.state} → ${to}`, { from: task.state, to })
    }
    task.state = to
    task.updatedAt = toIso(this.now())
  }

  private save(task: TaskEnvelope, attemptOverride?: number): void {
    const existingMeta = this.getTaskMeta(task.taskId)
    const attempt = attemptOverride ?? existingMeta.attempt
    this.store.db.prepare('UPDATE tasks SET state = ?, lease_expires_ms = ?, json = ?, updated_at = ? WHERE task_id = ?')
      .run(
        task.state,
        task.lease !== undefined ? Date.parse(task.lease.expiresAt) : null,
        JSON.stringify(task),
        task.updatedAt,
        task.taskId,
      )
    this.store.db.prepare('UPDATE tasks SET attempt = ? WHERE task_id = ?').run(attempt, task.taskId)
  }

  private persistTask(task: TaskEnvelope, depth: number, attempt: number): void {
    this.store.db.prepare('INSERT INTO tasks (task_id, root_task_id, parent_task_id, state, depth, attempt, lease_expires_ms, json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)')
      .run(
        task.taskId,
        task.rootTaskId,
        task.parentTaskId ?? null,
        task.state,
        depth,
        attempt,
        JSON.stringify(task),
        task.createdAt,
        task.updatedAt,
      )
  }

  private bumpFencingToken(taskId: string): number {
    this.store.db.prepare('UPDATE task_fencing SET token = token + 1 WHERE task_id = ?').run(taskId)
    return this.getCurrentFencingToken(taskId)
  }

  private getCurrentFencingToken(taskId: string): number {
    const row: unknown = this.store.db.prepare('SELECT token FROM task_fencing WHERE task_id = ?').get(taskId)
    return isRecord(row) ? Number(row['token']) : 0
  }

  private saveDispute(dispute: DisputeRecord): void {
    this.store.db.prepare('INSERT OR REPLACE INTO disputes (task_id, json) VALUES (?, ?)').run(dispute.taskId, JSON.stringify(dispute))
  }

  private getOperation(operationId: string): {
    kind: string
    requestDigest: string
    status: string
    resultJson: string | undefined
  } | undefined {
    const row: unknown = this.store.db.prepare('SELECT kind, request_digest, status, result_json FROM operations WHERE operation_id = ?').get(operationId)
    if (!isRecord(row)) return undefined
    return {
      kind: String(row['kind']),
      requestDigest: String(row['request_digest']),
      status: String(row['status']),
      resultJson: optionalText(row['result_json']),
    }
  }

  private putOperation(operationId: string, kind: string, requestDigest: string, status: string, resultJson: string | undefined): void {
    this.store.db.prepare('INSERT OR REPLACE INTO operations (operation_id, kind, request_digest, status, result_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(operationId, kind, requestDigest, status, resultJson ?? null, toIso(this.now()))
  }

  private runIdempotent<T>(operationId: string, kind: string, payload: unknown, fn: () => T): T {
    const digest = sha256Hex(canonicalJson(payload))
    return this.store.transaction(() => {
      const prior = this.getOperation(operationId)
      if (prior !== undefined) {
        if (prior.kind !== kind || prior.requestDigest !== digest) {
          throw new AgentOsError('AGENTOS_OPERATION_CONFLICT', `operationId ${operationId} 已绑定不同操作或参数`)
        }
        if (prior.status === 'completed' && prior.resultJson !== undefined) {
          return JSON.parse(prior.resultJson) as T
        }
      }
      const result = fn()
      this.putOperation(operationId, kind, digest, 'completed', JSON.stringify(result ?? null))
      return result
    })
  }
}


