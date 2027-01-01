/**
 * Execution Broker (v3.4.8 Beta P1-4).
 *
 * Uniformly wraps local process execution, container/sandbox providers, and SSH transports
 * behind one environment descriptor and capability matrix, with one lifecycle:
 * prepare -> exec -> snapshot -> restore -> promote. Policy failures are fail-closed.
 * Risky tasks take automatic LayerFS checkpoints before and after execution, and code
 * generation promotion can require a Rattle proof gate.
 * @module @deepseek-ai/dsh-execution-broker
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

/**
 * Isolation level of an execution environment.
 */
export type IsolationLevel = 'none' | 'process' | 'container' | 'vm'
/**
 * Network policy of an execution environment.
 */
export type NetworkPolicy = 'none' | 'allowlist' | 'egress-proxy' | 'open'
/**
 * Filesystem persistence mode of an execution environment.
 */
export type PersistenceMode = 'ephemeral' | 'workspace' | 'persistent'

/**
 * Capability-matrix row describing one execution environment.
 */
export interface EnvironmentDescriptor {
  readonly id: string
  readonly backend: string
  readonly platform: string
  readonly arch: string
  /** File boundary: e.g. `host`, `workspace-only`, `sandbox`, `remote`. */
  readonly fileBoundaries: string
  readonly network: readonly NetworkPolicy[]
  readonly persistence: PersistenceMode
  readonly snapshot: boolean
  readonly isolation: IsolationLevel
  /** Relative cost tier per minute (0 = free local, higher = more expensive). */
  readonly cost: number
}

/**
 * Backend contract that prepare, exec, snapshot, restore, and promote delegate to.
 */
export interface ExecutionBackend {
  readonly id: string
  readonly descriptor: EnvironmentDescriptor
  health(): Promise<{ ok: boolean; detail?: string }>
  prepare(spec: BrokerPrepareSpec): Promise<BackendHandle>
  exec(handle: BackendHandle, command: string, opts: BrokerExecOptions): Promise<ExecutionResult>
  snapshot(handle: BackendHandle, label: string): Promise<ExecutionSnapshot>
  restore(handle: BackendHandle, snapshotRef: string): Promise<{ manifestHash: string }>
  promote(handle: BackendHandle, snapshotRef: string, targetWorkspace: string, approval: PromotionApproval): Promise<PromotionResult>
}

/**
 * Input for preparing an execution environment.
 */
export interface BrokerPrepareSpec {
  readonly taskId: string
  readonly workspaceDir?: string
  readonly backend?: string
  readonly isolation?: IsolationLevel
  readonly networkPolicy?: NetworkPolicy
  /** Untrusted tasks must land on an isolated backend (container/vm); otherwise fail closed. */
  readonly untrusted?: boolean
  /** Risk tasks take automatic LayerFS checkpoints before and after execution. */
  readonly risk?: boolean
  /** Whether promotion requires a Rattle proof gate when one is attached (default true for code tasks). */
  readonly rattleProofRequired?: boolean
  readonly project?: string
  readonly branch?: string
  readonly agentId?: string
  readonly sessionId?: string
}

/**
 * Options for executing a task in a prepared environment.
 */
export interface BrokerExecOptions {
  readonly cwd?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly env?: Readonly<Record<string, string>>
}

/**
 * Result of one execution-broker command.
 */
export interface ExecutionResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
  readonly durationMs: number
  readonly isolation: IsolationLevel
  readonly backend: string
}

/**
 * Opaque handle to a prepared backend environment.
 */
export interface BackendHandle {
  readonly id: string
  readonly backend: string
  readonly taskId: string
  readonly workspaceDir: string
  readonly descriptor: EnvironmentDescriptor
  readonly backendState?: unknown
}

/**
 * Checkpoint of an execution environment.
 */
export interface ExecutionSnapshot {
  readonly id: string
  readonly label: string
  readonly backend: string
  readonly workspaceDir: string
  readonly manifestHash: string
  readonly fileCount: number
  readonly createdAt: string
}

/**
 * Human approval required before promoting a task result.
 */
export interface PromotionApproval {
  readonly approvedByUser: boolean
  readonly testsPassed: boolean
  readonly summary?: string
  /** Required when promoting over existing workspace files. */
  readonly overwriteExisting?: boolean
  readonly g2ApprovalToken?: string
}

/**
 * Outcome of promoting a task result.
 */
export interface PromotionResult {
  readonly targetWorkspace: string
  readonly snapshotRef: string
  readonly promotedFiles: number
  readonly manifestHash: string
  readonly proofRef?: string
}

/**
 * Handle returned when a broker task is accepted.
 */
export interface ExecutionHandle {
  readonly id: string
  readonly taskId: string
  readonly backend: string
  readonly workspaceDir: string
  readonly descriptor: EnvironmentDescriptor
  readonly untrusted: boolean
  readonly risk: boolean
  readonly preparedAt: string
  readonly checkpointBeforeRef?: string
  readonly checkpointAfterRefs: readonly string[]
}

/**
 * Narrow LayerFS seam for taking and restoring checkpoints.
 */
export interface LayerFsCheckpointBridge {
  checkpoint(input: {
    readonly action: 'save' | 'restore' | 'list'
    readonly project: string
    readonly branch: string
    readonly agentId: string
    readonly label?: string
    readonly state?: unknown
    readonly message?: string
  }, sessionId: string): Promise<{ readonly ok: boolean; readonly error?: { readonly code?: string; readonly message?: string } }>
}

/**
 * Narrow Rattle seam that gates promotion on proof verification.
 */
export interface RattlePromotionGate {
  evaluate(
    candidate: { readonly taskId: string; readonly backend: string; readonly snapshotRef: string },
    bundle: unknown,
  ): { readonly allowed: boolean; readonly proofRef?: string; readonly violations?: readonly unknown[] }
}

/**
 * Configuration for the execution broker service.
 */
export interface ExecutionBrokerConfig {
  /** Directory for local snapshots and broker audit logs; defaults under `.scaffold/execution-broker`. */
  dataDir?: string
  /** Default command timeout in milliseconds (default 30000). */
  defaultTimeoutMs?: number
  /** Require LayerFS checkpointing for risk tasks (default true; missing bridge fails closed). */
  requireCheckpointForRisk?: boolean
  /** Require a Rattle proof gate for promoted code-generation tasks when configured (default true). */
  requireRattleGateForCode?: boolean
}

/**
 * Error raised when the execution broker refuses an operation under policy.
 */
export class ExecutionPolicyError extends HarnessError {
  constructor(code: string, message: string) { super(message, code); this.name = 'ExecutionPolicyError' }
}

declare module '@deepseek-ai/cordis' {
  interface Context { executionBroker: ExecutionBrokerService }
  interface Events {
    /** Emitted for broker lifecycle and policy events. @mode emit
     * @param event - The broker lifecycle event payload.
     */
    'execution/broker/event'(event: { readonly at: string; readonly type: string; readonly taskId?: string; readonly backend?: string; readonly detail?: string }): void
  }
}

/**
 * Recursively hash file names and contents; deterministic for restore verification and tests.
 * @param root - Root directory.
 * @returns The resulting value.
 */
export function hashDirectory(root: string): { manifestHash: string; fileCount: number } {
  const hash = createHash('sha256')
  let fileCount = 0
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const full = join(dir, entry.name)
      const rel = relative(root, full).replaceAll('\\', '/')
      if (entry.isDirectory()) { hash.update(`DIR:${rel}\n`); walk(full) }
      else if (entry.isSymbolicLink()) { hash.update(`LINK:${rel}\n`) }
      else if (entry.isFile()) {
        fileCount += 1
        hash.update(`FILE:${rel}:`).update(readFileSync(full)).update('\n')
      }
    }
  }
  walk(root)
  return { manifestHash: hash.digest('hex'), fileCount }
}

function runCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  env?: Readonly<Record<string, string>>,
  signal?: AbortSignal,
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean; durationMs: number }> {
  return new Promise((resolvePromise) => {
    const startedAt = Date.now()
    const child = spawn('/bin/sh', ['-c', command], {
      cwd, env: { ...process.env, ...(env ?? {}) }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, Math.max(1, timeoutMs))
    const onAbort = () => child.kill('SIGKILL')
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    const finish = (exitCode: number) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolvePromise({ exitCode, stdout, stderr, timedOut, durationMs: Date.now() - startedAt })
    }
    child.on('error', (error) => { stderr += String(error); finish(127) })
    child.on('close', (code) => { finish(code ?? (timedOut ? 124 : 1)) })
  })
}

/** Local host execution backend with directory snapshots. */
export class LocalExecutionBackend implements ExecutionBackend {
  readonly id = 'local'
  readonly descriptor: EnvironmentDescriptor = {
    id: 'local-process', backend: 'local', platform: process.platform, arch: process.arch,
    fileBoundaries: 'host', network: ['none', 'allowlist', 'egress-proxy', 'open'], persistence: 'workspace',
    snapshot: true, isolation: 'process', cost: 0,
  }
  private readonly snapshotDir: string
  private readonly timeoutMs: number
  private readonly workspaceRoot: string

  constructor(options: { readonly snapshotDir: string; readonly workspaceRoot: string; readonly timeoutMs?: number }) {
    this.snapshotDir = options.snapshotDir
    this.workspaceRoot = resolve(options.workspaceRoot)
    this.timeoutMs = options.timeoutMs ?? 30_000
    mkdirSync(this.snapshotDir, { recursive: true })
  }

  health(): Promise<{ ok: boolean; detail?: string }> { return Promise.resolve({ ok: true }) }

  prepare(spec: BrokerPrepareSpec): Promise<BackendHandle> {
    const workspaceDir = resolve(spec.workspaceDir ?? join(this.workspaceRoot, spec.taskId))
    mkdirSync(workspaceDir, { recursive: true })
    return Promise.resolve({ id: `exec-${randomUUID()}`, backend: this.id, taskId: spec.taskId, workspaceDir, descriptor: this.descriptor })
  }

  async exec(handle: BackendHandle, command: string, opts: BrokerExecOptions): Promise<ExecutionResult> {
    const result = await runCommand(command, opts.cwd ?? handle.workspaceDir, opts.timeoutMs ?? this.timeoutMs, opts.env, opts.signal)
    return { ...result, isolation: this.descriptor.isolation, backend: this.id }
  }

  snapshot(handle: BackendHandle, label: string): Promise<ExecutionSnapshot> {
    const id = `snap-${randomUUID()}`
    const target = join(this.snapshotDir, id)
    mkdirSync(target, { recursive: true })
    cpSync(handle.workspaceDir, target, { recursive: true })
    const manifest = hashDirectory(target)
    return Promise.resolve({
      id, label, backend: this.id, workspaceDir: target, manifestHash: manifest.manifestHash, fileCount: manifest.fileCount,
      createdAt: new Date().toISOString(),
    })
  }

  restore(handle: BackendHandle, snapshotRef: string): Promise<{ manifestHash: string }> {
    const source = resolve(this.snapshotDir, snapshotRef)
    const base = resolve(this.snapshotDir)
    if (!(source === base || source.startsWith(`${base}/`)) || !existsSync(source)) {
      throw new ExecutionPolicyError('SNAPSHOT_NOT_FOUND', `Snapshot ${snapshotRef} does not exist for backend local.`)
    }
    rmSync(handle.workspaceDir, { recursive: true, force: true })
    mkdirSync(handle.workspaceDir, { recursive: true })
    cpSync(source, handle.workspaceDir, { recursive: true })
    return Promise.resolve({ manifestHash: hashDirectory(handle.workspaceDir).manifestHash })
  }

  promote(
    _handle: BackendHandle,
    snapshotRef: string,
    targetWorkspace: string,
    approval: PromotionApproval,
  ): Promise<PromotionResult> {
    const source = resolve(this.snapshotDir, snapshotRef)
    const target = resolve(targetWorkspace)
    if (!existsSync(source)) throw new ExecutionPolicyError('SNAPSHOT_NOT_FOUND', `Snapshot ${snapshotRef} does not exist for backend local.`)
    if (existsSync(target) && readdirSync(target).length > 0 && approval.overwriteExisting !== true) {
      throw new ExecutionPolicyError('PROMOTE_REQUIRES_OVERWRITE_APPROVAL', 'Promoting over an existing non-empty workspace requires overwriteExisting approval.')
    }
    mkdirSync(target, { recursive: true })
    cpSync(source, target, { recursive: true })
    const manifest = hashDirectory(target)
    return Promise.resolve({ targetWorkspace: target, snapshotRef, promotedFiles: manifest.fileCount, manifestHash: manifest.manifestHash })
  }
}

/** SSH backend backed by an injectable transport; snapshots operate on the same workspace path (or a local mirror). */
export interface SshTransport {
  exec(
    command: string,
    opts: { cwd: string; timeoutMs: number; env?: Readonly<Record<string, string>>; signal?: AbortSignal },
  ): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut?: boolean; durationMs?: number }>
}

/**
 * Execution backend that runs tasks through SSH execution hosts.
 */
export class SshExecutionBackend implements ExecutionBackend {
  readonly id: string
  readonly descriptor: EnvironmentDescriptor
  private readonly snapshotter: LocalExecutionBackend
  private readonly transport: SshTransport

  constructor(options: {
    readonly id?: string
    readonly transport: SshTransport
    readonly snapshotDir: string
    readonly workspaceRoot: string
    readonly platform?: string
    readonly arch?: string
    readonly timeoutMs?: number
  }) {
    this.id = options.id ?? 'ssh'
    this.descriptor = {
      id: this.id, backend: this.id, platform: options.platform ?? 'linux', arch: options.arch ?? process.arch,
      fileBoundaries: 'remote', network: ['none', 'allowlist', 'egress-proxy', 'open'], persistence: 'workspace',
      snapshot: true, isolation: 'process', cost: 2,
    }
    this.snapshotter = new LocalExecutionBackend({
      snapshotDir: options.snapshotDir, workspaceRoot: options.workspaceRoot,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    })
    this.transport = options.transport
  }

  async health(): Promise<{ ok: boolean; detail?: string }> {
    try {
      const probe = await this.transport.exec('true', { cwd: '.', timeoutMs: 5000 })
      return probe.exitCode === 0 ? { ok: true } : { ok: false, detail: `probe exit ${probe.exitCode}` }
    } catch (error) { return { ok: false, detail: String(error) } }
  }

  async prepare(spec: BrokerPrepareSpec): Promise<BackendHandle> {
    const base = await this.snapshotter.prepare(spec)
    return { ...base, backend: this.id, descriptor: this.descriptor }
  }

  async exec(handle: BackendHandle, command: string, opts: BrokerExecOptions): Promise<ExecutionResult> {
    const startedAt = Date.now()
    const result = await this.transport.exec(command, {
      cwd: opts.cwd ?? handle.workspaceDir, timeoutMs: opts.timeoutMs ?? 30_000,
      ...(opts.env === undefined ? {} : { env: opts.env }),
      ...(opts.signal === undefined ? {} : { signal: opts.signal }),
    })
    return {
      exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, timedOut: result.timedOut ?? false,
      durationMs: result.durationMs ?? Date.now() - startedAt, isolation: this.descriptor.isolation, backend: this.id,
    }
  }

  async snapshot(handle: BackendHandle, label: string): Promise<ExecutionSnapshot> {
    return await this.snapshotter.snapshot({ ...handle, backend: this.id }, label)
  }

  async restore(handle: BackendHandle, snapshotRef: string): Promise<{ manifestHash: string }> {
    return await this.snapshotter.restore(handle, snapshotRef)
  }

  async promote(
    handle: BackendHandle,
    snapshotRef: string,
    targetWorkspace: string,
    approval: PromotionApproval,
  ): Promise<PromotionResult> {
    return await this.snapshotter.promote(handle, snapshotRef, targetWorkspace, approval)
  }
}

/** Minimal structural contract of the AgentOS sandbox provider. */
export interface AgentOsSandboxProviderLike {
  readonly providerId: string
  health(): Promise<{ ok: boolean; detail?: string }>
  provision(input: {
    readonly taskId: string
    readonly baseTemplate: string
    readonly workspaceDir?: string
    readonly isolation: 'process' | 'container'
    readonly networkPolicy: 'none' | 'allowlist' | 'egress-proxy'
    readonly budgetId: string
    readonly ttlMs: number
    readonly externalUntrusted?: boolean
  }): Promise<{ readonly workspaceDir: string } & Record<string, unknown>>
  exec(
    handle: unknown,
    command: string,
    opts?: { cwd?: string; timeoutMs?: number },
  ): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean; durationMs: number }>
  snapshot(handle: unknown, label: string): Promise<{ snapshotRef: string; fileCount: number; manifestDigest: string }>
  rollback?(handle: unknown, snapshotRef?: string): Promise<unknown>
  promote(handle: unknown, diffRef: string, approval: {
    readonly approvedByUser: boolean
    readonly testEvidence: { readonly passed: boolean; readonly summary: string }
    readonly touchesExistingFiles: boolean
    readonly g2ApprovalToken?: string
  }): Promise<{ promotedFiles: number }>
}

/** Adapter wrapping an AgentOS sandbox provider (local snapshot, container, wengcheng) as an ExecutionBackend. */
export class AgentOsSandboxBackend implements ExecutionBackend {
  readonly id: string
  readonly descriptor: EnvironmentDescriptor
  private readonly provider: AgentOsSandboxProviderLike
  private readonly snapshots = new Map<string, {
    snapshotRef: string
    manifestHash: string
    fileCount: number
    handleId: string
    label: string
    createdAt: string
    baseWorkspaceDir?: string
  }>()
  private readonly baseTemplate: string
  private readonly providerIsolation: 'process' | 'container'
  private readonly providerNetwork: 'none' | 'allowlist' | 'egress-proxy'

  constructor(options: {
    readonly id: string
    readonly provider: AgentOsSandboxProviderLike
    readonly isolation: 'process' | 'container'
    readonly baseTemplate?: string
    readonly networkPolicy?: 'none' | 'allowlist' | 'egress-proxy'
    readonly fileBoundaries?: string
  }) {
    this.id = options.id
    this.provider = options.provider
    this.baseTemplate = options.baseTemplate ?? 'default'
    this.providerIsolation = options.isolation
    this.providerNetwork = options.networkPolicy ?? 'none'
    let network: readonly NetworkPolicy[] = ['none']
    if (options.networkPolicy === 'allowlist') network = ['none', 'allowlist']
    else if (options.networkPolicy === 'egress-proxy') network = ['none', 'allowlist', 'egress-proxy']
    this.descriptor = {
      id: options.id, backend: options.id, platform: process.platform, arch: process.arch,
      fileBoundaries: options.fileBoundaries ?? (options.isolation === 'container' ? 'sandbox' : 'workspace-only'),
      network,
      persistence: 'workspace', snapshot: true, isolation: options.isolation, cost: options.isolation === 'container' ? 3 : 1,
    }
  }

  async health(): Promise<{ ok: boolean; detail?: string }> { return await this.provider.health() }

  async prepare(spec: BrokerPrepareSpec): Promise<BackendHandle> {
    const sandbox = await this.provider.provision({
      taskId: spec.taskId, baseTemplate: this.baseTemplate, ...(spec.workspaceDir === undefined ? {} : { workspaceDir: spec.workspaceDir }),
      isolation: this.providerIsolation, networkPolicy: this.providerNetwork, budgetId: spec.taskId, ttlMs: 300_000,
      ...(spec.untrusted === true ? { externalUntrusted: true } : {}),
    })
    return { id: `sbx-${randomUUID()}`, backend: this.id, taskId: spec.taskId, workspaceDir: sandbox.workspaceDir, descriptor: this.descriptor, backendState: sandbox }
  }

  async exec(handle: BackendHandle, command: string, opts: BrokerExecOptions): Promise<ExecutionResult> {
    const result = await this.provider.exec(handle.backendState, command, {
      ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }), timeoutMs: opts.timeoutMs ?? 30_000,
    })
    return { ...result, isolation: this.descriptor.isolation, backend: this.id }
  }

  async snapshot(handle: BackendHandle, label: string): Promise<ExecutionSnapshot> {
    const snap = await this.provider.snapshot(handle.backendState, label)
    const record = {
      snapshotRef: snap.snapshotRef, manifestHash: snap.manifestDigest, fileCount: snap.fileCount,
      handleId: handle.id, label, createdAt: new Date().toISOString(),
    }
    this.snapshots.set(snap.snapshotRef, record)
    return {
      id: snap.snapshotRef, label, backend: this.id, workspaceDir: handle.workspaceDir,
      manifestHash: snap.manifestDigest, fileCount: snap.fileCount, createdAt: record.createdAt,
    }
  }

  async restore(handle: BackendHandle, snapshotRef: string): Promise<{ manifestHash: string }> {
    const record = this.snapshots.get(snapshotRef)
    if (record === undefined) throw new ExecutionPolicyError('SNAPSHOT_NOT_FOUND', `Snapshot ${snapshotRef} is unknown to backend ${this.id}.`)
    if (this.provider.rollback === undefined) throw new ExecutionPolicyError('RESTORE_UNSUPPORTED', `Provider ${this.id} does not support rollback.`)
    await this.provider.rollback(handle.backendState, snapshotRef)
    return { manifestHash: record.manifestHash }
  }

  async promote(
    handle: BackendHandle,
    snapshotRef: string,
    targetWorkspace: string,
    approval: PromotionApproval,
  ): Promise<PromotionResult> {
    const record = this.snapshots.get(snapshotRef)
    if (record === undefined) throw new ExecutionPolicyError('SNAPSHOT_NOT_FOUND', `Snapshot ${snapshotRef} is unknown to backend ${this.id}.`)
    const result = await this.provider.promote(handle.backendState, snapshotRef, {
      approvedByUser: approval.approvedByUser,
      testEvidence: { passed: approval.testsPassed, summary: approval.summary ?? '' },
      touchesExistingFiles: approval.overwriteExisting === true,
      ...(approval.g2ApprovalToken === undefined ? {} : { g2ApprovalToken: approval.g2ApprovalToken }),
    })
    return { targetWorkspace, snapshotRef, promotedFiles: result.promotedFiles, manifestHash: record.manifestHash }
  }
}

/**
 * ExecutionBrokerService service (see package README for the full contract).
 */
export class ExecutionBrokerService extends Service {
  static Config: z<ExecutionBrokerConfig> = z.object({
    dataDir: z.string().default(''),
    defaultTimeoutMs: z.number().default(30_000),
    requireCheckpointForRisk: z.boolean().default(true),
    requireRattleGateForCode: z.boolean().default(true),
  })

  /**
   * Directory holding broker task state.
   */
  readonly dataDir: string
  private readonly backends = new Map<string, ExecutionBackend>()
  private readonly handles = new Map<string, {
    handle: ExecutionHandle
    backendHandle: BackendHandle
    risk: boolean
    rattleProofRequired: boolean
    project: string
    branch: string
    agentId: string
    sessionId: string
  }>()
  private readonly snapshots = new Map<string, { snapshot: ExecutionSnapshot; backendId: string; handleId: string }>()
  private readonly events: Array<{ at: string; type: string; taskId?: string; backend?: string; detail?: string }> = []
  private layerfs: LayerFsCheckpointBridge | undefined
  private promotionGate: RattlePromotionGate | undefined
  private readonly config: ExecutionBrokerConfig

  constructor(ctx: Context, config: ExecutionBrokerConfig = {}) {
    super(ctx, 'executionBroker')
    this.config = config
    this.dataDir = resolve(config.dataDir && config.dataDir.trim() !== '' ? config.dataDir : join(process.cwd(), '.scaffold', 'execution-broker'))
    mkdirSync(this.dataDir, { recursive: true })
    const timeoutMs = config.defaultTimeoutMs ?? 30_000
    this.registerBackend(new LocalExecutionBackend({ snapshotDir: join(this.dataDir, 'snapshots', 'local'), workspaceRoot: join(this.dataDir, 'workspaces', 'local'), timeoutMs }))
  }

  /**
   * Register or replace a named backend.
   * @param backend - backend parameter.
   */
  registerBackend(backend: ExecutionBackend): void {
    if (this.handles.size > 0 && !this.backends.has(backend.id)) {
      // Registration remains allowed; existing handles keep their own descriptor.
    }
    this.backends.set(backend.id, backend)
  }

  /**
   * Attach the LayerFS checkpoint bridge used automatically for risk tasks.
   * @param layerfs - layerfs parameter.
   */
  attachLayerFs(layerfs: LayerFsCheckpointBridge): void { this.layerfs = layerfs }

  /**
   * Attach the Rattle promotion gate used before promoting code-generation results.
   * @param gate - gate parameter.
   */
  attachPromotionGate(gate: RattlePromotionGate): void { this.promotionGate = gate }

  /**
   * Capability matrix for all registered backends, including live health.
   * @returns The method result.
   */
  async environments(): Promise<Array<EnvironmentDescriptor & { healthy: boolean; detail?: string }>> {
    const list: Array<EnvironmentDescriptor & { healthy: boolean; detail?: string }> = []
    for (const backend of this.backends.values()) {
      let healthy = false
      let detail: string | undefined
      try {
        const result = await backend.health()
        healthy = result.ok
        detail = result.detail
      } catch (error) { detail = String(error) }
      list.push({ ...backend.descriptor, healthy, ...(detail === undefined ? {} : { detail }) })
    }
    return list
  }

  private emitEvent(type: string, extra: { taskId?: string; backend?: string; detail?: string } = {}): void {
    const event = { at: new Date().toISOString(), type, ...extra }
    this.events.push(event)
    this.ctx.emit('execution/broker/event', event)
  }

  /**
   * Broker lifecycle audit events.
   * @returns The method result.
   */
  auditEvents(): readonly { at: string; type: string; taskId?: string; backend?: string; detail?: string }[] { return this.events }

  /**
   * Prepare a backend handle with capability checks. Untrusted tasks on non-isolated backends fail closed.
   * Risk tasks require a LayerFS checkpoint before execution.
   * @param spec - spec parameter.
   * @returns The method result.
   */
  async prepare(spec: BrokerPrepareSpec): Promise<ExecutionHandle> {
    if (!spec.taskId.trim()) throw new ExecutionPolicyError('INVALID_TASK', 'taskId is required.')
    const untrusted = spec.untrusted === true
    const risk = spec.risk === true
    const backend = this.selectBackend(spec, untrusted)
    let health: { ok: boolean; detail?: string }
    try { health = await backend.health() } catch (error) { health = { ok: false, detail: String(error) } }
    if (!health.ok) throw new ExecutionPolicyError('BACKEND_UNAVAILABLE', `Backend ${backend.id} is unavailable: ${health.detail ?? 'health check failed'}.`)
    if (this.config.requireCheckpointForRisk !== false && risk && this.layerfs === undefined) {
      throw new ExecutionPolicyError('LAYERFS_UNAVAILABLE', 'Risk task requires LayerFS checkpointing, but no LayerFS bridge is attached.')
    }
    const backendHandle = await backend.prepare(spec)
    const handle: ExecutionHandle = {
      id: backendHandle.id, taskId: spec.taskId, backend: backend.id, workspaceDir: backendHandle.workspaceDir,
      descriptor: backend.descriptor, untrusted, risk, preparedAt: new Date().toISOString(), checkpointAfterRefs: [],
    }
    const context = {
      project: spec.project ?? 'execution-broker', branch: spec.branch ?? 'main', agentId: spec.agentId ?? spec.taskId,
      sessionId: spec.sessionId ?? `execution:${spec.taskId}`,
    }
    let checkpointBeforeRef: string | undefined
    if (risk && this.layerfs !== undefined) {
      const label = `execution-before-${spec.taskId}-${handle.id}`
      const result = await this.layerfs.checkpoint({ action: 'save', project: context.project, branch: context.branch, agentId: context.agentId, label, state: { phase: 'before', taskId: spec.taskId, backend: backend.id } }, context.sessionId)
      if (!result.ok) throw new ExecutionPolicyError('CHECKPOINT_FAILED', `Pre-execution LayerFS checkpoint failed: ${result.error?.code ?? 'unknown'} ${result.error?.message ?? ''}`.trim())
      checkpointBeforeRef = label
    }
    const finalHandle: ExecutionHandle = { ...handle, ...(checkpointBeforeRef === undefined ? {} : { checkpointBeforeRef }) }
    this.handles.set(finalHandle.id, {
      handle: finalHandle, backendHandle, risk, rattleProofRequired: spec.rattleProofRequired ?? false,
      project: context.project, branch: context.branch, agentId: context.agentId, sessionId: context.sessionId,
    })
    this.emitEvent('prepared', { taskId: spec.taskId, backend: backend.id, detail: handle.id })
    return finalHandle
  }

  private selectBackend(spec: BrokerPrepareSpec, untrusted: boolean): ExecutionBackend {
    const requested = spec.backend !== undefined ? this.backends.get(spec.backend) : undefined
    if (spec.backend !== undefined && requested === undefined) throw new ExecutionPolicyError('BACKEND_NOT_FOUND', `Unknown backend ${spec.backend}.`)
    const selected = requested ?? [...this.backends.values()].find((backend) => {
      if (spec.isolation !== undefined && backend.descriptor.isolation !== spec.isolation) return false
      if (untrusted && backend.descriptor.isolation !== 'container' && backend.descriptor.isolation !== 'vm') return false
      return true
    })
    if (selected === undefined) {
      if (untrusted) throw new ExecutionPolicyError('UNTRUSTED_REQUIRES_CONTAINER', 'Untrusted tasks require container or VM isolation, but no such backend is registered.')
      throw new ExecutionPolicyError('NO_ELIGIBLE_BACKEND', 'No registered backend satisfies the requested isolation.')
    }
    if (spec.isolation !== undefined && selected.descriptor.isolation !== spec.isolation) {
      throw new ExecutionPolicyError('ISOLATION_MISMATCH', `Backend ${selected.id} provides ${selected.descriptor.isolation}, not ${spec.isolation}.`)
    }
    if (untrusted && selected.descriptor.isolation !== 'container' && selected.descriptor.isolation !== 'vm') {
      throw new ExecutionPolicyError('UNTRUSTED_REQUIRES_CONTAINER', `Untrusted tasks require container or VM isolation; backend ${selected.id} provides ${selected.descriptor.isolation}.`)
    }
    const network: NetworkPolicy = spec.networkPolicy ?? 'none'
    if (untrusted && network === 'open') throw new ExecutionPolicyError('UNTRUSTED_NETWORK_FORBIDDEN', 'Untrusted tasks may not use open network access.')
    if (!selected.descriptor.network.includes(network)) {
      throw new ExecutionPolicyError('NETWORK_POLICY_UNSUPPORTED', `Backend ${selected.id} does not support network policy ${network}.`)
    }
    return selected
  }

  private entry(handle: ExecutionHandle) {
    const entry = this.handles.get(handle.id)
    if (entry === undefined) throw new ExecutionPolicyError('HANDLE_NOT_FOUND', `Execution handle ${handle.id} is unknown.`)
    return entry
  }

  private backendFor(handle: ExecutionHandle): ExecutionBackend {
    const backend = this.backends.get(handle.backend)
    if (backend === undefined) throw new ExecutionPolicyError('BACKEND_NOT_FOUND', `Backend ${handle.backend} is no longer registered.`)
    return backend
  }

  /**
   * Execute a command and, for risk tasks, take an automatic post-execution LayerFS checkpoint.
   * @param handle - handle parameter.
   * @param command - command parameter.
   * @param opts - opts parameter.
   * @returns The method result.
   */
  async exec(handle: ExecutionHandle, command: string, opts: BrokerExecOptions = {}): Promise<ExecutionResult> {
    const entry = this.entry(handle)
    const backend = this.backendFor(handle)
    const result = await backend.exec(entry.backendHandle, command, opts)
    if (entry.risk && this.layerfs !== undefined) {
      const label = `execution-after-${handle.taskId}-${handle.id}-${Date.now()}`
      const checkpoint = await this.layerfs.checkpoint({
        action: 'save', project: entry.project, branch: entry.branch, agentId: entry.agentId, label,
        state: { phase: 'after', taskId: handle.taskId, backend: handle.backend, exitCode: result.exitCode, digest: result.stdout.slice(0, 256) },
      }, entry.sessionId)
      if (!checkpoint.ok) throw new ExecutionPolicyError('CHECKPOINT_FAILED', `Post-execution LayerFS checkpoint failed: ${checkpoint.error?.message ?? 'unknown'}`)
      ;(entry.handle.checkpointAfterRefs as string[]).push(label)
    }
    this.emitEvent('executed', { taskId: handle.taskId, backend: handle.backend, detail: `exit=${result.exitCode}` })
    return result
  }

  /**
   * Snapshot handled workspace through the backend and remember its manifest for restore checks.
   * @param handle - handle parameter.
   * @param label - label parameter.
   * @returns The method result.
   */
  async snapshot(handle: ExecutionHandle, label: string = 'snapshot'): Promise<ExecutionSnapshot> {
    const entry = this.entry(handle)
    const backend = this.backendFor(handle)
    const snapshot = await backend.snapshot(entry.backendHandle, label)
    this.snapshots.set(snapshot.id, { snapshot, backendId: backend.id, handleId: handle.id })
    this.emitEvent('snapshot', { taskId: handle.taskId, backend: handle.backend, detail: snapshot.id })
    return snapshot
  }

  /**
   * Restore a snapshot and fail closed if the restored workspace hash differs from the snapshot manifest.
   * @param handle - handle parameter.
   * @param snapshotRef - snapshotRef parameter.
   * @returns The method result.
   */
  async restore(handle: ExecutionHandle, snapshotRef: string): Promise<{ manifestHash: string; verified: true }> {
    const entry = this.entry(handle)
    const backend = this.backendFor(handle)
    const record = this.snapshots.get(snapshotRef)
    if (record === undefined || record.backendId !== backend.id) throw new ExecutionPolicyError('SNAPSHOT_NOT_FOUND', `Snapshot ${snapshotRef} is unknown to backend ${backend.id}.`)
    const restored = await backend.restore(entry.backendHandle, snapshotRef)
    if (record.snapshot.manifestHash !== '') {
      if (restored.manifestHash !== record.snapshot.manifestHash) {
        throw new ExecutionPolicyError('RESTORE_HASH_MISMATCH', `Restored workspace hash ${restored.manifestHash} does not match snapshot ${record.snapshot.manifestHash}.`)
      }
    } else {
      const actual = hashDirectory(entry.backendHandle.workspaceDir).manifestHash
      if (actual !== record.snapshot.manifestHash) throw new ExecutionPolicyError('RESTORE_HASH_MISMATCH', 'Restored workspace hash does not match snapshot manifest.')
    }
    this.emitEvent('restored', { taskId: handle.taskId, backend: handle.backend, detail: snapshotRef })
    return { manifestHash: restored.manifestHash, verified: true }
  }

  /**
   * Promote a snapshot to a target workspace. Requires explicit user approval and passing tests;
   * when a Rattle gate is attached it must also allow the promotion and returns a proof reference.
   * @param handle - handle parameter.
   * @param snapshotRef - snapshotRef parameter.
   * @param targetWorkspace - targetWorkspace parameter.
   * @param approval - approval parameter.
   * @param options - options parameter.
   * @returns The method result.
   */
  async promote(
    handle: ExecutionHandle,
    snapshotRef: string,
    targetWorkspace: string,
    approval: PromotionApproval,
    options: { rattleProof?: unknown; codeTask?: boolean } = {},
  ): Promise<PromotionResult> {
    const entry = this.entry(handle)
    if (!approval.approvedByUser) throw new ExecutionPolicyError('APPROVAL_REQUIRED', 'Promotion requires explicit user approval.')
    if (!approval.testsPassed) throw new ExecutionPolicyError('TESTS_REQUIRED', 'Promotion requires passing test evidence.')
    if (approval.overwriteExisting === true && (approval.g2ApprovalToken === undefined || approval.g2ApprovalToken.trim() === '')) {
      throw new ExecutionPolicyError('G2_TOKEN_REQUIRED', 'Overwriting existing files requires a G2 approval token.')
    }
    let proofRef: string | undefined
    if (entry.rattleProofRequired && this.promotionGate === undefined) {
      throw new ExecutionPolicyError('RATTLE_GATE_UNAVAILABLE', 'Rattle proof is required for promotion, but no promotion gate is attached.')
    }
    const gateRequired = options.codeTask === true || entry.rattleProofRequired
    if (gateRequired && this.promotionGate !== undefined && this.config.requireRattleGateForCode !== false) {
      const result = this.promotionGate.evaluate({ taskId: handle.taskId, backend: handle.backend, snapshotRef }, options.rattleProof)
      if (!result.allowed) throw new ExecutionPolicyError('RATTLE_PROOF_REQUIRED', `Rattle proof gate rejected promotion: ${JSON.stringify(result.violations ?? [])}`)
      proofRef = result.proofRef
    }
    const backend = this.backendFor(handle)
    const promoted = await backend.promote(entry.backendHandle, snapshotRef, targetWorkspace, approval)
    if (entry.handle.checkpointAfterRefs.length > 0) {
      this.emitEvent('promoted', { taskId: handle.taskId, backend: handle.backend, detail: `${snapshotRef}->${targetWorkspace}` })
    }
    return { ...promoted, ...(proofRef === undefined ? {} : { proofRef }) }
  }

  /**
   * List snapshot metadata known to the broker.
   * @returns The method result.
   */
  listSnapshots(): readonly ExecutionSnapshot[] { return [...this.snapshots.values()].map(value => value.snapshot) }
}

export default ExecutionBrokerService
