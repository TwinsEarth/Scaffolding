/**
 * Execution seam: adapt LayerFS workspaces and checkpoints onto ExecutionBroker's
 * `ExecutionBackend` and `LayerFsCheckpointBridge` ports. All names (`project`,
 * `branch`, `agentId`, `workspace`, `label`) are sanitized to LayerFS patterns so
 * invalid inputs never reach the CLI, and host workspaces are never mounted implicitly.
 *
 * @module @deepseek-ai/dsh-integration-seams/layerfs-seam
 */

import { createHash } from 'node:crypto'
import type {
  BackendHandle,
  BrokerExecOptions,
  BrokerPrepareSpec,
  EnvironmentDescriptor,
  ExecutionBackend,
  ExecutionResult,
  ExecutionSnapshot,
  IsolationLevel,
  LayerFsCheckpointBridge,
  NetworkPolicy,
  PersistenceMode,
  PromotionApproval,
  PromotionResult,
} from '@deepseek-ai/dsh-execution-broker'
import { IntegrationSeamsError } from './types.ts'

/** Normalized LayerFS command result (`data` mirrors parsed CLI JSON output). */
export interface LayerFsPortResult {
  readonly ok: boolean
  readonly exitCode?: number
  readonly stdout?: string
  readonly stderr?: string
  readonly durationMs?: number
  readonly data?: Record<string, unknown>
  readonly error?: unknown
}

/**
 * Structural port matching `LayerFsService` (`agentos/src/layerfs/service.ts`).
 * Method shorthand syntax keeps parameter bivariance so real `LayerFsService`
 * instances are assignable without importing the heavy AgentOS runtime.
 */
export interface LayerFsPort {
  status(input: unknown, sessionId: string): Promise<LayerFsPortResult>
  workspace(input: unknown, sessionId: string): Promise<LayerFsPortResult>
  checkpoint(input: unknown, sessionId: string): Promise<LayerFsPortResult>
  history(input: unknown, sessionId: string): Promise<LayerFsPortResult>
  branch(input: unknown, sessionId: string): Promise<LayerFsPortResult>
}

/** Workspace identity stored in `BackendHandle.backendState`. */
export interface LayerFsWorkspaceState {
  readonly workspaceRef: string
  readonly project: string
  readonly branch: string
  readonly agentId: string
  readonly sessionId: string
}

/** Options for `LayerFsWorkspaceBackend`. */
export interface LayerFsBackendOptions {
  readonly id?: string
  readonly layerfs: LayerFsPort
  readonly sessionId?: string
  readonly defaultStore?: string
  readonly sandbox?: string
  readonly hostWorkspacePath?: string
  readonly isolationLevel?: IsolationLevel
  readonly persistenceMode?: PersistenceMode
  readonly networkPolicies?: readonly NetworkPolicy[]
  readonly cost?: number
}

/** Normalization options for the LayerFS checkpoint bridge adapter. */
export interface LayerFsBridgeOptions {
  readonly layerfs: LayerFsPort
  readonly defaultStore?: string
}

function sha256Of(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/**
 * Sanitize an arbitrary string into a LayerFS `NAME_PATTERN` token (max 64 chars).
 * Long names keep a 8-char sha256 suffix so truncation is collision-resistant.
 * @param raw - arbitrary input string.
 * @param fallback - fallback token when `raw` is empty or non-ASCII.
 * @returns valid LayerFS name token.
 */
export function sanitizeLayerName(raw: string, fallback = 'item'): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/gu, '-').replace(/^[^A-Za-z0-9]+/u, '')
  const base = cleaned === '' ? fallback : cleaned
  if (base.length <= 63) return base
  return `${base.slice(0, 54)}-${createHash('sha256').update(raw).digest('hex').slice(0, 8)}`
}

/**
 * Normalize a LayerFS project reference to `<store>/<project>` (`PROJECT_PATTERN`).
 * Bare names get `defaultStore` prepended.
 * @param project - raw project (`store/name` or bare `name`).
 * @param defaultStore - store segment used when `project` has no `/`.
 * @returns canonical `<store>/<project>` string.
 */
export function toLayerProject(project: string | undefined, defaultStore: string): string {
  const fallbackStore = sanitizeLayerName(defaultStore || 'scaffold', 'scaffold')
  if (project === undefined || project.trim() === '') return `${fallbackStore}/execution-broker`
  const slash = project.indexOf('/')
  if (slash >= 0) {
    const store = sanitizeLayerName(project.slice(0, slash), fallbackStore)
    const name = sanitizeLayerName(project.slice(slash + 1), 'default')
    return `${store}/${name}`
  }
  return `${fallbackStore}/${sanitizeLayerName(project, 'default')}`
}

function readWorkspaceState(handle: BackendHandle): LayerFsWorkspaceState {
  const raw: unknown = handle.backendState
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>
    if (typeof rec['workspaceRef'] === 'string' && typeof rec['project'] === 'string'
      && typeof rec['branch'] === 'string' && typeof rec['agentId'] === 'string') {
      return {
        workspaceRef: rec['workspaceRef'],
        project: rec['project'],
        branch: rec['branch'],
        agentId: rec['agentId'],
        sessionId: typeof rec['sessionId'] === 'string' ? rec['sessionId'] : `execution:${handle.taskId}`,
      }
    }
  }
  throw new IntegrationSeamsError(`Handle ${handle.id} has no LayerFS workspace state`, 'LAYERFS_HANDLE_INVALID')
}

function errorMessageOf(result: LayerFsPortResult, fallback: string): string {
  const err = result.error
  if (err !== null && typeof err === 'object' && !Array.isArray(err)) {
    const rec = err as Record<string, unknown>
    if (typeof rec['message'] === 'string' && rec['message'] !== '') return rec['message']
  }
  if (result.stderr !== undefined && result.stderr !== '') return result.stderr
  return fallback
}

function errorCodeOf(result: LayerFsPortResult): string {
  const err = result.error
  if (err !== null && typeof err === 'object' && !Array.isArray(err)) {
    const rec = err as Record<string, unknown>
    if (typeof rec['code'] === 'string') return rec['code']
  }
  return ''
}

function isSafeRelativeCwd(cwd: string): boolean {
  if (cwd === '') return true
  if (cwd.startsWith('/') || /^[A-Za-z]:/u.test(cwd)) return false
  return !cwd.split(/[\\/]/u).includes('..')
}

function isValidEnvKey(key: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)
}

/**
 * LayerFS workspace backend for `ExecutionBroker`. Mounts a named workspace on an
 * explicit `sandbox` (preferred) or explicit `hostWorkspacePath`, runs commands via
 * `workspace exec`, snapshots via `workspace commit` + `checkpoint save`, and verifies
 * snapshot hashes and immutable commits on `restore`. Promotion requires user
 * approval and passing tests and publishes the branch.
 */
export class LayerFsWorkspaceBackend implements ExecutionBackend {
  /** Registered backend id. */
  readonly id: string
  /** Capability descriptor advertised to ExecutionBroker. */
  readonly descriptor: EnvironmentDescriptor

  private readonly layerfs: LayerFsPort
  private readonly sessionId: string
  private readonly defaultStore: string
  private readonly sandbox: string | undefined
  private readonly hostWorkspacePath: string | undefined
  private readonly snapshots = new Map<string, { manifestHash: string; commit: string }>()

  /**
   * Construct a LayerFS workspace backend.
   * @param options - LayerFS port and explicit workspace/sandbox policy.
   */
  constructor(options: LayerFsBackendOptions) {
    this.id = options.id ?? 'layerfs-workspace'
    this.layerfs = options.layerfs
    this.sessionId = options.sessionId ?? 'execution-broker:layerfs'
    this.defaultStore = options.defaultStore ?? 'scaffold'
    this.sandbox = options.sandbox !== undefined && options.sandbox.trim() !== '' ? options.sandbox : undefined
    this.hostWorkspacePath = options.hostWorkspacePath !== undefined && options.hostWorkspacePath.startsWith('/')
      ? options.hostWorkspacePath
      : undefined
    const networkPolicies: readonly NetworkPolicy[] = options.networkPolicies ?? ['none']
    this.descriptor = {
      id: `${this.id}-descriptor`,
      backend: this.id,
      platform: process.platform,
      arch: process.arch,
      fileBoundaries: this.sandbox === undefined ? 'host-allowlisted-path' : 'sandbox',
      network: networkPolicies,
      persistence: options.persistenceMode ?? 'ephemeral',
      snapshot: true,
      isolation: options.isolationLevel ?? 'process',
      cost: options.cost ?? 0,
    }
  }

  /**
   * Probe LayerFS status via the underlying port.
   * @returns Health report (`ok: false` on failure, never throws).
   */
  async health(): Promise<{ ok: boolean; detail?: string }> {
    try {
      const res = await this.layerfs.status({}, this.sessionId)
      if (!res.ok) return { ok: false, detail: errorMessageOf(res, 'layerfs status failed') }
      return { ok: true, detail: 'layerfs status ok' }
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : 'layerfs status threw' }
    }
  }

  /**
   * Mount a LayerFS workspace (`workspace mount` with `project` + `branch`).
   * @param spec - broker prepare spec.
   * @returns Backend handle carrying `LayerFsWorkspaceState` in `backendState`.
   */
  async prepare(spec: BrokerPrepareSpec): Promise<BackendHandle> {
    if (this.sandbox === undefined && this.hostWorkspacePath === undefined) {
      throw new IntegrationSeamsError('LayerFS prepare requires explicit sandbox or hostWorkspacePath (never implicit host cwd)', 'LAYERFS_MOUNT_FAILED')
    }
    const project = toLayerProject(spec.project, this.defaultStore)
    const branch = sanitizeLayerName(spec.branch ?? 'main', 'main')
    const workspaceName = sanitizeLayerName(`wb-${spec.taskId}-${Date.now().toString(36).slice(-4)}`, 'workspace')
    const agentId = sanitizeLayerName(spec.agentId ?? spec.taskId, 'agent')
    const sessionId = spec.sessionId ?? this.sessionId
    const sandboxName = this.sandbox === undefined ? undefined : sanitizeLayerName(this.sandbox, 'sandbox')
    const input: Record<string, unknown> = {
      action: 'mount',
      project,
      branch,
      name: workspaceName,
      ...(sandboxName === undefined ? { host: true } : { sandbox: sandboxName }),
      ...(this.sandbox === undefined && this.hostWorkspacePath !== undefined ? { path: this.hostWorkspacePath } : {}),
    }
    let res: LayerFsPortResult
    try {
      res = await this.layerfs.workspace(input, sessionId)
    } catch (error) {
      throw new IntegrationSeamsError(
        `LayerFS workspace mount failed: ${error instanceof Error ? error.message : 'unknown error'}`,
        'LAYERFS_MOUNT_FAILED',
      )
    }
    if (!res.ok) {
      throw new IntegrationSeamsError(`LayerFS workspace mount failed: ${errorMessageOf(res, 'mount failed')}`, 'LAYERFS_MOUNT_FAILED')
    }
    const dataWs = res.data?.['workspace'] ?? res.data?.['id']
    const workspaceRef = typeof dataWs === 'string' && dataWs.includes(':')
      ? dataWs
      : `${sandboxName ?? 'host'}:${workspaceName}`
    const state: LayerFsWorkspaceState = { workspaceRef, project, branch, agentId, sessionId }
    return {
      id: `${this.id}-${workspaceName}`,
      backend: this.id,
      taskId: spec.taskId,
      workspaceDir: this.hostWorkspacePath ?? `layerfs://${workspaceRef}`,
      descriptor: this.descriptor,
      backendState: state,
    }
  }

  /**
   * Execute a shell command inside the mounted LayerFS workspace.
   * @param handle - backend handle returned by `prepare`.
   * @param command - shell command (rejected on NUL or >16 KiB).
   * @param opts - cwd (workspace-relative), timeout and env overrides.
   * @returns Broker `ExecutionResult` (`exitCode: 126` for policy/input rejections).
   */
  async exec(handle: BackendHandle, command: string, opts: BrokerExecOptions = {}): Promise<ExecutionResult> {
    const started = Date.now()
    const state = readWorkspaceState(handle)
    const reject = (reason: string, exitCode = 126): ExecutionResult => ({
      exitCode,
      stdout: '',
      stderr: reason,
      timedOut: false,
      durationMs: Date.now() - started,
      isolation: handle.descriptor.isolation,
      backend: this.id,
    })
    if (command.trim() === '' || command.includes('\0') || Buffer.byteLength(command, 'utf8') > 16 * 1024) {
      return reject('command must be non-empty, NUL-free and <= 16 KiB')
    }
    if (opts.cwd !== undefined && !isSafeRelativeCwd(opts.cwd)) {
      return reject('exec cwd must be workspace-relative without .. segments')
    }
    const envEntries: string[] = []
    for (const [key, value] of Object.entries(opts.env ?? {})) {
      const entry = `${key}=${value}`
      if (isValidEnvKey(key) && !value.includes('\0') && entry.length <= 4096) envEntries.push(entry)
    }
    const timeoutMs = Math.min(600_000, Math.max(1_000, Math.round(opts.timeoutMs ?? 60_000)))
    const input: Record<string, unknown> = {
      action: 'exec',
      workspace: state.workspaceRef,
      command,
      timeoutMs,
      ...(envEntries.length === 0 ? {} : { env: envEntries }),
      ...(opts.cwd === undefined || opts.cwd === '' ? {} : { cwd: opts.cwd }),
    }
    try {
      const res = await this.layerfs.workspace(input, state.sessionId)
      const errCode = errorCodeOf(res)
      const timedOut = errCode.includes('TIMEOUT')
      return {
        exitCode: res.exitCode ?? (res.ok ? 0 : 1),
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? (res.ok ? '' : errorMessageOf(res, 'workspace exec failed')),
        timedOut,
        durationMs: res.durationMs ?? (Date.now() - started),
        isolation: handle.descriptor.isolation,
        backend: this.id,
      }
    } catch (error) {
      return {
        exitCode: 126,
        stdout: '',
        stderr: error instanceof Error ? error.message : 'LayerFS exec threw',
        timedOut: false,
        durationMs: Date.now() - started,
        isolation: handle.descriptor.isolation,
        backend: this.id,
      }
    }
  }

  private snapshotManifestHash(state: LayerFsWorkspaceState, commit: string): string {
    return sha256Of({ commit, project: state.project, branch: state.branch, workspace: state.workspaceRef })
  }

  /**
   * Snapshot workspace state (`workspace commit` + `checkpoint save` with persisted manifest).
   * @param handle - backend handle.
   * @param label - snapshot label.
   * @returns Broker `ExecutionSnapshot` with deterministic `manifestHash`.
   */
  async snapshot(handle: BackendHandle, label: string = 'snapshot'): Promise<ExecutionSnapshot> {
    const state = readWorkspaceState(handle)
    const commitRes = await this.layerfs.workspace(
      { action: 'commit', workspace: state.workspaceRef, message: `snapshot ${label}` },
      state.sessionId,
    )
    const commit = commitRes.data?.['commit']
    if (!commitRes.ok || typeof commit !== 'string' || commit === '') {
      throw new IntegrationSeamsError(
        `LayerFS workspace commit failed: ${errorMessageOf(commitRes, 'no commit ref returned')}`,
        'LAYERFS_SNAPSHOT_FAILED',
      )
    }
    const manifestHash = this.snapshotManifestHash(state, commit)
    const snapshotId = sanitizeLayerName(`snap-${label}-${manifestHash.slice(0, 10)}`, 'snapshot')
    const cp = await this.layerfs.checkpoint({
      action: 'save',
      project: state.project,
      branch: state.branch,
      agentId: state.agentId,
      label: snapshotId,
      state: {
        kind: 'dsh-layerfs-workspace-snapshot-v1',
        snapshotId,
        label,
        commit,
        manifestHash,
        workspaceRef: state.workspaceRef,
      },
      message: `snapshot: ${label}`,
    }, state.sessionId)
    if (!cp.ok) {
      throw new IntegrationSeamsError(`LayerFS snapshot checkpoint save failed: ${errorMessageOf(cp, 'save failed')}`, 'LAYERFS_SNAPSHOT_FAILED')
    }
    this.snapshots.set(snapshotId, { manifestHash, commit })
    return {
      id: snapshotId,
      label,
      backend: this.id,
      workspaceDir: handle.workspaceDir,
      manifestHash,
      fileCount: 0,
      createdAt: new Date().toISOString(),
    }
  }

  /**
   * Verify a snapshot can be restored: reads its persisted checkpoint state, checks
   * internal `manifestHash` integrity, and confirms the immutable commit exists.
   * Note: LayerFS has no public workspace-reset-to-commit API, so working-tree
   * rollback to an arbitrary commit is not performed implicitly here.
   * @param handle - backend handle.
   * @param snapshotRef - snapshot id (`ExecutionSnapshot.id`).
   * @returns Verified `manifestHash` (identical to snapshot's hash).
   */
  async restore(handle: BackendHandle, snapshotRef: string): Promise<{ manifestHash: string }> {
    const state = readWorkspaceState(handle)
    let commit = ''
    let manifestHash = ''
    const cp = await this.layerfs.checkpoint({
      action: 'restore',
      project: state.project,
      branch: state.branch,
      agentId: state.agentId,
      label: sanitizeLayerName(snapshotRef, 'snapshot'),
    }, state.sessionId)
    const restoredState = cp.data?.['state']
    if (cp.ok && restoredState !== null && typeof restoredState === 'object' && !Array.isArray(restoredState)) {
      const rec = restoredState as Record<string, unknown>
      if (rec['kind'] === 'dsh-layerfs-workspace-snapshot-v1' && typeof rec['commit'] === 'string' && typeof rec['manifestHash'] === 'string') {
        commit = rec['commit']
        manifestHash = rec['manifestHash']
      }
    }
    if (commit === '' || manifestHash === '') {
      const cached = this.snapshots.get(snapshotRef)
      if (cached === undefined) {
        throw new IntegrationSeamsError(`LayerFS snapshot ${snapshotRef} checkpoint state not found`, 'LAYERFS_SNAPSHOT_NOT_FOUND')
      }
      commit = cached.commit
      manifestHash = cached.manifestHash
    }
    const expected = this.snapshotManifestHash(state, commit)
    if (expected !== manifestHash) {
      throw new IntegrationSeamsError('LayerFS snapshot manifestHash does not match persisted commit reference', 'LAYERFS_SNAPSHOT_HASH_MISMATCH')
    }
    const commitCheck = await this.layerfs.history({ action: 'get', project: state.project, ref: commit }, state.sessionId)
    if (!commitCheck.ok) {
      throw new IntegrationSeamsError(`LayerFS snapshot commit ${commit} does not exist`, 'LAYERFS_COMMIT_MISSING')
    }
    return { manifestHash }
  }

  /**
   * Promote a workspace branch. Requires both explicit user approval and passing tests.
   * Commits pending workspace changes and publishes the branch (`branch publish`).
   * @param handle - backend handle.
   * @param snapshotRef - snapshot id being promoted.
   * @param targetWorkspace - destination workspace label.
   * @param approval - approval and test evidence.
   * @returns Broker `PromotionResult`.
   */
  async promote(
    handle: BackendHandle,
    snapshotRef: string,
    targetWorkspace: string,
    approval: PromotionApproval,
  ): Promise<PromotionResult> {
    if (!approval.approvedByUser || !approval.testsPassed) {
      throw new IntegrationSeamsError('LayerFS promotion requires approvedByUser and testsPassed', 'LAYERFS_PROMOTION_DENIED')
    }
    const state = readWorkspaceState(handle)
    const commitRes = await this.layerfs.workspace({
      action: 'commit',
      workspace: state.workspaceRef,
      message: approval.summary ?? `promote ${snapshotRef}`,
    }, state.sessionId)
    if (!commitRes.ok) {
      throw new IntegrationSeamsError(`LayerFS promotion commit failed: ${errorMessageOf(commitRes, 'commit failed')}`, 'LAYERFS_PROMOTE_FAILED')
    }
    const pub = await this.layerfs.branch({
      action: 'publish',
      project: state.project,
      branch: state.branch,
      force: false,
    }, state.sessionId)
    if (!pub.ok) {
      throw new IntegrationSeamsError(`LayerFS branch publish failed: ${errorMessageOf(pub, 'publish failed')}`, 'LAYERFS_PROMOTE_FAILED')
    }
    const known = this.snapshots.get(snapshotRef)
    const commitRaw: unknown = commitRes.data?.['commit']
    const commit = typeof commitRaw === 'string' && commitRaw !== '' ? commitRaw : (known?.commit ?? snapshotRef)
    const manifestHash = known?.manifestHash ?? this.snapshotManifestHash(state, commit)
    return {
      targetWorkspace,
      snapshotRef,
      promotedFiles: 0,
      manifestHash,
    }
  }
}

/**
 * LayerFS checkpoint bridge adapter for `ExecutionBroker.attachLayerFs`. Normalizes
 * `project` to `<store>/<project>`, sanitizes `branch`/`agentId`/`label` to LayerFS
 * `NAME_PATTERN`, ensures `state` is present on `save`, and never throws to the broker.
 */
export class LayerFsCheckpointBridgeAdapter implements LayerFsCheckpointBridge {
  private readonly layerfs: LayerFsPort
  private readonly defaultStore: string

  /**
   * Construct the checkpoint bridge adapter.
   * @param options - LayerFS port and default store segment.
   */
  constructor(options: LayerFsBridgeOptions) {
    this.layerfs = options.layerfs
    this.defaultStore = options.defaultStore ?? 'scaffold'
  }

  /**
   * Execute a checkpoint action with sanitized LayerFS identifiers.
   * @param input - broker checkpoint request.
   * @param sessionId - calling session id.
   * @returns `{ ok: true }` or `{ ok: false, error }` (never throws).
   */
  async checkpoint(
    input: {
      readonly action: 'save' | 'restore' | 'list'
      readonly project: string
      readonly branch: string
      readonly agentId: string
      readonly label?: string
      readonly state?: unknown
      readonly message?: string
    },
    sessionId: string,
  ): Promise<{ readonly ok: boolean; readonly error?: { readonly code?: string; readonly message?: string } }> {
    try {
      const payload: Record<string, unknown> = {
        action: input.action,
        project: toLayerProject(input.project, this.defaultStore),
        branch: sanitizeLayerName(input.branch, 'main'),
        agentId: sanitizeLayerName(input.agentId, 'agent'),
      }
      if (input.label !== undefined) payload['label'] = sanitizeLayerName(input.label, 'checkpoint')
      if (input.action === 'save') payload['state'] = input.state === undefined ? {} : input.state
      if (input.message !== undefined) payload['message'] = input.message
      const res = await this.layerfs.checkpoint(payload, sessionId)
      if (res.ok) return { ok: true }
      return { ok: false, error: { code: errorCodeOf(res) || 'LAYERFS_CHECKPOINT_FAILED', message: errorMessageOf(res, 'checkpoint failed') } }
    } catch (error) {
      return {
        ok: false,
        error: { code: 'LAYERFS_CHECKPOINT_THROW', message: error instanceof Error ? error.message : 'checkpoint threw' },
      }
    }
  }
}
