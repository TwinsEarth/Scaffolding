import type { AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import { classifyDeterministic } from './classifier.ts'
import { ApprovalStore } from './approval.ts'
import { normalizeAction } from './normalize.ts'
import type { CapabilityCatalog } from './capability.ts'
import type { PolicyActionRequest, PolicyDecision, PolicyRiskLevel } from './types.ts'

/**
 * External LLM or rule reviewer output (never trusted to lower deterministic risk).
 */
export interface ReviewerOutput {
  readonly riskLevel: PolicyRiskLevel
  readonly reason?: string
}

/**
 * Result of an execution authorization check.
 */
export type ExecutionAuthorization =
  | {
    readonly allowed: true
    readonly decision: PolicyDecision
    readonly executionRequest: PolicyActionRequest
    readonly viaApproval: boolean
  }
  | {
    readonly allowed: false
    readonly needsConfirmation?: true
    readonly code: string
    readonly reason: string
    readonly decision: PolicyDecision
    readonly approvalToken?: string
    readonly expiresAt?: string
  }

const RISK_ORDER: Record<PolicyRiskLevel, number> = { G0: 0, G1: 1, G2: 2, G3: 3 }

function isRiskLevel(value: unknown): value is PolicyRiskLevel {
  return value === 'G0' || value === 'G1' || value === 'G2' || value === 'G3'
}

/**
 * UniversePolicyGateOptions type contract.
 */
export interface UniversePolicyGateOptions {
  readonly audit: AuditLedger
  readonly approvals?: ApprovalStore
  readonly capabilities?: CapabilityCatalog
  readonly policyVersion?: string
  readonly reviewer?: (
    input: { toolName: string; summary: string; deterministicRisk: PolicyRiskLevel },
  ) => Promise<ReviewerOutput> | ReviewerOutput
  readonly reviewerTimeoutMs?: number
  readonly approvalTtlMs?: number
  readonly now?: () => number
}

/**
 * Host authority gate G0-G3 (design section 6.3, Decision 2/3/5/7).
 *
 * - G0/G1 auto-allowed (G2/G3 never downgraded by reviewers);
 * - aggressive tasks sink to Wengcheng sandbox;
 * - G2 requires single-use token bound to canonical action digest; approval invalidation (params/cwd/expiry/replay) never executes;
 * - G3 red lines hard-denied with audit alerts; reviewer timeout/exception/ malformed output fails closed to G2 confirmation.
 */
export class UniversePolicyGate {
  /**
   * UniversePolicyGate.approvals contract.
   */
  readonly approvals: ApprovalStore
  /**
   * UniversePolicyGate.policyVersion contract.
   */
  readonly policyVersion: string
  private readonly audit: AuditLedger
  private readonly capabilities: CapabilityCatalog | undefined
  private readonly reviewer: UniversePolicyGateOptions['reviewer']
  private readonly reviewerTimeoutMs: number
  private readonly approvalTtlMs: number
  private readonly now: () => number

  /**
   * Pre-approved plugin names (Decision 7 + pinned bundle plugins).
   */
  readonly preApprovedPlugins = new Set<string>([
    '@twinsearth/fang-dsh-plugin',
    '@twinsearth/w2m-dsh-plugin',
    '@deepseek-ai/dsh-agentos-bundle',
  ])

  /**
   * Construct a UniversePolicyGate.
   * @param options - audit ledger and policy collaborators.
   */
  constructor(options: UniversePolicyGateOptions) {
    this.audit = options.audit
    this.approvals = options.approvals ?? new ApprovalStore(options.now !== undefined ? { now: options.now } : {})
    this.capabilities = options.capabilities
    this.policyVersion = options.policyVersion ?? 'agentos-policy-3.2.0-v1'
    this.reviewer = options.reviewer
    this.reviewerTimeoutMs = options.reviewerTimeoutMs ?? 5_000
    this.approvalTtlMs = options.approvalTtlMs ?? 120_000
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * Synchronous deterministic evaluation (fast path used for every tool call).
   * @param request - action request to classify.
   * @returns policy decision (allow / confirm / deny).
   */
  evaluate(request: PolicyActionRequest): PolicyDecision {
    const normalized = normalizeAction(request, this.policyVersion)
    return classifyDeterministic(normalized, {
      policyVersion: this.policyVersion,
      isPluginAllowed: pkg => this.isPluginAllowed(pkg),
    })
  }

  /**
    * Evaluate with an optional external reviewer wrapped in timeout, exception handling, and output schema validation. Reviewer can
    * only escalate risk (e.g. G1 -> G2); any timeout, throw, or invalid shape fails closed to G2 confirm.
   * @param request - action request to classify.
   * @returns policy decision after reviewer checks.
   */
  async evaluateWithReviewer(request: PolicyActionRequest): Promise<PolicyDecision> {
    const deterministic = this.evaluate(request)
    if (this.reviewer === undefined || deterministic.kind === 'deny') {
      return deterministic
    }
    const summary = `${request.toolName} in cwd=${request.cwd} (targets=${deterministic.targetRealpaths.join(',')})`
    let output: ReviewerOutput | undefined
    try {
      const call = Promise.resolve(this.reviewer({
        toolName: request.toolName,
        summary,
        deterministicRisk: deterministic.riskLevel,
      }))
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeoutPromise = new Promise<'__timeout__'>((resolvePromise) => {
        timer = setTimeout(() => { resolvePromise('__timeout__') }, this.reviewerTimeoutMs)
      })
      try {
        const result = await Promise.race([call, timeoutPromise])
        if (result !== '__timeout__') {
          output = result
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    } catch (_reviewerError) {
      output = undefined
    }

    if (output === undefined || !isRiskLevel(output.riskLevel)) {
      this.audit.append('policy.reviewer-fail-closed', {
        toolName: request.toolName,
        reason: output === undefined ? 'timeout-or-exception' : 'invalid-output',
      }, 'policy', this.now())
      return {
        ...deterministic,
        kind: 'confirm',
        riskLevel: 'G2',
        ruleId: 'reviewer.fail-closed-g2',
        code: 'AGENTOS_POLICY_CONFIRMATION_REQUIRED',
        reason: '策略审查器超时/异常/输出非法，按 fail-closed 升级为 G2 用户确认（绝不默认放行）',
      }
    }
    if (RISK_ORDER[output.riskLevel] <= RISK_ORDER[deterministic.riskLevel]) {
      return deterministic
    }
    // Escalation requested by reviewer (never lowers deterministic risk).
    if (output.riskLevel === 'G3') {
      return {
        ...deterministic,
        kind: 'deny',
        riskLevel: 'G3',
        ruleId: 'reviewer.escalate-g3',
        code: 'AGENTOS_POLICY_DENIED',
        reason: output.reason ?? '审查器判定 G3 红线风险',
        alert: true,
      }
    }
    return {
      ...deterministic,
      kind: 'confirm',
      riskLevel: 'G2',
      ruleId: 'reviewer.escalate-g2',
      code: 'AGENTOS_POLICY_CONFIRMATION_REQUIRED',
      reason: output.reason ?? '审查器升级风险等级至 G2，需用户确认',
    }
  }

  /**
    * Authorize (and on valid approval, consume token for) an actual tool execution. Pure authorization decision: this method never
    * runs the tool itself, so an `allowed: false` result guarantees zero unconfirmed execution by callers.
   * @param request - action about to execute.
   * @param approvalToken - single-use token approved by the human user, if any.
   * @returns execution authorization outcome.
   */
  authorizeExecution(request: PolicyActionRequest, approvalToken?: string): ExecutionAuthorization {
    const decision = this.evaluate(request)
    return this.finalizeAuthorization(request, decision, approvalToken)
  }

  /**
   * Authorize execution with the optional external reviewer included.
   * @param request - action about to execute.
   * @param approvalToken - single-use token approved by the human user, if any.
   * @returns execution authorization outcome.
   */
  async authorizeExecutionWithReviewer(request: PolicyActionRequest, approvalToken?: string): Promise<ExecutionAuthorization> {
    const decision = await this.evaluateWithReviewer(request)
    return this.finalizeAuthorization(request, decision, approvalToken)
  }

  private finalizeAuthorization(
    request: PolicyActionRequest,
    decision: PolicyDecision,
    approvalToken: string | undefined,
  ): ExecutionAuthorization {
    if (decision.kind === 'deny') {
      this.audit.append('policy.deny', {
        ruleId: decision.ruleId,
        code: decision.code,
        riskLevel: decision.riskLevel,
        toolName: request.toolName,
        digest: decision.digest,
      }, 'policy', this.now())
      return { allowed: false, code: decision.code, reason: decision.reason, decision }
    }

    if (decision.kind === 'allow') {
      this.audit.append('policy.allow', {
        ruleId: decision.ruleId,
        riskLevel: decision.riskLevel,
        toolName: request.toolName,
        digest: decision.digest,
        sandboxSink: decision.sandboxRewrite !== undefined,
      }, 'policy', this.now())
      const executionRequest = decision.sandboxRewrite !== undefined
        ? {
          ...request,
          toolName: decision.sandboxRewrite.targetToolName,
          inSandbox: true,
          params: {
            command: request.params['command'] ?? request.params['cmd'] ?? '',
            isolationLabel: decision.sandboxRewrite.isolationLabel,
            originalToolName: request.toolName,
          },
        }
        : request
      return { allowed: true, decision, executionRequest, viaApproval: false }
    }

    // G2 confirm path.
    const normalized = normalizeAction(request, this.policyVersion)
    if (approvalToken === undefined || approvalToken.trim().length === 0) {
      const issued = this.approvals.issue(normalized, decision, this.approvalTtlMs)
      this.audit.append('policy.confirm-required', {
        ruleId: decision.ruleId,
        riskLevel: decision.riskLevel,
        toolName: request.toolName,
        digest: decision.digest,
        expiresAt: issued.expiresAt,
      }, 'policy', this.now())
      return {
        allowed: false,
        needsConfirmation: true,
        code: 'AGENTOS_POLICY_CONFIRMATION_REQUIRED',
        reason: decision.reason,
        decision,
        approvalToken: issued.token,
        expiresAt: issued.expiresAt,
      }
    }

    const verified = this.approvals.verifyAndConsume(approvalToken, normalized, this.policyVersion)
    if (!verified.ok) {
      this.audit.append('policy.approval-rejected', {
        code: verified.code,
        toolName: request.toolName,
        digest: decision.digest,
      }, 'policy', this.now())
      return { allowed: false, code: verified.code, reason: verified.reason, decision }
    }

    this.audit.append('policy.approval-consumed', {
      ruleId: decision.ruleId,
      toolName: request.toolName,
      digest: decision.digest,
    }, 'policy', this.now())
    return { allowed: true, decision, executionRequest: request, viaApproval: true }
  }

  private isPluginAllowed(packageName: string): boolean {
    if (this.preApprovedPlugins.has(packageName)) return true
    if (this.capabilities === undefined) return false
    const match = this.capabilities.list().find(entry => entry.kind === 'plugin' && entry.id === packageName)
    if (match === undefined || !match.enabled) return false
    return match.origin === 'installed' || match.origin === 'preapproved'
  }
}
