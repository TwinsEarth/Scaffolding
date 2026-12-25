import { isRecord, randomId, toIso } from '@deepseek-ai/dsh-agentos-core'
import { AgentOsError } from '@deepseek-ai/dsh-agentos-core'
import {
  ISOLATION_LABELS,
  type SandboxArchiveResult,
  type SandboxExecResult,
  type SandboxHandle,
  type SandboxPromoteApproval,
  type SandboxPromoteResult,
  type SandboxProvider,
  type SandboxProvisionInput,
  type SandboxSnapshotInfo,
} from './types.ts'

/**
  * Dynamic bridge to the Wengcheng (瓮城) plugin running inside the host. Injected by host wiring — this package never imports
  * `@twinsearth/*` directly.
 */
export interface WengchengBridge {
  /** Optional readiness probe from the host plugin mount status. */
  isReady?: () => boolean | Promise<boolean>
  /** Invoke a Wengcheng tool by its registered tool name. */
  call: (toolName: string, args: Record<string, unknown>) => Promise<unknown>
}

/**
 * Configurable tool names mapped onto Wengcheng tools via the bridge.
 */
export interface WengchengToolMap {
  readonly health: string
  readonly provision: string
  readonly exec: string
  readonly snapshot: string
  readonly open: string
  readonly promote: string
  readonly archive: string
  readonly status: string
}

/**
 * Default tool names (overridable per host profile to match installed Wengcheng 3.13.5 tools).
 */
export const DEFAULT_WENGCHENG_TOOLS: WengchengToolMap = {
  health: 'fang_status',
  provision: 'fang_sandbox_create',
  exec: 'fang_sandbox_exec',
  snapshot: 'fang_sandbox_snapshot',
  open: 'fang_sandbox_open',
  promote: 'fang_sandbox_promote',
  archive: 'fang_sandbox_archive',
  status: 'fang_sandbox_status',
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      rejectPromise(new AgentOsError('AGENTOS_SANDBOX_UNAVAILABLE', `瓮城 bridge 调用超时（${String(timeoutMs)}ms）`))
    }, timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolvePromise(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        rejectPromise(new AgentOsError('AGENTOS_SANDBOX_UNAVAILABLE', `瓮城 bridge 调用失败：${String(error)}`))
      },
    )
  })
}

/**
  * Wengcheng (瓮城) sandbox provider adapter (Decision 2: aggressive tasks sink to Wengcheng avatars). Communicates exclusively through
  * an injected bridge. Records accurate isolation labels and never promotes without test evidence and G2 token where existing files
  * are overwritten.
 */
export class WengchengSandboxProvider implements SandboxProvider {
  /**
   * WengchengSandboxProvider.providerId contract.
   */
  readonly providerId = 'wengcheng'
  private readonly bridge: WengchengBridge
  private readonly tools: WengchengToolMap
  private readonly timeoutMs: number
  private readonly bridgeIds = new Map<string, string>()
  private readonly handles = new Map<string, SandboxHandle>()
  private readonly now: () => number
  private lastStatusError: string | undefined

  /**
   * Construct a Wengcheng provider.
   * @param bridge - injected host bridge to Wengcheng tools.
   * @param options - optional tool-name map, call timeout, and clock override.
   */
  constructor(bridge: WengchengBridge, options: { tools?: Partial<WengchengToolMap>; timeoutMs?: number; now?: () => number } = {}) {
    this.bridge = bridge
    this.tools = { ...DEFAULT_WENGCHENG_TOOLS, ...options.tools }
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * Probe Wengcheng bridge readiness (fail-closed on throw/timeout).
   * @returns the wengcheng sandbox provider.health result.
   */
  async health(): Promise<{ ok: boolean; detail?: string }> {
    try {
      if (this.bridge.isReady !== undefined) {
        const ready = await this.bridge.isReady()
        if (!ready) return { ok: false, detail: '瓮城 bridge 未就绪（isReady=false）' }
      }
      const res = await withTimeout(this.bridge.call(this.tools.health, {}), this.timeoutMs)
      if (isRecord(res) && res['ok'] === false) {
        return { ok: false, detail: '瓮城 health 返回 ok=false' }
      }
      return { ok: true, detail: '瓮城分身 bridge 在线（隔离强度由瓮城实例决定，非强 VM 承诺）' }
    } catch (error) {
      return { ok: false, detail: `瓮城 bridge 健康检查失败：${String(error)}` }
    }
  }

  /**
   * Provision a Wengcheng avatar sandbox.
   * @param input - sandbox provisioning request.
   * @returns local tracked handle linked to the bridge sandbox id.
   */
  async provision(input: SandboxProvisionInput): Promise<SandboxHandle> {
    if (input.externalUntrusted === true && input.isolation !== 'container') {
      throw new AgentOsError('AGENTOS_CONTAINER_REQUIRED', '瓮城非容器模式不能直接承接外部不可信任务（Decision 5）')
    }
    const raw = await withTimeout(this.bridge.call(this.tools.provision, {
      taskId: input.taskId,
      baseTemplate: input.baseTemplate,
      isolation: input.isolation,
      networkPolicy: input.networkPolicy,
      budgetId: input.budgetId,
      ttlMs: input.ttlMs,
      externalUntrusted: input.externalUntrusted === true,
    }), this.timeoutMs)
    let bridgeId: string | undefined
    if (isRecord(raw) && typeof raw['sandboxId'] === 'string') bridgeId = raw['sandboxId']
    else if (isRecord(raw) && typeof raw['id'] === 'string') bridgeId = raw['id']
    if (bridgeId === undefined) {
      throw new AgentOsError('AGENTOS_SANDBOX_UNAVAILABLE', '瓮城 provision 返回缺少 sandboxId', { responseKeys: isRecord(raw) ? Object.keys(raw) : [] })
    }
    const nowMs = this.now()
    const sandboxId = `wc_${randomId('sbx').slice(0, 18)}`
    const handle: SandboxHandle = {
      sandboxId,
      taskId: input.taskId,
      providerId: this.providerId,
      isolation: input.isolation,
      label: input.isolation === 'container' ? ISOLATION_LABELS.container : ISOLATION_LABELS.process,
      state: 'ready',
      createdAtMs: nowMs,
      ttlMs: Math.max(1000, input.ttlMs),
      lastActiveMs: nowMs,
      workspaceDir: isRecord(raw) && typeof raw['workspaceDir'] === 'string' ? raw['workspaceDir'] : '',
      baseWorkspaceDir: undefined,
      budgetId: input.budgetId,
      networkPolicy: input.networkPolicy,
      snapshots: [],
      archivedRef: undefined,
      rollbackFromRef: undefined,
    }
    this.bridgeIds.set(sandboxId, bridgeId)
    this.handles.set(sandboxId, handle)
    return handle
  }

  /**
   * Execute a command in the Wengcheng avatar through the bridge.
   * @param handle - Wengcheng sandbox handle.
   * @param command - shell command string.
   * @param opts - optional timeout override.
   * @returns structured command execution result with exact isolation label.
   */
  async exec(handle: SandboxHandle, command: string, opts?: { cwd?: string; timeoutMs?: number }): Promise<SandboxExecResult> {
    const bridgeId = this.bridgeIds.get(handle.sandboxId)
    if (bridgeId === undefined) throw new AgentOsError('AGENTOS_SANDBOX_NOT_FOUND', '瓮城沙箱未在本进程登记')
    const timeoutMs = opts?.timeoutMs ?? 30_000
    const raw = await withTimeout(this.bridge.call(this.tools.exec, {
      sandboxId: bridgeId,
      command,
      cwd: opts?.cwd ?? handle.workspaceDir,
      timeoutMs,
    }), timeoutMs + 5_000)
    handle.lastActiveMs = this.now()
    handle.state = 'running'
    const record = isRecord(raw) ? raw : {}
    return {
      exitCode: typeof record['exitCode'] === 'number' ? record['exitCode'] : 0,
      stdout: typeof record['stdout'] === 'string' ? record['stdout'] : '',
      stderr: typeof record['stderr'] === 'string' ? record['stderr'] : '',
      timedOut: record['timedOut'] === true,
      isolationLabel: handle.label,
      durationMs: typeof record['durationMs'] === 'number' ? record['durationMs'] : 0,
    }
  }

  /**
   * Snapshot a Wengcheng avatar via the bridge.
   * @param handle - sandbox handle.
   * @param label - snapshot label.
   * @returns snapshot info with digest and isolation label.
   */
  async snapshot(handle: SandboxHandle, label: string): Promise<SandboxSnapshotInfo> {
    const bridgeId = this.bridgeIds.get(handle.sandboxId)
    if (bridgeId === undefined) throw new AgentOsError('AGENTOS_SANDBOX_NOT_FOUND', '瓮城沙箱未在本进程登记')
    const raw = await withTimeout(this.bridge.call(this.tools.snapshot, { sandboxId: bridgeId, label }), this.timeoutMs)
    let ref = `wc_snap_${randomId('r').slice(0, 10)}`
    if (isRecord(raw) && typeof raw['snapshotRef'] === 'string') ref = raw['snapshotRef']
    else if (isRecord(raw) && typeof raw['id'] === 'string') ref = raw['id']
    const info: SandboxSnapshotInfo = {
      snapshotRef: ref,
      label,
      createdAt: toIso(this.now()),
      isolationLabel: handle.label,
      fileCount: isRecord(raw) && typeof raw['fileCount'] === 'number' ? raw['fileCount'] : 0,
      manifestDigest: isRecord(raw) && typeof raw['manifestDigest'] === 'string' ? raw['manifestDigest'] : ref,
      redactedPaths: [],
    }
    handle.snapshots.push(info)
    handle.state = 'snapshot'
    handle.lastActiveMs = this.now()
    return info
  }

  /**
   * Open URL for a Wengcheng avatar.
   * @param handle - sandbox handle.
   * @returns URL returned by bridge or placeholder identifier URL.
   */
  async open(handle: SandboxHandle): Promise<{ url: string }> {
    const bridgeId = this.bridgeIds.get(handle.sandboxId)
    if (bridgeId === undefined) throw new AgentOsError('AGENTOS_SANDBOX_NOT_FOUND', '瓮城沙箱未在本进程登记')
    const raw = await withTimeout(this.bridge.call(this.tools.open, { sandboxId: bridgeId }), this.timeoutMs)
    if (isRecord(raw) && typeof raw['url'] === 'string') return { url: raw['url'] }
    return { url: `wengcheng://sandbox/${bridgeId}` }
  }

  /**
   * Promote a Wengcheng snapshot after local verification evidence and approval checks.
   * @param handle - sandbox handle.
   * @param diffRef - snapshot reference.
   * @param approval - user approval, test evidence, and G2 token where required.
   * @returns promote summary.
   */
  async promote(handle: SandboxHandle, diffRef: string, approval: SandboxPromoteApproval): Promise<SandboxPromoteResult> {
    if (!approval.testEvidence.passed || approval.testEvidence.summary.trim().length === 0) {
      throw new AgentOsError('AGENTOS_SANDBOX_PROMOTE_UNVERIFIED', '瓮城 promote 缺少通过的测试证据')
    }
    if (!approval.approvedByUser) {
      throw new AgentOsError('AGENTOS_SANDBOX_PROMOTE_UNVERIFIED', '瓮城 promote 未经用户批准')
    }
    if (approval.touchesExistingFiles && (approval.g2ApprovalToken === undefined || approval.g2ApprovalToken.trim().length === 0)) {
      throw new AgentOsError('AGENTOS_POLICY_CONFIRMATION_REQUIRED', '瓮城 promote 覆盖既有文件需要 G2 token')
    }
    const bridgeId = this.bridgeIds.get(handle.sandboxId)
    if (bridgeId === undefined) throw new AgentOsError('AGENTOS_SANDBOX_NOT_FOUND', '瓮城沙箱未在本进程登记')
    const raw = await withTimeout(this.bridge.call(this.tools.promote, {
      sandboxId: bridgeId,
      diffRef,
      testEvidence: approval.testEvidence.summary,
      g2Token: approval.g2ApprovalToken ?? '',
    }), this.timeoutMs)
    handle.state = 'promoted'
    handle.lastActiveMs = this.now()
    const rec = isRecord(raw) ? raw : {}
    return {
      promotedFiles: typeof rec['promotedFiles'] === 'number' ? rec['promotedFiles'] : 0,
      removedFiles: typeof rec['removedFiles'] === 'number' ? rec['removedFiles'] : 0,
      targetWorkspace: handle.workspaceDir,
      snapshotRef: diffRef,
      isolationLabel: handle.label,
    }
  }

  /**
   * Archive a Wengcheng avatar via the bridge.
   * @param handle - sandbox handle.
   * @param reason - archive reason.
   * @returns archive summary.
   */
  async archive(handle: SandboxHandle, reason: string): Promise<SandboxArchiveResult> {
    const bridgeId = this.bridgeIds.get(handle.sandboxId)
    if (bridgeId === undefined) throw new AgentOsError('AGENTOS_SANDBOX_NOT_FOUND', '瓮城沙箱未在本进程登记')
    await withTimeout(this.bridge.call(this.tools.archive, { sandboxId: bridgeId, reason }), this.timeoutMs)
    handle.state = 'archived'
    handle.archivedRef = bridgeId
    handle.lastActiveMs = this.now()
    return {
      archivedRef: bridgeId,
      summary: `瓮城沙箱 ${bridgeId} 已归档（${reason}）`,
      isolationLabel: handle.label,
    }
  }

  /**
   * Last status-polling error message recorded by status (undefined when healthy).
   * @returns last recorded status error string, or undefined.
   */
  lastStatusErrorMessage(): string | undefined {
    return this.lastStatusError
  }

  /**
   * Query Wengcheng handle status through bridge and update local mirror.
   * @param handle - sandbox handle.
   * @returns local handle updated with bridge state.
   */
  async status(handle: SandboxHandle): Promise<SandboxHandle> {
    const bridgeId = this.bridgeIds.get(handle.sandboxId)
    if (bridgeId !== undefined) {
      try {
        const raw = await withTimeout(this.bridge.call(this.tools.status, { sandboxId: bridgeId }), this.timeoutMs)
        if (isRecord(raw) && typeof raw['state'] === 'string') {
          const state = raw['state']
          if (state === 'archived') handle.state = 'archived'
          else if (state === 'running') handle.state = 'running'
          else if (state === 'ready') handle.state = 'ready'
        }
        this.lastStatusError = undefined
      } catch (error) {
        // Status polling failure keeps last confirmed state without optimistic transition.
        this.lastStatusError = String(error)
      }
    }
    return handle
  }
}
