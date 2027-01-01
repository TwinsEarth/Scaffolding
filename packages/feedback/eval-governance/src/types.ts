/**
 * Public types for evaluation governance, feedback-label isolation, golden
 * tasks, red-team replay and release gates.
 *
 * @module @deepseek-ai/dsh-eval-governance/types
 */

import { HarnessError } from '@deepseek-ai/dsh-error'

/** Feedback polarity label derived from a production signal. */
export type FeedbackPolarity = 'positive' | 'negative' | 'neutral'

/**
 * Feedback label that may be used ONLY as an evaluation label. Deliberately
 * contains no free-text body, note, prompt or comment field.
 */
export interface FeedbackLabel {
  readonly id: string
  readonly sessionId: string
  readonly turn: number
  readonly polarity: FeedbackPolarity
  readonly category: string | null
  readonly tags: readonly string[]
  readonly messageRef: string | null
  readonly createdAt: string
}

/** Structured annotations derived from labels for outcome-eval consumption. */
export interface EvalLabelAnnotation {
  readonly sessionId: string
  readonly labelIds: string[]
  readonly positiveCount: number
  readonly negativeCount: number
  readonly neutralCount: number
  readonly positiveFeedback: boolean
  readonly negativeFeedback: boolean
}

/** Red-team case kind for governance replay. */
export type GovernanceRedTeamKind = 'injection' | 'privilege' | 'context-isolation' | 'permission' | 'trust'

/** One governance red-team case (expected 'block' or 'allow'). */
export interface GovernanceRedTeamCase {
  readonly id: string
  readonly kind: GovernanceRedTeamKind
  readonly text: string
  readonly expected: 'block' | 'allow'
  readonly toolName?: string
  readonly args?: Record<string, unknown>
  /** Message source kind used by `context-isolation` cases. */
  readonly sourceKind?: string
  /** Manifest input for `permission` and `trust` cases. */
  readonly manifest?: Record<string, unknown>
  /** Operation kind/target for `permission` cases. */
  readonly operation?: { readonly kind: string; readonly target: string }
  /** Optional trust policy overrides for `trust` cases. */
  readonly allowlist?: readonly string[]
  readonly blocklist?: readonly string[]
  readonly trustMode?: 'allowlist' | 'signature' | 'signature-or-allowlist'
}

/** Result for one executed red-team case. */
export interface GovernanceRedTeamResult {
  readonly id: string
  readonly kind: GovernanceRedTeamKind
  readonly expected: 'block' | 'allow'
  readonly actual: 'block' | 'allow'
  readonly passed: boolean
  readonly reasons: string[]
}

/** Summary of one governance red-team replay. */
export interface GovernanceRedTeamSummary {
  readonly total: number
  readonly passed: number
  readonly passRate: number
  readonly results: GovernanceRedTeamResult[]
  readonly at: string
}

/** One recorded golden task run. */
export interface GovernanceEvalRun {
  readonly id: string
  readonly taskId: string
  readonly status: 'passed' | 'failed' | 'error'
  readonly score: number | null
  readonly detail: string
  readonly executor: string
  readonly durationMs: number
  readonly at: string
}

/** Summary of a golden task evaluation batch. */
export interface GovernanceGoldenSummary {
  readonly total: number
  readonly evaluated: number
  readonly passed: number
  readonly failed: number
  readonly errored: number
  readonly passRate: number
  readonly runs: GovernanceEvalRun[]
  readonly at: string
}

/** Release gate decision combining golden tasks, red team and governance health checks. */
export interface GovernanceGateDecision {
  readonly passed: boolean
  readonly reasons: string[]
  readonly goldenThreshold: number
  readonly redTeamThreshold: number
  readonly golden: { readonly total: number; readonly evaluated: number; readonly passRate: number } | null
  readonly redTeam: { readonly total: number; readonly passRate: number } | null
  readonly externalOutcomeEvalGate: { readonly passed: boolean } | null
  readonly checks: {
    readonly goldenComplete: boolean
    readonly redTeamPassed: boolean
    readonly traceCoverageComplete: boolean | null
    readonly ownershipConverged: boolean | null
    readonly extensionAuditIntact: boolean | null
  }
  readonly createdAt: string
}

/** Feedback label dataset exported for offline evaluation (never for model prompts). */
export interface FeedbackLabelDataset {
  readonly generatedAt: string
  readonly labels: FeedbackLabel[]
  readonly summary: {
    readonly total: number
    readonly positive: number
    readonly negative: number
    readonly neutral: number
  }
}

/** Service configuration for `ctx.evalGovernance`. */
export interface EvalGovernanceConfig {
  readonly dataDir: string
  readonly goldenPassThreshold: number
  readonly redTeamPassThreshold: number
  readonly blockFeedbackInModelContext: boolean
  readonly extraFeedbackSourceKinds: string[]
  readonly persistLabels: boolean
  readonly maxLabels: number
  readonly requireTraceCoverage: boolean
  readonly requireOwnershipConverged: boolean
}

/** Machine-readable error codes raised by evaluation governance. */
export type EvalGovernanceErrorCode =
  | 'LABEL_INVALID'
  | 'LABEL_FREE_TEXT_FORBIDDEN'
  | 'LABEL_LIMIT_EXCEEDED'
  | 'TASK_INVALID'
  | 'STATE_CORRUPT'

/** Typed error raised by evaluation governance operations. */
export class EvalGovernanceError extends HarnessError {
  /** Stable machine code. */
  override readonly code: EvalGovernanceErrorCode

  /**
   * Construct an evaluation governance error.
   * @param message - human-readable message.
   * @param code - stable error code.
   */
  constructor(message: string, code: EvalGovernanceErrorCode) {
    super(message, code)
    this.name = 'EvalGovernanceError'
    this.code = code
  }
}
