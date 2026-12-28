/**
 * Unified cross-device approval inbox for the Personal Agent Mesh.
 *
 * Only G2 confirmation requests are queueable; G3 is rejected outright. Decisions
 * bind to the action digest and kind, and approval tokens are single-use. Expired
 * requests fail closed. State can be persisted as JSON for restart recovery.
 *
 * @module @deepseek-ai/dsh-agentos-mesh/approval-inbox
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  AgentOsError,
  isRecord,
  randomId,
  toIso,
  type AuditLedger,
} from '@deepseek-ai/dsh-agentos-core'
import type {
  MeshApprovalRequest,
  MeshApprovalStatus,
  MeshApprovalSubmitInput,
} from './types.ts'

const DEFAULT_TTL_MS = 15 * 60_000

type MutableApprovalRequest = { -readonly [K in keyof MeshApprovalRequest]: MeshApprovalRequest[K] }

function cloneRequest(request: MeshApprovalRequest): MeshApprovalRequest {
  return { ...request }
}

function parseApprovalStatus(value: unknown): MeshApprovalStatus | null {
  switch (value) {
    case 'pending':
    case 'approved':
    case 'denied':
    case 'expired':
    case 'cancelled':
    case 'consumed':
      return value
    default:
      return null
  }
}

function parseApprovalRecord(raw: Readonly<Record<string, unknown>>): MutableApprovalRequest {
  const requestId = raw['requestId']
  const actionKind = raw['actionKind']
  const actionDigest = raw['actionDigest']
  const riskClass = raw['riskClass']
  const originNodeId = raw['originNodeId']
  const sessionId = raw['sessionId']
  const summary = raw['summary']
  const createdAt = raw['createdAt']
  const expiresAtMs = raw['expiresAtMs']
  const status = parseApprovalStatus(raw['status'])
  const decidedBy = raw['decidedBy']
  const decidedAt = raw['decidedAt']
  const consumedAt = raw['consumedAt']
  if (
    typeof requestId !== 'string'
    || typeof actionKind !== 'string'
    || typeof actionDigest !== 'string'
    || (riskClass !== 'G2' && riskClass !== 'G3')
    || typeof originNodeId !== 'string'
    || (sessionId !== null && typeof sessionId !== 'string')
    || (summary !== null && typeof summary !== 'string')
    || typeof createdAt !== 'string'
    || typeof expiresAtMs !== 'number'
    || !Number.isFinite(expiresAtMs)
    || status === null
    || (decidedBy !== null && typeof decidedBy !== 'string')
    || (decidedAt !== null && typeof decidedAt !== 'string')
    || (consumedAt !== null && typeof consumedAt !== 'string')
  ) {
    throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '审批条目字段非法')
  }
  return {
    requestId,
    actionKind,
    actionDigest,
    riskClass,
    originNodeId,
    sessionId,
    summary,
    createdAt,
    expiresAtMs,
    status,
    decidedBy,
    decidedAt,
    consumedAt,
  }
}

/**
 * Options for `MeshApprovalInbox`.
 */
export interface MeshApprovalInboxOptions {
  readonly dataFilePath?: string
  readonly audit?: AuditLedger
  readonly now?: () => number
  readonly defaultTtlMs?: number
}

/**
 * Persistent approval queue with digest-bound single-use consumption.
 */
export class MeshApprovalInbox {
  private readonly requests = new Map<string, MutableApprovalRequest>()
  private readonly dataFilePath: string | undefined
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number
  private readonly defaultTtlMs: number

  /**
   * Construct an approval inbox and restore persisted requests when present.
   * @param options - optional JSON store path, audit ledger, clock and default TTL.
   */
  constructor(options: MeshApprovalInboxOptions = {}) {
    this.dataFilePath = options.dataFilePath
    this.audit = options.audit
    this.now = options.now ?? (() => Date.now())
    const ttl = options.defaultTtlMs ?? DEFAULT_TTL_MS
    if (!Number.isFinite(ttl) || ttl <= 0) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '审批默认 TTL 必须为正数')
    }
    this.defaultTtlMs = ttl
    if (this.dataFilePath !== undefined && existsSync(this.dataFilePath)) {
      this.load()
    }
  }

  /**
   * Submit a new approval request. G3 risk requests are rejected and never queued.
   * @param input - action identity, digest, risk class, origin and optional TTL.
   * @returns pending approval request copy.
   */
  submit(input: MeshApprovalSubmitInput): MeshApprovalRequest {
    if (input.actionKind.trim() === '' || input.actionDigest.trim() === '' || input.originNodeId.trim() === '') {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '审批请求必须提供非空 actionKind/actionDigest/originNodeId')
    }
    if (input.riskClass === 'G3') {
      this.audit?.append('mesh.approval.rejected', {
        actionKind: input.actionKind,
        actionDigest: input.actionDigest,
        riskClass: 'G3',
        reason: 'G3_NOT_QUEUEABLE',
      }, 'host', this.now())
      throw new AgentOsError('AGENTOS_POLICY_DENIED', 'G3 高风险动作禁止进入审批队列', {
        riskClass: 'G3',
        reason: 'G3_NOT_QUEUEABLE',
      })
    }
    const ttlMs = input.ttlMs ?? this.defaultTtlMs
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '审批 ttlMs 必须为正数')
    }
    const nowMs = this.now()
    const request: MutableApprovalRequest = {
      requestId: randomId('mapr'),
      actionKind: input.actionKind,
      actionDigest: input.actionDigest,
      riskClass: 'G2',
      originNodeId: input.originNodeId,
      sessionId: input.sessionId ?? null,
      summary: input.summary ?? null,
      createdAt: toIso(nowMs),
      expiresAtMs: nowMs + ttlMs,
      status: 'pending',
      decidedBy: null,
      decidedAt: null,
      consumedAt: null,
    }
    this.requests.set(request.requestId, request)
    this.persist()
    this.audit?.append('mesh.approval.submitted', {
      requestId: request.requestId,
      actionKind: request.actionKind,
      actionDigest: request.actionDigest,
      riskClass: request.riskClass,
      originNodeId: request.originNodeId,
    }, 'host', nowMs)
    return cloneRequest(request)
  }

  /**
   * Return one approval request after refreshing expiry.
   * @param requestId - approval request id.
   * @returns request copy.
   */
  get(requestId: string): MeshApprovalRequest {
    const request = this.requireRequest(requestId)
    if (this.refreshExpiry(request)) this.persist()
    return cloneRequest(request)
  }

  /**
   * List approval requests, optionally filtered by status, in deterministic request-id order.
   * @param status - optional status filter.
   * @returns request copies.
   */
  list(status?: MeshApprovalStatus): MeshApprovalRequest[] {
    this.expireStale()
    const result: MeshApprovalRequest[] = []
    for (const requestId of [...this.requests.keys()].sort((left, right) => left.localeCompare(right))) {
      const request = this.requests.get(requestId)
      if (request === undefined) continue
      if (status !== undefined && request.status !== status) continue
      result.push(cloneRequest(request))
    }
    return result
  }

  /**
   * Count currently pending, non-expired approvals.
   * @returns pending approval count.
   */
  pendingCount(): number {
    this.expireStale()
    let count = 0
    for (const request of this.requests.values()) {
      if (request.status === 'pending') count += 1
    }
    return count
  }

  /**
   * Approve a pending request.
   * @param requestId - approval request id.
   * @param decidedBy - human or host identity recording the decision.
   * @returns approved request copy.
   */
  approve(requestId: string, decidedBy: string): MeshApprovalRequest {
    if (decidedBy.trim() === '') {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '审批决定必须记录 decidedBy')
    }
    const request = this.requirePending(requestId, 'approve')
    const nowMs = this.now()
    request.status = 'approved'
    request.decidedBy = decidedBy
    request.decidedAt = toIso(nowMs)
    this.persist()
    this.audit?.append('mesh.approval.approved', {
      requestId: request.requestId,
      actionKind: request.actionKind,
      actionDigest: request.actionDigest,
      decidedBy,
    }, 'host', nowMs)
    return cloneRequest(request)
  }

  /**
   * Deny a pending request.
   * @param requestId - approval request id.
   * @param decidedBy - human or host identity recording the denial.
   * @returns denied request copy.
   */
  deny(requestId: string, decidedBy: string): MeshApprovalRequest {
    if (decidedBy.trim() === '') {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '审批拒绝必须记录 decidedBy')
    }
    const request = this.requirePending(requestId, 'deny')
    const nowMs = this.now()
    request.status = 'denied'
    request.decidedBy = decidedBy
    request.decidedAt = toIso(nowMs)
    this.persist()
    this.audit?.append('mesh.approval.denied', {
      requestId: request.requestId,
      actionKind: request.actionKind,
      actionDigest: request.actionDigest,
      decidedBy,
    }, 'host', nowMs)
    return cloneRequest(request)
  }

  /**
   * Cancel a pending request before a decision.
   * @param requestId - approval request id.
   * @param cancelledBy - actor cancelling the request.
   * @returns cancelled request copy.
   */
  cancel(requestId: string, cancelledBy = 'host'): MeshApprovalRequest {
    if (cancelledBy.trim() === '') {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '取消审批必须记录 cancelledBy')
    }
    const request = this.requirePending(requestId, 'cancel')
    const nowMs = this.now()
    request.status = 'cancelled'
    request.decidedBy = cancelledBy
    request.decidedAt = toIso(nowMs)
    this.persist()
    this.audit?.append('mesh.approval.cancelled', {
      requestId: request.requestId,
      cancelledBy,
    }, 'host', nowMs)
    return cloneRequest(request)
  }

  /**
   * Consume an approved request exactly once, verifying action kind and digest match.
   * @param requestId - approval request id.
   * @param actionKind - kind of the action about to execute.
   * @param actionDigest - digest of the exact action parameters about to execute.
   * @returns consumed request copy.
   */
  consume(requestId: string, actionKind: string, actionDigest: string): MeshApprovalRequest {
    const request = this.requireRequest(requestId)
    if (this.refreshExpiry(request)) this.persist()
    if (request.status !== 'approved') {
      this.audit?.append('mesh.approval.consume_rejected', {
        requestId,
        status: request.status,
        reason: 'NOT_APPROVED',
      }, 'host', this.now())
      throw new AgentOsError(this.stateErrorCode(request.status), `审批请求当前状态不可消费：${request.status}`, {
        requestId,
        status: request.status,
        reason: 'NOT_APPROVED',
      })
    }
    if (request.actionKind !== actionKind || request.actionDigest !== actionDigest) {
      this.audit?.append('mesh.approval.consume_rejected', {
        requestId,
        reason: 'ACTION_MISMATCH',
        expectedActionKind: request.actionKind,
        actualActionKind: actionKind,
      }, 'host', this.now())
      throw new AgentOsError('AGENTOS_APPROVAL_PARAMS_MISMATCH', '审批请求绑定的动作类型或摘要不匹配，拒绝消费', {
        requestId,
        reason: 'ACTION_MISMATCH',
      })
    }
    const nowMs = this.now()
    request.status = 'consumed'
    request.consumedAt = toIso(nowMs)
    this.persist()
    this.audit?.append('mesh.approval.consumed', {
      requestId: request.requestId,
      actionKind: request.actionKind,
      actionDigest: request.actionDigest,
    }, 'host', nowMs)
    return cloneRequest(request)
  }

  /**
   * Mark all due pending requests as expired and persist if anything changed.
   * @returns number of newly expired requests.
   */
  expireStale(): number {
    let expired = 0
    for (const request of this.requests.values()) {
      if (this.refreshExpiry(request)) expired += 1
    }
    if (expired > 0) this.persist()
    return expired
  }

  private stateErrorCode(status: MeshApprovalStatus): 'AGENTOS_APPROVAL_ALREADY_USED' | 'AGENTOS_APPROVAL_EXPIRED' | 'AGENTOS_APPROVAL_INVALID' {
    if (status === 'consumed') return 'AGENTOS_APPROVAL_ALREADY_USED'
    if (status === 'expired') return 'AGENTOS_APPROVAL_EXPIRED'
    return 'AGENTOS_APPROVAL_INVALID'
  }

  private refreshExpiry(request: MutableApprovalRequest): boolean {
    if (request.status !== 'pending') return false
    const nowMs = this.now()
    if (nowMs < request.expiresAtMs) return false
    request.status = 'expired'
    request.decidedBy = null
    request.decidedAt = toIso(nowMs)
    this.audit?.append('mesh.approval.expired', {
      requestId: request.requestId,
      actionKind: request.actionKind,
    }, 'host', nowMs)
    return true
  }

  private requireRequest(requestId: string): MutableApprovalRequest {
    const request = this.requests.get(requestId)
    if (request === undefined) {
      throw new AgentOsError('AGENTOS_APPROVAL_INVALID', `审批请求不存在：${requestId}`, { requestId, reason: 'REQUEST_NOT_FOUND' })
    }
    return request
  }

  private requirePending(requestId: string, operation: string): MutableApprovalRequest {
    const request = this.requireRequest(requestId)
    if (this.refreshExpiry(request)) {
      this.persist()
    }
    if (request.status !== 'pending') {
      throw new AgentOsError(this.stateErrorCode(request.status), `审批请求状态为 ${request.status}，无法 ${operation}`, {
        requestId,
        status: request.status,
        operation,
      })
    }
    return request
  }

  private persist(): void {
    if (this.dataFilePath === undefined) return
    mkdirSync(dirname(this.dataFilePath), { recursive: true })
    const temp = `${this.dataFilePath}.${String(process.pid)}.tmp`
    const requests = [...this.requests.values()]
      .sort((left, right) => left.requestId.localeCompare(right.requestId))
      .map(cloneRequest)
    writeFileSync(temp, JSON.stringify({ requests }, null, 2), 'utf8')
    renameSync(temp, this.dataFilePath)
  }

  private load(): void {
    if (this.dataFilePath === undefined) return
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.dataFilePath, 'utf8'))
    } catch (error) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '审批队列状态文件无法解析', {}, { cause: error })
    }
    if (!isRecord(raw) || !Array.isArray(raw['requests'])) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '审批队列状态文件结构非法')
    }
    for (const item of raw['requests']) {
      if (!isRecord(item)) throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '审批条目不是对象')
      const request = parseApprovalRecord(item)
      this.requests.set(request.requestId, request)
    }
  }
}
