/**
 * TeamAgent execution workers: platform workers, Docker sandboxes and local
 * runners with registration, heartbeat, drain state and deterministic selection.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/workers
 */

import { isRecord, type AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import { failTeam, requireText, uniqueTextList } from './errors.ts'
import { TeamStateFile } from './io.ts'

/** Supported worker deployment kinds. */
export type TeamWorkerKind = 'platform' | 'docker' | 'local'

/** Worker availability state. */
export type TeamWorkerStatus = 'online' | 'offline' | 'draining'

/** Registered TeamAgent execution worker. */
export interface TeamWorker {
  /** Worker identifier. */
  readonly id: string
  /** Deployment kind. */
  readonly kind: TeamWorkerKind
  /** Display name. */
  readonly name: string
  /** Optional endpoint or local machine label. */
  readonly endpoint?: string
  /** Capability tags advertised by the worker. */
  readonly capabilities: readonly string[]
  /** Free-form worker labels. */
  readonly labels: Readonly<Record<string, string>>
  /** Maximum concurrent node executions. */
  readonly maxConcurrency: number
  /** Current in-flight executions. */
  readonly running: number
  /** Availability state. */
  readonly status: TeamWorkerStatus
  /** Last heartbeat ISO time. */
  readonly lastHeartbeatAt: string
  /** Registration ISO time. */
  readonly registeredAt: string
}

/** Input to register or update a worker. */
export interface TeamWorkerInput {
  /** Worker identifier. */
  readonly id: string
  /** Deployment kind. */
  readonly kind: TeamWorkerKind
  /** Display name. */
  readonly name: string
  /** Optional endpoint. */
  readonly endpoint?: string
  /** Capability tags. */
  readonly capabilities?: readonly string[]
  /** Optional labels. */
  readonly labels?: Readonly<Record<string, string>>
  /** Maximum concurrent executions (default 2). */
  readonly maxConcurrency?: number
}

/** Worker selection constraints. */
export interface TeamWorkerSelection {
  /** Capabilities that must all be present. */
  readonly capabilities?: readonly string[]
  /** Preferred worker kind when multiple workers qualify. */
  readonly preferredKind?: TeamWorkerKind
}

const WORKER_KINDS: readonly TeamWorkerKind[] = ['platform', 'docker', 'local']
const WORKER_STATUSES: readonly TeamWorkerStatus[] = ['online', 'offline', 'draining']

function normalizeLabels(value: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value ?? {})) {
    const name = requireText(key, 'worker.labels.key')
    if (typeof raw !== 'string') failTeam('AGENTOS_TEAMAGENT_INVALID', `worker.labels.${name} 必须为字符串`)
    out[name] = raw
  }
  return out
}

/**
 * Durable worker registry with heartbeats and deterministic load-aware selection.
 */
export class TeamWorkerRegistry {
  private readonly state: TeamStateFile<{ items: TeamWorker[] }>
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number
  private items: TeamWorker[]

  /**
   * Open the worker registry.
   * @param filePath - JSON state file path.
   * @param audit - optional shared host audit ledger.
   * @param now - injectable clock returning epoch milliseconds.
   */
  constructor(filePath: string, audit?: AuditLedger, now: () => number = Date.now) {
    this.state = new TeamStateFile(filePath, 'teamagent.workers', () => ({ items: [] }))
    this.audit = audit
    this.now = now
    const loaded = this.state.load()
    this.items = Array.isArray(loaded.items) ? loaded.items : []
  }

  /**
   * List registered workers.
   * @returns worker snapshots.
   */
  list(): readonly TeamWorker[] {
    return [...this.items]
  }

  /**
   * Get one registered worker.
   * @param workerId - worker identifier.
   * @returns worker snapshot.
   */
  get(workerId: string): TeamWorker {
    const found = this.items.find(item => item.id === workerId)
    if (found === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `执行机不存在：${workerId}`, { workerId })
    return found
  }

  /**
   * Register a worker or refresh an existing registration.
   * @param input - worker definition.
   * @returns persisted worker.
   */
  register(input: TeamWorkerInput): TeamWorker {
    const id = requireText(input.id, 'worker.id')
    if (!WORKER_KINDS.includes(input.kind)) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', `不支持的执行机类型：${input.kind}`, { workerId: id })
    }
    const maxConcurrency = input.maxConcurrency ?? 2
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 64) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', 'worker.maxConcurrency 必须为 1-64 的整数', { workerId: id })
    }
    const stamp = new Date(this.now()).toISOString()
    const existing = this.items.find(item => item.id === id)
    const worker: TeamWorker = {
      id,
      kind: input.kind,
      name: requireText(input.name, 'worker.name'),
      ...(input.endpoint !== undefined ? { endpoint: input.endpoint.trim() } : {}),
      capabilities: uniqueTextList(input.capabilities ?? [], 'worker.capabilities'),
      labels: normalizeLabels(input.labels),
      maxConcurrency,
      running: existing?.running ?? 0,
      status: existing?.status === 'draining' ? 'draining' : 'online',
      lastHeartbeatAt: stamp,
      registeredAt: existing?.registeredAt ?? stamp,
    }
    if (existing === undefined) this.items.push(worker)
    else this.items = this.items.map(item => (item.id === id ? worker : item))
    this.persist()
    this.audit?.append('teamagent.worker.register', { workerId: id, kind: worker.kind, maxConcurrency }, 'system')
    return worker
  }

  /**
   * Record a heartbeat for a worker and mark it online unless draining.
   * @param workerId - worker identifier.
   * @returns updated worker.
   */
  heartbeat(workerId: string): TeamWorker {
    const worker = this.get(workerId)
    const next: TeamWorker = {
      ...worker,
      lastHeartbeatAt: new Date(this.now()).toISOString(),
      status: worker.status === 'draining' ? 'draining' : 'online',
    }
    this.replace(next)
    this.persist()
    return next
  }

  /**
   * Change a worker availability status.
   * @param workerId - worker identifier.
   * @param status - new availability status.
   * @returns updated worker.
   */
  setStatus(workerId: string, status: TeamWorkerStatus): TeamWorker {
    if (!WORKER_STATUSES.includes(status)) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', `不支持的执行机状态：${status}`)
    }
    const worker = this.get(workerId)
    const next: TeamWorker = { ...worker, status }
    this.replace(next)
    this.persist()
    this.audit?.append('teamagent.worker.status', { workerId, status }, 'system')
    return next
  }

  /**
   * Select the least-loaded eligible online worker deterministically.
   * @param selection - optional capability and kind preferences.
   * @returns selected worker or undefined when none qualifies.
   */
  select(selection: TeamWorkerSelection = {}): TeamWorker | undefined {
    const required = new Set(selection.capabilities ?? [])
    const eligible = this.items.filter((worker) => {
      if (worker.status !== 'online') return false
      if (worker.running >= worker.maxConcurrency) return false
      for (const capability of required) {
        if (!worker.capabilities.includes(capability)) return false
      }
      return true
    })
    eligible.sort((left, right) => {
      const leftPreferred = selection.preferredKind !== undefined && left.kind === selection.preferredKind ? 0 : 1
      const rightPreferred = selection.preferredKind !== undefined && right.kind === selection.preferredKind ? 0 : 1
      if (leftPreferred !== rightPreferred) return leftPreferred - rightPreferred
      if (left.running !== right.running) return left.running - right.running
      if (left.id < right.id) return -1
      if (left.id > right.id) return 1
      return 0
    })
    return eligible[0]
  }

  /**
   * Increment a worker's in-flight execution count.
   * @param workerId - worker identifier.
   * @returns updated worker.
   */
  acquire(workerId: string): TeamWorker {
    const worker = this.get(workerId)
    if (worker.status !== 'online') {
      failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', `执行机当前不可接收任务：${workerId}`, { workerId })
    }
    if (worker.running >= worker.maxConcurrency) {
      failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', `执行机并发已满：${workerId}`, { workerId })
    }
    const next: TeamWorker = { ...worker, running: worker.running + 1 }
    this.replace(next)
    this.persist()
    return next
  }

  /**
   * Decrement a worker's in-flight execution count.
   * @param workerId - worker identifier.
   * @returns updated worker.
   */
  release(workerId: string): TeamWorker {
    const worker = this.get(workerId)
    const next: TeamWorker = { ...worker, running: Math.max(0, worker.running - 1) }
    this.replace(next)
    this.persist()
    return next
  }

  private replace(next: TeamWorker): void {
    this.items = this.items.map(item => (item.id === next.id ? next : item))
  }

  private persist(): void {
    this.state.save({ items: this.items })
  }
}

/**
 * Validate a persisted worker record shape for callers reading state files directly.
 * @param value - candidate value.
 * @returns true when the object looks like a persisted worker.
 */
export function isTeamWorker(value: unknown): value is TeamWorker {
  return isRecord(value) && typeof value['id'] === 'string' && typeof value['kind'] === 'string'
}
