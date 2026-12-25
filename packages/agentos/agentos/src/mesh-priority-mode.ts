/**
 * G2-gated desktop priority-mode coordinator for the Personal Agent Mesh.
 *
 * The coordinator turns a priority-mode change into a G2 approval request bound
 * to a canonical digest of `{ mode, requestedBy }`. It never touches the host
 * port while the request is pending: the port is called only after the approval
 * is approved and consumed exactly once. Missing or unsupported ports fail closed.
 */

import {
  AgentOsError,
  canonicalJson,
  isAgentOsError,
  isRecord,
  sha256Hex,
  type AuditLedger,
} from '@deepseek-ai/dsh-agentos-core'
import type { PersonalAgentMesh } from '@deepseek-ai/dsh-agentos-mesh'

/**
 * Supported desktop priority modes.
 */
export type MeshPriorityMode = 'standard' | 'performance' | 'hibernate'

/**
 * Runtime enumeration of supported priority modes.
 */
export const MESH_PRIORITY_MODES: readonly MeshPriorityMode[] = Object.freeze([
  'standard',
  'performance',
  'hibernate',
])

/**
 * Approval action kind bound to every priority-mode change.
 */
export const PRIORITY_MODE_ACTION_KIND = 'priority-mode.change' as const

/**
 * Narrow status shape reported by the desktop priority-mode host port.
 */
export interface MeshPriorityModeStatus {
  readonly supported: boolean
  readonly mode?: string
  readonly phase?: string
  readonly reason?: string
}

/**
 * Narrow host port abstracting desktop priority-mode control (never Electron).
 */
export interface MeshPriorityModePort {
  /**
   * Report whether the host can apply priority modes and its current state.
   * @returns priority-mode capability status.
   */
  status(): Promise<MeshPriorityModeStatus> | MeshPriorityModeStatus
  /**
   * Apply one approved priority-mode change.
   * @param input - validated mode plus the consumed approval request id.
   * @returns host-specific acknowledgement or result.
   */
  begin(input: { mode: MeshPriorityMode; requestId: string }): Promise<unknown>
  /**
   * Optional cancellation hook for an in-flight mode change.
   * @returns host-specific cancellation result.
   */
  cancel?(): Promise<unknown>
}

/**
 * Options for constructing a {@link MeshPriorityModeCoordinator}.
 */
export interface MeshPriorityModeCoordinatorOptions {
  readonly mesh: PersonalAgentMesh
  readonly port?: MeshPriorityModePort
  readonly audit: AuditLedger
  readonly nodeId: string
  readonly requestedBy?: string
  readonly now?: () => number
}

/**
 * Result of submitting a pending priority-mode approval request.
 */
export interface MeshPriorityModeRequestResult {
  readonly requestId: string
  readonly actionKind: typeof PRIORITY_MODE_ACTION_KIND
  readonly actionDigest: string
  readonly status: 'pending'
}

/**
 * Result of applying one approved priority-mode request.
 */
export interface MeshPriorityModeApplyResult {
  readonly requestId: string
  readonly mode: MeshPriorityMode
  readonly status: 'applied'
  readonly result: unknown
}

/**
 * One not-yet-applied priority-mode request shown in a diagnostic snapshot.
 */
export interface MeshPriorityModePendingSnapshot {
  readonly requestId: string
  readonly mode: MeshPriorityMode
  readonly actionDigest: string
  readonly requestedBy: string
  readonly approvalStatus: string
}

/**
 * Diagnostic snapshot of the priority-mode coordinator (no secrets).
 */
export interface MeshPriorityModeSnapshot {
  readonly status: MeshPriorityModeStatus
  readonly pending: readonly MeshPriorityModePendingSnapshot[]
}

interface StoredPriorityRequest {
  readonly mode: MeshPriorityMode
  readonly actionDigest: string
  readonly requestedBy: string
}

function errorCodeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return error instanceof Error ? error.name : 'UNKNOWN'
}

function summarizePortResult(result: unknown): Record<string, unknown> {
  if (isRecord(result)) {
    return {
      kind: 'object',
      ok: typeof result['ok'] === 'boolean' ? result['ok'] : null,
      accepted: typeof result['accepted'] === 'boolean' ? result['accepted'] : null,
      phase: typeof result['phase'] === 'string' ? result['phase'].slice(0, 64) : null,
      keys: Object.keys(result).slice(0, 16),
    }
  }
  return { kind: result === null ? 'null' : typeof result }
}

/**
 * Type guard for {@link MeshPriorityMode}.
 * @param value - candidate value.
 * @returns true when the value is a supported priority mode.
 */
export function isMeshPriorityMode(value: unknown): value is MeshPriorityMode {
  return typeof value === 'string' && (MESH_PRIORITY_MODES as readonly string[]).includes(value)
}

/**
 * Compute the canonical approval digest for a priority-mode change.
 * @param mode - target priority mode.
 * @param requestedBy - requesting actor (defaults to `main-agent`).
 * @returns lowercase hex SHA-256 digest over canonical `{ mode, requestedBy }` JSON.
 */
export function priorityModeActionDigest(mode: MeshPriorityMode, requestedBy = 'main-agent'): string {
  return sha256Hex(canonicalJson({ mode, requestedBy }))
}

/**
 * Fail-closed coordinator between mesh G2 approvals and a desktop priority-mode port.
 */
export class MeshPriorityModeCoordinator {
  private readonly mesh: PersonalAgentMesh
  private readonly port: MeshPriorityModePort | undefined
  private readonly audit: AuditLedger
  private readonly nodeId: string
  private readonly requestedBy: string
  private readonly now: () => number
  private readonly known = new Map<string, StoredPriorityRequest>()
  private readonly pending = new Set<string>()

  /**
   * @param options - mesh control plane, optional port, audit ledger, local node id and actor.
   */
  constructor(options: MeshPriorityModeCoordinatorOptions) {
    if (options.nodeId.trim() === '') {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '优先模式协调器需要非空 nodeId')
    }
    const requestedBy = options.requestedBy ?? 'main-agent'
    if (requestedBy.trim() === '') {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '优先模式请求者不能为空')
    }
    this.mesh = options.mesh
    this.port = options.port
    this.audit = options.audit
    this.nodeId = options.nodeId
    this.requestedBy = requestedBy
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * Read the current priority-mode status, failing closed when no port is configured or it errors.
   * @returns status snapshot with at least `supported`.
   */
  async status(): Promise<MeshPriorityModeStatus> {
    if (this.port === undefined) {
      return {
        supported: false,
        mode: 'standard',
        phase: 'unavailable',
        reason: 'priority port not configured',
      }
    }
    let raw: MeshPriorityModeStatus
    try {
      raw = await this.port.status()
    } catch {
      return {
        supported: false,
        mode: 'standard',
        phase: 'degraded',
        reason: 'priority port status failed',
      }
    }
    if (!raw.supported) {
      return {
        supported: false,
        ...(raw.mode !== undefined ? { mode: raw.mode } : {}),
        ...(raw.phase !== undefined ? { phase: raw.phase } : {}),
        reason: raw.reason ?? 'priority mode unsupported',
      }
    }
    return {
      supported: true,
      ...(raw.mode !== undefined ? { mode: raw.mode } : {}),
      ...(raw.phase !== undefined ? { phase: raw.phase } : {}),
      ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
    }
  }

  /**
   * Submit a G2 approval request for a priority-mode change without touching the port.
   * @param mode - requested priority mode.
   * @returns pending request identity and canonical digest.
   */
  async request(mode: MeshPriorityMode): Promise<MeshPriorityModeRequestResult> {
    if (!isMeshPriorityMode(mode)) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', `非法优先模式：${String(mode)}`, {
        reason: 'INVALID_PRIORITY_MODE',
        mode: typeof mode === 'string' ? mode : null,
      })
    }
    await this.requireSupportedPort()
    const actionDigest = priorityModeActionDigest(mode, this.requestedBy)
    const approval = this.mesh.approvals.submit({
      actionKind: PRIORITY_MODE_ACTION_KIND,
      actionDigest,
      riskClass: 'G2',
      originNodeId: this.nodeId,
      summary: `priority mode -> ${mode}`,
    })
    this.known.set(approval.requestId, {
      mode,
      actionDigest,
      requestedBy: this.requestedBy,
    })
    this.pending.add(approval.requestId)
    return {
      requestId: approval.requestId,
      actionKind: PRIORITY_MODE_ACTION_KIND,
      actionDigest,
      status: 'pending',
    }
  }

  /**
   * Consume one approved request and apply its priority mode through the port exactly once.
   * @param requestId - approval request id previously created by this coordinator.
   * @returns applied request identity plus the host result.
   */
  async applyApproved(requestId: string): Promise<MeshPriorityModeApplyResult> {
    if (typeof requestId !== 'string' || requestId.trim() === '') {
      throw new AgentOsError('AGENTOS_APPROVAL_INVALID', '优先模式应用缺少 requestId', {
        reason: 'REQUEST_NOT_FOUND',
      })
    }
    const stored = this.known.get(requestId)
    if (stored === undefined) {
      throw new AgentOsError('AGENTOS_APPROVAL_INVALID', `优先模式协调器不认识该审批请求：${requestId}`, {
        requestId,
        reason: 'UNKNOWN_PRIORITY_REQUEST',
      })
    }
    if (this.port === undefined) {
      throw new AgentOsError('AGENTOS_MESH_CAPABILITY_UNAVAILABLE', '未配置优先模式端口，拒绝应用优先模式', {
        reason: 'PORT_NOT_CONFIGURED',
      })
    }
    const approval = this.mesh.approvals.get(requestId)
    if (approval.status !== 'approved') {
      if (approval.status === 'consumed') {
        throw new AgentOsError('AGENTOS_APPROVAL_ALREADY_USED', '审批请求已消费，不能重复应用优先模式', {
          requestId,
          status: approval.status,
        })
      }
      if (approval.status === 'expired') {
        throw new AgentOsError('AGENTOS_APPROVAL_EXPIRED', '审批请求已过期，不能应用优先模式', {
          requestId,
          status: approval.status,
        })
      }
      throw new AgentOsError('AGENTOS_POLICY_DENIED', `优先模式审批尚未批准（当前状态 ${approval.status}）`, {
        requestId,
        status: approval.status,
        reason: 'PRIORITY_MODE_NOT_APPROVED',
      })
    }
    if (approval.actionKind !== PRIORITY_MODE_ACTION_KIND || approval.actionDigest !== stored.actionDigest) {
      throw new AgentOsError('AGENTOS_APPROVAL_PARAMS_MISMATCH', '审批请求绑定的优先模式参数不匹配', {
        requestId,
        reason: 'ACTION_MISMATCH',
      })
    }
    this.mesh.approvals.consume(requestId, PRIORITY_MODE_ACTION_KIND, stored.actionDigest)

    let result: unknown
    try {
      result = await this.port.begin({ mode: stored.mode, requestId })
    } catch (error) {
      this.pending.delete(requestId)
      this.audit.append('mesh.priority_mode.apply_failed', {
        requestId,
        mode: stored.mode,
        requestedBy: stored.requestedBy,
        errorCode: errorCodeOf(error),
      }, 'host', this.now())
      throw error
    }
    this.pending.delete(requestId)
    this.audit.append('mesh.priority_mode.applied', {
      requestId,
      mode: stored.mode,
      requestedBy: stored.requestedBy,
      result: summarizePortResult(result),
    }, 'host', this.now())
    return {
      requestId,
      mode: stored.mode,
      status: 'applied',
      result,
    }
  }

  /**
   * Build a secret-free snapshot of current port status and not-yet-applied requests.
   * @returns status plus pending request summaries.
   */
  async snapshot(): Promise<MeshPriorityModeSnapshot> {
    const status = await this.status()
    const pending: MeshPriorityModePendingSnapshot[] = []
    for (const requestId of [...this.pending].sort((left, right) => left.localeCompare(right))) {
      const stored = this.known.get(requestId)
      if (stored === undefined) {
        this.pending.delete(requestId)
        continue
      }
      let approvalStatus: string
      try {
        approvalStatus = this.mesh.approvals.get(requestId).status
      } catch (error) {
        if (!isAgentOsError(error, 'AGENTOS_APPROVAL_INVALID') && !isAgentOsError(error, 'AGENTOS_APPROVAL_EXPIRED')) {
          throw error
        }
        this.pending.delete(requestId)
        continue
      }
      if (approvalStatus === 'denied' || approvalStatus === 'cancelled' || approvalStatus === 'expired' || approvalStatus === 'consumed') {
        this.pending.delete(requestId)
        continue
      }
      pending.push({
        requestId,
        mode: stored.mode,
        actionDigest: stored.actionDigest,
        requestedBy: stored.requestedBy,
        approvalStatus,
      })
    }
    return { status, pending }
  }

  private async requireSupportedPort(): Promise<MeshPriorityModePort> {
    if (this.port === undefined) {
      throw new AgentOsError('AGENTOS_MESH_CAPABILITY_UNAVAILABLE', '未配置优先模式端口，拒绝优先模式变更', {
        reason: 'PORT_NOT_CONFIGURED',
      })
    }
    let portStatus: MeshPriorityModeStatus
    try {
      portStatus = await this.port.status()
    } catch (error) {
      throw new AgentOsError('AGENTOS_MESH_CAPABILITY_UNAVAILABLE', '优先模式端口状态不可读，拒绝优先模式变更', {
        reason: 'PORT_STATUS_FAILED',
      }, { cause: error })
    }
    if (!portStatus.supported) {
      throw new AgentOsError('AGENTOS_MESH_CAPABILITY_UNAVAILABLE', '当前宿主不支持优先模式，拒绝优先模式变更', {
        reason: 'PORT_UNSUPPORTED',
        mode: portStatus.mode ?? null,
      })
    }
    return this.port
  }
}
