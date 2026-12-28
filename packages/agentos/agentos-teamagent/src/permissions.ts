/**
 * TeamAgent permission guard: three permission modes, deterministic risk
 * classification, independent zero-tool reviewer hook and fail-closed approval routing.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/permissions
 */

import { randomUUID } from 'node:crypto'
import type { AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import { failTeam, requireText } from './errors.ts'

/** Three permission modes for shared team conversations. */
export type TeamPermissionMode = 'confirm' | 'auto-review' | 'full-auto'

/** Operation risk levels. */
export type TeamRiskLevel = 'low' | 'medium' | 'high'

/** Permission decision. */
export type TeamPermissionDecision = 'allow' | 'require-human' | 'deny'

/** One permission evaluation request. */
export interface TeamPermissionRequest {
  /** Project identifier. */
  readonly projectId: string
  /** Shared conversation identifier (audit scope only). */
  readonly conversationId: string
  /** Member who issued the operation. */
  readonly actorId: string
  /** Optional role of the issuing member. */
  readonly actorRole?: string
  /** Operation text or normalized tool call. */
  readonly operation: string
  /** Permission mode selected for the conversation. */
  readonly mode: TeamPermissionMode
  /** Whether the issuer is authorized for this operation in the project. */
  readonly authorized: boolean
  /** Optional flag supplied by callers for known destructive operations. */
  readonly destructive?: boolean
}

/** Sanitized input handed to the independent reviewer (no tools, no credentials, no group chatter). */
export interface TeamIndependentReviewInput {
  /** Operation being reviewed. */
  readonly operation: string
  /** Issuing member. */
  readonly actorId: string
  /** Optional issuer role. */
  readonly actorRole?: string
  /** Project scope. */
  readonly projectId: string
  /** Conversation scope (audit only, never chat transcript). */
  readonly conversationId: string
  /** Whether the issuer is authorized. */
  readonly authorized: boolean
}

/** Result returned by an independent reviewer. */
export interface TeamIndependentReviewResult {
  /** Assessed risk. */
  readonly risk: TeamRiskLevel
  /** Whether the reviewer approves automatic execution. */
  readonly approved: boolean
  /** Rationale for the audit trail. */
  readonly rationale: string
}

/** Independent tool-less, credential-less reviewer port. */
export interface TeamIndependentReviewer {
  /** Review one sanitized operation request. */
  review(input: TeamIndependentReviewInput): Promise<TeamIndependentReviewResult>
}

/** Permission evaluation outcome. */
export interface TeamPermissionAssessment {
  /** Stable assessment id. */
  readonly id: string
  /** Final decision. */
  readonly decision: TeamPermissionDecision
  /** Classified risk. */
  readonly risk: TeamRiskLevel
  /** Who performed the assessment. */
  readonly reviewer: 'deterministic' | 'independent-model' | 'human'
  /** Whether the operation is read-only. */
  readonly readOnly: boolean
  /** Human-readable reasons. */
  readonly reasons: readonly string[]
  /** Short summary for UI and audit. */
  readonly summary: string
  /** Evaluation timestamp. */
  readonly evaluatedAt: string
}

const READ_ONLY_PATTERN = new RegExp(
  '^(?:read|list|search|query|status|show|get|inspect|explain|plan|review|analy[sz]e)\\b'
  + '|^git\\s+(?:status|diff|log|show)\\b',
  'iu',
)
const HIGH_RISK_PATTERNS: readonly RegExp[] = [
  /\brm\s+-rf\b/iu,
  /\bgit\s+push\b[^\n]*--force/iu,
  /\bgit\s+push\b[^\n]*\s-f\b/iu,
  /\bgit\s+reset\s+--hard\b/iu,
  /\bgit\s+clean\s+-[a-z]*f/iu,
  /\bdrop\s+(?:table|database)\b/iu,
  /\btruncate\s+table\b/iu,
  /\bsudo\b/iu,
  /\bchmod\s+777\b/iu,
  /\bcurl\b[^\n|]*\|\s*(?:sh|bash)\b/iu,
  /\bmerge\b/iu,
  /\bclose\s+(?:issue|pr|mr)\b/iu,
  /\bdelete\s+(?:branch|repo|repository|file)\b/iu,
]
const MEDIUM_RISK_PATTERNS: readonly RegExp[] = [
  /\bgit\s+push\b/iu,
  /\bgit\s+commit\b/iu,
  /\b(?:write|edit|create|modify|apply|patch)\b/iu,
  /\b(?:pnpm|npm|yarn)\s+(?:install|add|remove)\b/iu,
  /\b(?:mv|rename)\b/iu,
]

function classifyRisk(operation: string, destructive: boolean | undefined): { risk: TeamRiskLevel; readOnly: boolean; reasons: string[] } {
  const text = operation.trim()
  const readOnly = READ_ONLY_PATTERN.test(text)
  if (readOnly) return { risk: 'low', readOnly: true, reasons: ['read_only_operation'] }
  if (destructive === true) return { risk: 'high', readOnly: false, reasons: ['caller_marked_destructive'] }
  const high = HIGH_RISK_PATTERNS.filter(pattern => pattern.test(text))
  if (high.length > 0) return { risk: 'high', readOnly: false, reasons: ['high_risk_pattern'] }
  const medium = MEDIUM_RISK_PATTERNS.filter(pattern => pattern.test(text))
  if (medium.length > 0) return { risk: 'medium', readOnly: false, reasons: ['mutation_operation'] }
  return { risk: 'low', readOnly: false, reasons: ['unclassified_operation'] }
}

function isValidMode(mode: unknown): mode is TeamPermissionMode {
  return mode === 'confirm' || mode === 'auto-review' || mode === 'full-auto'
}

/**
 * Evaluates team operations against the selected permission mode and produces
 * auditable allow / require-human / deny decisions.
 */
export class TeamPermissionGuard {
  private readonly reviewer: TeamIndependentReviewer | undefined
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number

  /**
   * Create a permission guard.
   * @param options - optional independent reviewer, audit ledger and clock.
   */
  constructor(options: { readonly reviewer?: TeamIndependentReviewer; readonly audit?: AuditLedger; readonly now?: () => number } = {}) {
    this.reviewer = options.reviewer
    this.audit = options.audit
    this.now = options.now ?? Date.now
  }

  /**
   * Evaluate one operation request.
   * @param request - operation, actor, mode and authorization scope.
   * @returns permission assessment.
   */
  async evaluate(request: TeamPermissionRequest): Promise<TeamPermissionAssessment> {
    requireText(request.projectId, 'permission.projectId')
    requireText(request.conversationId, 'permission.conversationId')
    requireText(request.actorId, 'permission.actorId')
    const operation = requireText(request.operation, 'permission.operation')
    if (!isValidMode(request.mode)) {
      failTeam('AGENTOS_TEAMAGENT_PERMISSION_DENIED', `不支持的权限模式：${String(request.mode)}`)
    }
    const { risk, readOnly, reasons } = classifyRisk(operation, request.destructive)
    const id = `perm_${randomUUID()}`
    const evaluatedAt = new Date(this.now()).toISOString()
    let decision: TeamPermissionDecision
    let reviewer: TeamPermissionAssessment['reviewer'] = 'deterministic'
    const effectiveReasons = [...reasons]
    if (readOnly) {
      decision = 'allow'
      effectiveReasons.push('read_only_allowed')
    } else if (!request.authorized) {
      decision = 'deny'
      effectiveReasons.push('issuer_not_authorized')
    } else if (request.mode === 'confirm') {
      decision = 'require-human'
      effectiveReasons.push('confirm_mode')
      reviewer = 'human'
    } else if (request.mode === 'full-auto') {
      if (request.destructive === true || risk === 'high') {
        decision = 'require-human'
        effectiveReasons.push('destructive_confirmation_required')
        reviewer = 'human'
      } else {
        decision = 'allow'
        effectiveReasons.push('full_auto_authorized')
      }
    } else if (this.reviewer !== undefined) {
      const reviewed = await this.reviewer.review({
        operation,
        actorId: request.actorId,
        ...(request.actorRole !== undefined ? { actorRole: request.actorRole } : {}),
        projectId: request.projectId,
        conversationId: request.conversationId,
        authorized: request.authorized,
      })
      reviewer = 'independent-model'
      effectiveReasons.push(`independent_review:${reviewed.rationale}`)
      if (!reviewed.approved || reviewed.risk === 'high') {
        decision = 'require-human'
        effectiveReasons.push('independent_reviewer_escalated')
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- external reviewer may return unknown risk; fail closed
      } else if (reviewed.risk === 'low' || reviewed.risk === 'medium') {
        decision = 'allow'
        effectiveReasons.push('independent_reviewer_approved')
      } else {
        decision = 'require-human'
        effectiveReasons.push('unknown_reviewer_risk')
      }
    } else {
      decision = 'require-human'
      effectiveReasons.push('independent_reviewer_unavailable')
      reviewer = 'human'
    }
    const summary = `${request.mode} ${id}: ${decision} (${risk})`
    const assessment: TeamPermissionAssessment = {
      id,
      decision,
      risk,
      reviewer,
      readOnly,
      reasons: effectiveReasons,
      summary,
      evaluatedAt,
    }
    this.audit?.append('teamagent.permission.evaluate', {
      assessmentId: id,
      projectId: request.projectId,
      conversationId: request.conversationId,
      actorId: request.actorId,
      operation,
      mode: request.mode,
      decision,
      risk,
      reviewer,
    }, request.actorId)
    return assessment
  }
}
