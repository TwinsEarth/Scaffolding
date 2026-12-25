import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  AgentOsError,
  type AuditLedger,
  isRecord,
  randomId,
  toIso,
} from '@deepseek-ai/dsh-agentos-core'
import {
  ISOLATION_LABELS,
  type IsolationLabel,
  type LocalSandboxProviderOptions,
  type SandboxArchiveResult,
  type SandboxExecResult,
  type SandboxHandle,
  type SandboxPromoteApproval,
  type SandboxPromoteResult,
  type SandboxProvider,
  type SandboxProvisionInput,
  type SandboxSnapshotInfo,
  type SandboxState,
} from './types.ts'
import {
  applySnapshotChanges,
  copyWorkspaceFiltered,
  diffSnapshotAgainstBase,
  restoreSnapshot,
  writeSnapshot,
} from './fs-overlay.ts'

/**
 * Terminal sandbox states that release a concurrency slot.
 */
export const TERMINAL_SANDBOX_STATES: ReadonlySet<SandboxState> = new Set<SandboxState>([
  'promoted', 'discarded', 'archived', 'expired', 'failed',
])

/**
 * Monotonic lifecycle transition table (design section 9.1).
 */
export const SANDBOX_TRANSITIONS: Record<SandboxState, readonly SandboxState[]> = {
  provisioning: ['ready', 'failed', 'archived', 'expired'],
  ready: ['running', 'verifying', 'snapshot', 'archived', 'expired', 'discarded'],
  running: ['ready', 'verifying', 'snapshot', 'archived', 'expired'],
  verifying: ['snapshot', 'ready', 'archived', 'expired'],
  snapshot: ['running', 'ready', 'verifying', 'promoted', 'rolled-back', 'discarded', 'archived', 'expired'],
  promoted: [],
  'rolled-back': ['ready', 'running', 'verifying', 'snapshot', 'archived', 'expired'],
  discarded: [],
  failed: [],
  archived: [],
  expired: [],
}

function canTransition(from: SandboxState, to: SandboxState): boolean {
  const allowed = SANDBOX_TRANSITIONS[from]
  return allowed.includes(to)
}

function safeSandboxEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  const secretPattern = /(TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|CREDENTIAL|COOKIE|AUTH)/iu
  for (const [key, value] of Object.entries(process.env)) {
    if (!secretPattern.test(key)) out[key] = value
  }
  out['DSH_SANDBOX'] = '1'
  return out
}

/**
 * Narrow an unknown value to the boolean literal true.
 */
function isTrue(value: unknown): boolean {
  return value === true
}

/**
 * Shared implementation for local sandbox providers (process, directory-only) with concurrency cap (default and ceiling 4), TTL idle
 * auto-archive, snapshot secret filtering, monotonic lifecycle states, and verified promote gates.
 */
export class LocalSandboxProvider implements SandboxProvider {
  /**
   * LocalSandboxProvider.providerId contract.
   */
  readonly providerId: string
  private readonly rootDir: string
  private readonly baseWorkspaceDir: string
  private readonly audit: AuditLedger | undefined
  private readonly maxConcurrent: number
  private readonly now: () => number
  private readonly verifyG2Token: ((token: string) => boolean) | undefined
  private readonly allowProcessSpawn: boolean
  private readonly labelKind: 'process' | 'directory' | 'container'
  private readonly providerLabel: IsolationLabel
  private readonly handles = new Map<string, SandboxHandle>()
  private readonly snapshotDirs = new Map<string, string>()
  private counter = 0

  /**
   * Construct a local sandbox provider.
   * @param kind - `'process'` for subprocess execution or `'directory'` for directory snapshots only.
   * @param options - root dir, base workspace, limits, and audit hooks.
   */
  constructor(kind: 'process' | 'directory' | 'container', options: LocalSandboxProviderOptions) {
    let defaultProviderId = 'local-process'
    if (kind === 'directory') defaultProviderId = 'local-directory'
    else if (kind === 'container') defaultProviderId = 'container-runtime'
    this.providerId = options.providerId ?? defaultProviderId
    this.rootDir = resolve(options.rootDir)
    this.baseWorkspaceDir = resolve(options.baseWorkspaceDir)
    this.audit = options.audit
    this.maxConcurrent = Math.max(1, Math.min(4, Math.floor(options.maxConcurrent ?? 4)))
    this.now = options.now ?? (() => Date.now())
    this.verifyG2Token = options.verifyG2Token
    this.allowProcessSpawn = kind !== 'directory'
    this.labelKind = kind
    let label: IsolationLabel = ISOLATION_LABELS.process
    if (kind === 'directory') label = ISOLATION_LABELS.directory
    else if (kind === 'container') label = ISOLATION_LABELS.container
    this.providerLabel = label
    mkdirSync(this.rootDir, { recursive: true })
  }

  /**
   * Probe provider health.
   * @returns availability status and honest capability description.
   */
  health(): Promise<{ ok: boolean; detail?: string }> {
    const detail = this.allowProcessSpawn
      ? '进程沙箱：仅进程/工作目录隔离，不是强 VM 或容器隔离'
      : '仅目录快照：不支持命令执行，仅支持文件快照与恢复'
    return Promise.resolve({ ok: true, detail })
  }

  /**
   * Number of currently non-terminal sandbox leases (used for concurrency cap checks).
   * @returns the local sandbox provider.active count result.
   */
  activeCount(): number {
    let count = 0
    for (const handle of this.handles.values()) {
      if (!TERMINAL_SANDBOX_STATES.has(handle.state)) count += 1
    }
    return count
  }

  /**
   * Advance a handle to a new lifecycle state if allowed by the transition table.
   * @param handle - sandbox handle.
   * @param next - target state.
   */
  transition(handle: SandboxHandle, next: SandboxState): void {
    if (!canTransition(handle.state, next)) {
      throw new AgentOsError('AGENTOS_ADOPTION_STATE_INVALID', `非法沙箱状态迁移：${handle.state} → ${next}`, {
        sandboxId: handle.sandboxId,
        from: handle.state,
        to: next,
      })
    }
    handle.state = next
  }

  /**
   * Provision a sandbox by copying the filtered base workspace.
   * @param input - sandbox request; external untrusted tasks are rejected on non-container providers.
   * @returns provisioned handle in `ready` state.
   */
  async provision(input: SandboxProvisionInput): Promise<SandboxHandle> {
    // Preserve async rejection contract while keeping synchronous validation body; satisfy require-await explicitly.
    await Promise.resolve()
    this.sweepIdle(this.now())
    if (input.externalUntrusted === true && this.labelKind !== 'container') {
      throw new AgentOsError('AGENTOS_CONTAINER_REQUIRED', '外部不可信任务无容器隔离时默认拒绝执行（Decision 5）')
    }
    if (this.activeCount() >= this.maxConcurrent) {
      throw new AgentOsError('AGENTOS_LOOP_LIMIT_EXCEEDED', `沙箱并发上限 ${String(this.maxConcurrent)} 已达，拒绝超额开通`, {
        maxConcurrent: this.maxConcurrent,
        activeCount: this.activeCount(),
      })
    }
    if (input.isolation === 'container' && this.labelKind !== 'container') {
      throw new AgentOsError('AGENTOS_SANDBOX_UNAVAILABLE', `${this.providerId} 不提供容器隔离`)
    }
    if (this.labelKind === 'container' && input.isolation !== 'container') {
      throw new AgentOsError('AGENTOS_SANDBOX_UNAVAILABLE', '容器 provider 要求显式 isolation=container')
    }
    this.counter += 1
    const nowMs = this.now()
    const sandboxId = `sbx_${String(this.counter)}_${randomId('id').slice(-8)}`
    const workspaceDir = join(this.rootDir, 'leases', sandboxId)
    mkdirSync(workspaceDir, { recursive: true })
    copyWorkspaceFiltered(this.baseWorkspaceDir, workspaceDir)
    const handle: SandboxHandle = {
      sandboxId,
      taskId: input.taskId,
      providerId: this.providerId,
      isolation: this.labelKind,
      label: this.providerLabel,
      state: 'provisioning',
      createdAtMs: nowMs,
      ttlMs: Math.max(1000, input.ttlMs),
      lastActiveMs: nowMs,
      workspaceDir,
      baseWorkspaceDir: this.baseWorkspaceDir,
      budgetId: input.budgetId,
      networkPolicy: input.networkPolicy,
      snapshots: [],
      archivedRef: undefined,
      rollbackFromRef: undefined,
    }
    this.handles.set(sandboxId, handle)
    this.transition(handle, 'ready')
    this.audit?.append('sandbox.provision', {
      sandboxId,
      taskId: input.taskId,
      providerId: this.providerId,
      label: handle.label,
      networkPolicy: input.networkPolicy,
    }, 'sandbox', nowMs)
    return handle
  }

  /**
   * Execute a shell command inside a process sandbox workspace with timeout and env secret filtering.
   * @param handle - sandbox handle in an executable state.
   * @param command - shell command line.
   * @param opts - optional working directory (relative to sandbox workspace) and timeout ms.
   * @returns command result including exitCode, stdout, stderr, and accurate isolation label.
   */
  async exec(handle: SandboxHandle, command: string, opts?: { cwd?: string; timeoutMs?: number }): Promise<SandboxExecResult> {
    if (!this.allowProcessSpawn) {
      throw new AgentOsError('AGENTOS_SANDBOX_UNAVAILABLE', `${handle.label} 不提供命令执行能力`)
    }
    if (handle.state !== 'ready' && handle.state !== 'running' && handle.state !== 'snapshot' && handle.state !== 'rolled-back') {
      throw new AgentOsError('AGENTOS_ADOPTION_STATE_INVALID', `沙箱当前状态 ${handle.state} 不允许执行命令`)
    }
    handle.lastActiveMs = this.now()
    const startMs = this.now()
    let cwd = handle.workspaceDir
    if (opts?.cwd !== undefined) {
      const candidate = isAbsolute(opts.cwd) ? resolve(opts.cwd) : resolve(handle.workspaceDir, opts.cwd)
      const rel = relative(resolve(handle.workspaceDir), candidate)
      if (rel.startsWith('..') || isAbsolute(rel)) {
        throw new AgentOsError('AGENTOS_POLICY_DENIED', `命令 cwd 超出沙箱工作区边界：${candidate}`)
      }
      cwd = candidate
    }
    const timeoutMs = Math.max(100, Math.min(opts?.timeoutMs ?? 30_000, 120_000))
    this.transition(handle, 'running')

    const result = await new Promise<SandboxExecResult>((resolvePromise, rejectPromise) => {
      const child = spawn(command, {
        shell: true,
        cwd,
        env: safeSandboxEnv(),
        windowsHide: true,
      })
      let stdout = ''
      let stderr = ''
      let timedOut = false
      const maxBuffer = 128 * 1024
      const timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGKILL')
      }, timeoutMs)
      child.stdout.on('data', (chunk: Buffer) => {
        if (stdout.length < maxBuffer) stdout += chunk.toString('utf8')
      })
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < maxBuffer) stderr += chunk.toString('utf8')
      })
      child.on('error', (error) => {
        clearTimeout(timer)
        rejectPromise(new AgentOsError('AGENTOS_SANDBOX_UNAVAILABLE', `沙箱进程启动失败：${error.message}`, {}, { cause: error }))
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        resolvePromise({
          exitCode: timedOut ? (code ?? 124) : (code ?? 0),
          stdout: stdout.slice(0, maxBuffer),
          stderr: stderr.slice(0, maxBuffer),
          timedOut,
          isolationLabel: handle.label,
          durationMs: this.now() - startMs,
        })
      })
    })

    handle.lastActiveMs = this.now()
    this.audit?.append('sandbox.exec', {
      sandboxId: handle.sandboxId,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      label: handle.label,
    }, 'sandbox', this.now())
    return result
  }

  /**
   * Explicitly transition a sandbox into `verifying` before snapshot/promote.
   * @param handle - sandbox handle.
   */
  enterVerifying(handle: SandboxHandle): void {
    this.transition(handle, 'verifying')
    handle.lastActiveMs = this.now()
  }

  /**
   * Create a secret-filtered snapshot of the sandbox workspace.
   * @param handle - sandbox handle.
   * @param label - human-readable snapshot label.
   * @returns snapshot metadata (hashes and redacted file names only).
   */
  snapshot(handle: SandboxHandle, label: string): Promise<SandboxSnapshotInfo> {
    if (handle.state === 'provisioning' || TERMINAL_SANDBOX_STATES.has(handle.state)) {
      throw new AgentOsError('AGENTOS_ADOPTION_STATE_INVALID', `沙箱状态 ${handle.state} 不能创建快照`)
    }
    handle.lastActiveMs = this.now()
    this.counter += 1
    const snapshotRef = `snap_${String(this.counter)}_${handle.sandboxId}`
    const snapshotDir = join(this.rootDir, 'snapshots', snapshotRef)
    const info = writeSnapshot(handle.workspaceDir, snapshotDir, {
      snapshotRef,
      label,
      createdAt: toIso(this.now()),
      isolationLabel: handle.label,
    })
    this.snapshotDirs.set(snapshotRef, snapshotDir)
    handle.snapshots.push(info)
    this.transition(handle, 'snapshot')
    this.audit?.append('sandbox.snapshot', {
      sandboxId: handle.sandboxId,
      snapshotRef,
      fileCount: info.fileCount,
      redactedCount: info.redactedPaths.length,
      label,
    }, 'sandbox', this.now())
    return Promise.resolve(info)
  }

  /**
   * Return a file:// URL for inspecting the sandbox workspace in a file browser.
   * @param handle - sandbox handle.
   * @returns URL string.
   */
  open(handle: SandboxHandle): Promise<{ url: string }> {
    handle.lastActiveMs = this.now()
    return Promise.resolve({ url: pathToFileURL(handle.workspaceDir).href })
  }

  /**
    * Promote snapshot changes to the base workspace. Requires passing test evidence, explicit user approval, and (when
    * overwriting/removing existing files) a valid G2 token.
   * @param handle - sandbox handle.
   * @param diffRef - snapshot reference id produced by `snapshot`.
   * @param approval - verification and approval record.
   * @returns promote summary.
   */
  promote(handle: SandboxHandle, diffRef: string, approval: SandboxPromoteApproval): Promise<SandboxPromoteResult> {
    if (TERMINAL_SANDBOX_STATES.has(handle.state)) {
      throw new AgentOsError('AGENTOS_ADOPTION_STATE_INVALID', `终态沙箱 ${handle.state} 不可 promote`)
    }
    if (!isTrue(approval.testEvidence.passed) || approval.testEvidence.summary.trim().length === 0) {
      throw new AgentOsError('AGENTOS_SANDBOX_PROMOTE_UNVERIFIED', 'Promote 被拒绝：缺少通过的测试验证证据')
    }
    if (!isTrue(approval.approvedByUser)) {
      throw new AgentOsError('AGENTOS_SANDBOX_PROMOTE_UNVERIFIED', 'Promote 被拒绝：未经用户批准')
    }
    const latest = handle.snapshots.find(snap => snap.snapshotRef === diffRef)
    const chosenRef = latest !== undefined ? latest.snapshotRef : diffRef
    const snapshotDir = this.snapshotDirs.get(chosenRef)
    if (snapshotDir === undefined || !existsSync(join(snapshotDir, 'files'))) {
      throw new AgentOsError('AGENTOS_SANDBOX_PROMOTE_UNVERIFIED', `找不到快照 ${diffRef}，无法验证 promote`)
    }
    const snapshotFiles = join(snapshotDir, 'files')
    const diff = diffSnapshotAgainstBase(this.baseWorkspaceDir, snapshotFiles)
    const touchesExisting = diff.changed.length > 0 || diff.removed.length > 0 || approval.touchesExistingFiles
    if (touchesExisting) {
      const token = approval.g2ApprovalToken
      const tokenValid = token !== undefined && token.trim().length > 0
        && (this.verifyG2Token === undefined ? true : this.verifyG2Token(token))
      if (!tokenValid) {
        throw new AgentOsError('AGENTOS_POLICY_CONFIRMATION_REQUIRED', 'Promote 覆盖/删除既有文件需要有效 G2 确认 token')
      }
    }
    const writes = [...diff.changed, ...diff.added]
    applySnapshotChanges(snapshotFiles, this.baseWorkspaceDir, writes, diff.removed)
    this.transition(handle, 'promoted')
    handle.lastActiveMs = this.now()
    this.audit?.append('sandbox.promote', {
      sandboxId: handle.sandboxId,
      snapshotRef: chosenRef,
      promotedFiles: writes.length,
      removedFiles: diff.removed.length,
      g2Approved: touchesExisting,
      testSummary: approval.testEvidence.summary,
    }, 'sandbox', this.now())
    return Promise.resolve({
      promotedFiles: writes.length,
      removedFiles: diff.removed.length,
      targetWorkspace: this.baseWorkspaceDir,
      snapshotRef: chosenRef,
      isolationLabel: handle.label,
    })
  }

  /**
   * Restore the sandbox workspace to a snapshot (defaults to the most recent snapshot).
   * @param handle - sandbox handle.
   * @param snapshotRef - optional snapshot reference id.
   * @returns restored handle.
   */
  rollback(handle: SandboxHandle, snapshotRef?: string): Promise<SandboxHandle> {
    const chosenRef = snapshotRef ?? handle.snapshots.at(-1)?.snapshotRef
    if (chosenRef === undefined) {
      throw new AgentOsError('AGENTOS_SANDBOX_PROMOTE_UNVERIFIED', '没有可用于回滚的快照')
    }
    const snapshotDir = this.snapshotDirs.get(chosenRef)
    if (snapshotDir === undefined) {
      throw new AgentOsError('AGENTOS_SANDBOX_PROMOTE_UNVERIFIED', `未知快照引用 ${chosenRef}`)
    }
    restoreSnapshot(snapshotDir, handle.workspaceDir)
    handle.rollbackFromRef = chosenRef
    handle.lastActiveMs = this.now()
    this.transition(handle, 'rolled-back')
    this.audit?.append('sandbox.rollback', { sandboxId: handle.sandboxId, snapshotRef: chosenRef }, 'sandbox', this.now())
    return Promise.resolve(handle)
  }

  /**
    * Archive a sandbox: takes a final secret-filtered snapshot, writes an archive summary (no secrets), removes the live lease
    * directory, and marks archived.
   * @param handle - sandbox handle.
   * @param reason - archival reason (e.g. `ttl-expired`, `task-completed`).
   * @returns archive reference and summary.
   */
  archive(handle: SandboxHandle, reason: string): Promise<SandboxArchiveResult> {
    if (handle.archivedRef !== undefined) {
      const existingDir = this.snapshotDirs.get(handle.archivedRef)
      void existingDir
      return Promise.resolve({
        archivedRef: handle.archivedRef,
        summary: `已归档（幂等返回）：${reason}`,
        isolationLabel: handle.label,
      })
    }
    const archiveDir = join(this.rootDir, 'archives', handle.sandboxId)
    mkdirSync(archiveDir, { recursive: true })
    const snapshotRef = `arc_${String(this.counter + 1)}_${handle.sandboxId}`
    this.counter += 1
    const snapshotDir = join(this.rootDir, 'snapshots', snapshotRef)
    const info = existsSync(handle.workspaceDir)
      ? writeSnapshot(handle.workspaceDir, snapshotDir, {
        snapshotRef,
        label: `archive:${reason}`,
        createdAt: toIso(this.now()),
        isolationLabel: handle.label,
      })
      : { snapshotRef, label: reason, createdAt: toIso(this.now()), isolationLabel: handle.label, fileCount: 0, manifestDigest: 'none', redactedPaths: [] }
    this.snapshotDirs.set(snapshotRef, snapshotDir)
    const summary = `沙箱 ${handle.sandboxId} 归档：原因=${reason}；快照=${snapshotRef}；文件数=${String(info.fileCount)}；隔离=${handle.label}`
    writeFileSync(join(archiveDir, 'summary.json'), JSON.stringify({
      sandboxId: handle.sandboxId,
      taskId: handle.taskId,
      reason,
      snapshotRef,
      manifestDigest: info.manifestDigest,
      redactedPaths: info.redactedPaths,
      summary,
      archivedAt: toIso(this.now()),
    }, null, 2), 'utf8')
    if (existsSync(handle.workspaceDir)) {
      rmSync(handle.workspaceDir, { recursive: true, force: true })
    }
    handle.archivedRef = snapshotRef
    handle.lastActiveMs = this.now()
    if (handle.state !== 'provisioning' && !TERMINAL_SANDBOX_STATES.has(handle.state)) {
      handle.state = reason === 'ttl-expired' ? 'expired' : 'archived'
    }
    this.audit?.append('sandbox.archive', {
      sandboxId: handle.sandboxId,
      reason,
      snapshotRef,
      state: handle.state,
    }, 'sandbox', this.now())
    return Promise.resolve({ archivedRef: snapshotRef, summary, isolationLabel: handle.label })
  }

  /**
   * Return current handle status (also checks TTL expiry).
   * @param handle - sandbox handle.
   * @returns the same handle after TTL state check.
   */
  status(handle: SandboxHandle): Promise<SandboxHandle> {
    this.sweepIdle(this.now())
    return Promise.resolve(handle)
  }

  /**
   * Archive all active handles whose idle time exceeded their TTL.
   * @param nowMs - clock override (defaults to provider clock).
   * @returns sandboxIds archived by this sweep.
   */
  sweepIdle(nowMs: number = this.now()): string[] {
    const expiredIds: string[] = []
    for (const handle of this.handles.values()) {
      if (TERMINAL_SANDBOX_STATES.has(handle.state)) continue
      if (nowMs - handle.lastActiveMs >= handle.ttlMs) {
        void this.archive(handle, 'ttl-expired')
        handle.state = 'expired'
        expiredIds.push(handle.sandboxId)
      }
    }
    return expiredIds
  }

  /**
   * Read archived summary JSON for verification tests.
   * @param sandboxId - sandbox id.
   * @returns parsed summary object or undefined.
   */
  readArchiveSummary(sandboxId: string): Record<string, unknown> | undefined {
    const path = join(this.rootDir, 'archives', sandboxId, 'summary.json')
    if (!existsSync(path)) return undefined
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isRecord(parsed) ? parsed : undefined
  }
}
