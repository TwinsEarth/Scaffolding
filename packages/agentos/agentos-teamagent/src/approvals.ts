/**
 * TeamAgent human approval gates and unified needs-review inbox.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/approvals
 */

import { randomUUID } from 'node:crypto'
import type { AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import { failTeam, requireText, uniqueTextList } from './errors.ts'
import type { TeamDirectory } from './directory.ts'
import { TeamStateFile } from './io.ts'

/** Approval kinds routed through the unified inbox. */
export type TeamApprovalKind = 'human_gate' | 'permission' | 'rollback' | 'merge'

/** Approval lifecycle status. */
export type TeamApprovalStatus = 'pending' | 'approved' | 'rejected' | 'changes_requested' | 'cancelled' | 'expired'

/** Decision actions accepted from approvers. */
export type TeamApprovalAction = 'approve' | 'reject' | 'request_changes'

/** Recorded decision metadata. */
export interface TeamApprovalDecision {
  /** Decision action. */
  readonly action: TeamApprovalAction
  /** Approver identifier. */
  readonly actorId: string
  /** Required for reject/request_changes, optional for approve. */
  readonly comment: string
  /** Optional supplemental context forwarded to downstream SOP nodes. */
  readonly context?: string
  /** Decision time. */
  readonly at: string
}

/** Durable approval record. */
export interface TeamApproval {
  /** Approval identifier. */
  readonly id: string
  /** Project identifier. */
  readonly projectId: string
  /** Approval category. */
  readonly kind: TeamApprovalKind
  /** Title shown in the inbox. */
  readonly title: string
  /** Reviewer instructions. */
  readonly instructions: string
  /** Allowed approver identifiers; empty allows any project member. */
  readonly approvers: readonly string[]
  /** Originating run identifier when applicable. */
  readonly runId?: string
  /** Originating SOP node identifier when applicable. */
  readonly nodeId?: string
  /** Originating conversation identifier when applicable. */
  readonly conversationId?: string
  /** Requesting actor. */
  readonly requestedBy: string
  /** Optional opaque subject reference (run, operation, merge request). */
  readonly subject?: Readonly<Record<string, unknown>>
  /** Current status. */
  readonly status: TeamApprovalStatus
  /** Recorded decision. */
  readonly decision?: TeamApprovalDecision
  /** Optional deadline ISO time. */
  readonly deadlineAt?: string
  /** List of appendable comments added by members (context supplementation). */
  readonly comments: readonly { readonly actorId: string; readonly text: string; readonly at: string }[]
  /** Creation time. */
  readonly createdAt: string
  /** Last update time. */
  readonly updatedAt: string
  /** Resolution time. */
  readonly resolvedAt?: string
}

/** Input to create an approval request. */
export interface TeamApprovalCreateInput {
  /** Project identifier. */
  readonly projectId: string
  /** Approval category. */
  readonly kind: TeamApprovalKind
  /** Title. */
  readonly title: string
  /** Instructions. */
  readonly instructions: string
  /** Allowed approvers. */
  readonly approvers?: readonly string[]
  /** Originating run identifier. */
  readonly runId?: string
  /** Originating node identifier. */
  readonly nodeId?: string
  /** Originating conversation identifier. */
  readonly conversationId?: string
  /** Requesting actor. */
  readonly requestedBy: string
  /** Opaque subject metadata. */
  readonly subject?: Readonly<Record<string, unknown>>
  /** Optional deadline ISO time. */
  readonly deadlineAt?: string
}

/** Input used by approvers to resolve a request. */
export interface TeamApprovalDecisionInput {
  /** Decision action. */
  readonly action: TeamApprovalAction
  /** Approver identifier. */
  readonly actorId: string
  /** Review comment. */
  readonly comment?: string
  /** Supplemental context passed downstream. */
  readonly context?: string
}

/** Pending inbox filter. */
export interface TeamApprovalListFilter {
  /** Optional project filter. */
  readonly projectId?: string
  /** Optional status filter; defaults to all statuses. */
  readonly status?: TeamApprovalStatus
  /** Optional kind filter. */
  readonly kind?: TeamApprovalKind
  /** Optional run filter. */
  readonly runId?: string
  /** Optional approver filter (matches empty approver list too). */
  readonly approver?: string
}

const APPROVAL_KINDS: readonly TeamApprovalKind[] = ['human_gate', 'permission', 'rollback', 'merge']
const APPROVAL_STATUSES: readonly TeamApprovalStatus[] = ['pending', 'approved', 'rejected', 'changes_requested', 'cancelled', 'expired']
const ACTIONS: readonly TeamApprovalAction[] = ['approve', 'reject', 'request_changes']

/**
 * Durable approval store backing human gates and the unified needs-review inbox.
 */
export class TeamApprovalStore {
  private readonly state: TeamStateFile<{ items: TeamApproval[] }>
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number
  private readonly directory: TeamDirectory | undefined
  private items: TeamApproval[]

  /**
   * Open the approval store.
   * @param filePath - JSON state file path.
   * @param audit - optional shared host audit ledger.
   * @param now - injectable clock returning epoch milliseconds.
   * @param directory - optional team directory used to recheck membership and approve capability.
   */
  constructor(filePath: string, audit?: AuditLedger, now: () => number = Date.now, directory?: TeamDirectory) {
    this.state = new TeamStateFile(filePath, 'teamagent.approvals', () => ({ items: [] }))
    this.audit = audit
    this.now = now
    this.directory = directory
    const loaded = this.state.load()
    this.items = Array.isArray(loaded.items) ? loaded.items : []
  }

  /**
   * Create a pending approval request.
   * @param input - approval details.
   * @returns pending approval record.
   */
  request(input: TeamApprovalCreateInput): TeamApproval {
    const projectId = requireText(input.projectId, 'approval.projectId')
    this.directory?.getProject(projectId)
    if (!APPROVAL_KINDS.includes(input.kind)) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', `不支持的审批类型：${input.kind}`, { projectId })
    }
    const stamp = new Date(this.now()).toISOString()
    const approval: TeamApproval = {
      id: `apr_${randomUUID()}`,
      projectId,
      kind: input.kind,
      title: requireText(input.title, 'approval.title'),
      instructions: requireText(input.instructions, 'approval.instructions'),
      approvers: uniqueTextList(input.approvers ?? [], 'approval.approvers'),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
      ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
      requestedBy: requireText(input.requestedBy, 'approval.requestedBy'),
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      status: 'pending',
      ...(input.deadlineAt !== undefined ? { deadlineAt: input.deadlineAt } : {}),
      comments: [],
      createdAt: stamp,
      updatedAt: stamp,
    }
    this.items.push(approval)
    this.persist()
    this.audit?.append('teamagent.approval.request', {
      approvalId: approval.id,
      projectId,
      kind: approval.kind,
      runId: approval.runId,
      nodeId: approval.nodeId,
    }, approval.requestedBy)
    return approval
  }

  /**
   * Get an approval by identifier.
   * @param approvalId - approval identifier.
   * @returns approval record.
   */
  get(approvalId: string): TeamApproval {
    const found = this.items.find(item => item.id === approvalId)
    if (found === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `审批不存在：${approvalId}`, { approvalId })
    return found
  }

  /**
   * List approvals matching a filter, newest first.
   * @param filter - optional filters.
   * @returns matching approval records.
   */
  list(filter: TeamApprovalListFilter = {}): readonly TeamApproval[] {
    return this.items
      .filter((item) => {
        if (filter.projectId !== undefined && item.projectId !== filter.projectId) return false
        if (filter.status !== undefined && item.status !== filter.status) return false
        if (filter.kind !== undefined && item.kind !== filter.kind) return false
        if (filter.runId !== undefined && item.runId !== filter.runId) return false
        if (filter.approver !== undefined) {
          if (item.approvers.length > 0 && !item.approvers.includes(filter.approver)) return false
        }
        return true
      })
      .slice()
      .reverse()
  }

  /**
   * List pending approvals for the unified needs-review inbox.
   * @param projectId - optional project scope.
   * @param approver - optional approver filter.
   * @returns pending approvals.
   */
  pending(projectId?: string, approver?: string): readonly TeamApproval[] {
    return this.list({
      ...(projectId !== undefined ? { projectId } : {}),
      ...(approver !== undefined ? { approver } : {}),
      status: 'pending',
    })
  }

  /**
   * Append context or a comment to a pending approval without resolving it.
   * @param approvalId - approval identifier.
   * @param actorId - member adding context.
   * @param text - comment text.
   * @returns updated approval.
   */
  addComment(approvalId: string, actorId: string, text: string): TeamApproval {
    const approval = this.get(approvalId)
    if (approval.status !== 'pending') {
      failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', `审批已结束，不能追加评论：${approvalId}`, { approvalId })
    }
    const comment = { actorId: requireText(actorId, 'approval.comment.actorId'), text: requireText(text, 'approval.comment.text'), at: new Date(this.now()).toISOString() }
    const next: TeamApproval = {
      ...approval,
      comments: [...approval.comments, comment],
      updatedAt: comment.at,
    }
    this.replace(next)
    this.persist()
    this.audit?.append('teamagent.approval.comment', { approvalId, actorId: comment.actorId }, comment.actorId)
    return next
  }

  /**
   * Resolve a pending approval as its current authorized approver.
   * @param approvalId - approval identifier.
   * @param input - decision action, actor, comment and optional context.
   * @returns resolved approval.
   */
  decide(approvalId: string, input: TeamApprovalDecisionInput): TeamApproval {
    const approval = this.get(approvalId)
    if (!ACTIONS.includes(input.action)) {
      failTeam('AGENTOS_TEAMAGENT_APPROVAL_DENIED', `不支持的审批动作：${input.action}`, { approvalId })
    }
    if (approval.status !== 'pending') {
      failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', `审批已结束：${approvalId}`, { approvalId, status: approval.status })
    }
    const actorId = requireText(input.actorId, 'approval.decision.actorId')
    const stampIso = new Date(this.now()).toISOString()
    if (approval.deadlineAt !== undefined && this.now() > Date.parse(approval.deadlineAt)) {
      const expired: TeamApproval = { ...approval, status: 'expired', updatedAt: stampIso, resolvedAt: stampIso }
      this.replace(expired)
      this.persist()
      this.audit?.append('teamagent.approval.expire', { approvalId }, actorId)
      failTeam('AGENTOS_TEAMAGENT_APPROVAL_DENIED', `审批已过期：${approvalId}`, { approvalId })
    }
    const allowed = this.directory !== undefined
      ? this.directory.canApprove(approval.projectId, actorId, approval.approvers)
      : approval.approvers.length > 0 && approval.approvers.includes(actorId)
    if (!allowed) {
      this.audit?.append('teamagent.approval.denied', { approvalId, actorId, reason: 'not_authorized_approver' }, actorId)
      failTeam('AGENTOS_TEAMAGENT_APPROVAL_DENIED', `当前用户无权审批：${actorId}`, { approvalId })
    }
    const comment = input.comment?.trim() ?? ''
    if (input.action !== 'approve' && comment.length === 0) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', '打回或拒绝审批时必须填写原因', { approvalId })
    }
    let status: TeamApprovalStatus
    if (input.action === 'approve') status = 'approved'
    else if (input.action === 'reject') status = 'rejected'
    else status = 'changes_requested'
    const decision: TeamApprovalDecision = {
      action: input.action,
      actorId,
      comment,
      ...(input.context !== undefined ? { context: input.context } : {}),
      at: stampIso,
    }
    const next: TeamApproval = {
      ...approval,
      status,
      decision,
      updatedAt: stampIso,
      resolvedAt: stampIso,
    }
    this.replace(next)
    this.persist()
    this.audit?.append('teamagent.approval.decide', { approvalId, action: input.action, actorId, status, runId: approval.runId, nodeId: approval.nodeId }, actorId)
    return next
  }

  /**
   * Cancel a pending approval (for example when a run is cancelled).
   * @param approvalId - approval identifier.
   * @param actorId - actor cancelling the request.
   * @returns cancelled approval.
   */
  cancel(approvalId: string, actorId: string): TeamApproval {
    const approval = this.get(approvalId)
    if (approval.status !== 'pending') {
      failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', `审批已结束，不能取消：${approvalId}`, { approvalId })
    }
    const stamp = new Date(this.now()).toISOString()
    const next: TeamApproval = { ...approval, status: 'cancelled', updatedAt: stamp, resolvedAt: stamp }
    this.replace(next)
    this.persist()
    this.audit?.append('teamagent.approval.cancel', { approvalId, actorId }, actorId)
    return next
  }

  /**
   * Verify that a status value is a known approval status.
   * @param status - candidate status.
   * @returns true when the status is known.
   */
  static isStatus(status: unknown): status is TeamApprovalStatus {
    return typeof status === 'string' && APPROVAL_STATUSES.includes(status as TeamApprovalStatus)
  }

  private replace(next: TeamApproval): void {
    this.items = this.items.map(item => (item.id === next.id ? next : item))
  }

  private persist(): void {
    this.state.save({ items: this.items })
  }
}
