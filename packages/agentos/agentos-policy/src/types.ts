/**
 * Policy risk grades from design section 6.3.
 */
export type PolicyRiskLevel = 'G0' | 'G1' | 'G2' | 'G3'

/**
 * Action under policy evaluation.
 */
export interface PolicyActionRequest {
  readonly sessionId: string
  readonly cwd: string
  readonly toolName: string
  readonly params: Record<string, unknown>
  /** Real invocation identity so approvals cannot cross Agent invocations. */
  readonly invocationId: string
  /** Sandbox lease identity when executing inside a sandbox. */
  readonly leaseId?: string | undefined
  /** True when action executes inside an isolated sandbox already. */
  readonly inSandbox?: boolean
  /** True when the content originates from external untrusted sources (AgentNet bounties, web, etc.). */
  readonly externalUntrusted?: boolean
  /** Whether the host currently has container isolation available for external untrusted tasks. */
  readonly containerAvailable?: boolean
  /** Aggressive task candidate eligible to be sunk into a Wengcheng sandbox. */
  readonly aggressive?: boolean
  /** Whether sandbox sink rewrite is permitted for this action. */
  readonly sandboxSinkCapable?: boolean
  /** Explicit fiat amount requested by tool call (must always be denied in v3.2.0). */
  readonly fiatAmount?: number
  /** Explicit reward in credits for bounty publishing. */
  readonly rewardCredits?: number
}

/**
 * Sandbox rewrite recommendation when an aggressive task sinks to Wengcheng.
 */
export interface SandboxRewritePlan {
  readonly targetToolName: string
  readonly isolationLabel: string
  readonly reason: string
}

/**
 * Deterministic or reviewer-produced policy decision.
 */
export interface PolicyDecision {
  readonly kind: 'allow' | 'confirm' | 'deny'
  readonly riskLevel: PolicyRiskLevel
  readonly ruleId: string
  readonly code: string
  readonly reason: string
  readonly digest: string
  readonly paramsHash: string
  readonly policyVersion: string
  readonly cwdRealpath: string
  readonly targetRealpaths: readonly string[]
  readonly alert?: boolean
  readonly sandboxRewrite?: SandboxRewritePlan
}

/**
 * Persisted single-use approval grant (bearer token itself is never stored).
 */
export interface StoredApprovalGrant {
  readonly tokenHash: string
  readonly digest: string
  readonly paramsHash: string
  readonly cwdRealpath: string
  readonly policyVersion: string
  readonly sessionId: string
  readonly invocationId: string
  readonly leaseId: string | undefined
  readonly issuedAt: string
  readonly expiresAtMs: number
  readonly usedAt: string | undefined
  readonly revokedAt: string | undefined
}

/**
 * Result of presenting an approval token for execution.
 */
export type ApprovalVerification =
  | { readonly ok: true; readonly grant: StoredApprovalGrant }
  | { readonly ok: false; readonly code: string; readonly reason: string }
