/**
 * Mesh promotion proof gate wrapper.
 *
 * Reuses the existing `@deepseek-ai/dsh-comm` Rattle/AnTT/x86-model proof
 * gate without redefining proof rules. It adds candidate binding checks
 * (`contractId` and `sourceHash`) and a fail-closed requirement switch so
 * cross-device promotions cannot bypass proof verification.
 *
 * @module @deepseek-ai/dsh-agentos/mesh-promotion-gate
 */

import {
  createProofRef,
  evaluateProofGate,
  type CommProofRef,
  type ProofGatePolicy,
  type ProofViolationCode,
  type RattleProofBundle,
} from '@deepseek-ai/dsh-comm/library'
import { isRecord } from '@deepseek-ai/dsh-agentos-core'

/** Wrapper-owned violation codes in addition to comm proof gate violations. */
export const MESH_PROMOTION_VIOLATIONS = {
  PROOF_MISSING: 'MESH_PROMOTION_PROOF_MISSING',
  CONTRACT_MISMATCH: 'MESH_PROMOTION_CONTRACT_MISMATCH',
  SOURCE_MISMATCH: 'MESH_PROMOTION_SOURCE_MISMATCH',
} as const

/** Union of comm proof violation codes and mesh promotion wrapper codes. */
export type MeshPromotionViolationCode =
  | ProofViolationCode
  | typeof MESH_PROMOTION_VIOLATIONS[keyof typeof MESH_PROMOTION_VIOLATIONS]

/** One reason a promotion candidate was rejected. */
export interface MeshPromotionViolation {
  code: MeshPromotionViolationCode
  message: string
}

/** Candidate being promoted across the mesh. */
export interface MeshPromotionCandidate {
  contractId: string
  sourceHash: string
}

/** Mesh promotion gate policy; wraps comm proof gate policy. */
export interface MeshPromotionPolicy {
  proofRequired: boolean
  proofPolicy?: ProofGatePolicy
}

/** Outcome of a mesh promotion evaluation. */
export interface MeshPromotionResult {
  allowed: boolean
  violations: readonly MeshPromotionViolation[]
  proofRef?: CommProofRef
  reason?: string
}

function missingProofResult(): MeshPromotionResult {
  const message = 'proof bundle is required for promotion'
  return {
    allowed: false,
    violations: [{ code: MESH_PROMOTION_VIOLATIONS.PROOF_MISSING, message }],
    reason: MESH_PROMOTION_VIOLATIONS.PROOF_MISSING,
  }
}

/**
 * Evaluate a promotion candidate against an optional proof bundle.
 *
 * When `proofRequired` is false and no bundle is supplied the promotion is
 * allowed without a proof reference. A supplied bundle is always validated;
 * an invalid or mismatched bundle is denied even when proof is optional.
 *
 * @param candidate - promotion target identity (`contractId`, `sourceHash`).
 * @param bundle - untrusted proof bundle, or `undefined` when absent.
 * @param policy - whether proof is required and the underlying comm gate policy.
 * @returns decision with merged violations and a proof reference when allowed.
 */
export function evaluateMeshPromotion(
  candidate: MeshPromotionCandidate,
  bundle: unknown,
  policy: MeshPromotionPolicy,
): MeshPromotionResult {
  if (bundle === undefined) {
    if (!policy.proofRequired) {
      return { allowed: true, violations: [] }
    }
    return missingProofResult()
  }
  if (!isRecord(bundle) && policy.proofRequired) {
    return missingProofResult()
  }

  const violations: MeshPromotionViolation[] = []
  if (isRecord(bundle)) {
    if (bundle.contractId !== candidate.contractId) {
      violations.push({
        code: MESH_PROMOTION_VIOLATIONS.CONTRACT_MISMATCH,
        message: 'proof contractId does not match the promotion candidate',
      })
    }
    if (bundle.sourceHash !== candidate.sourceHash) {
      violations.push({
        code: MESH_PROMOTION_VIOLATIONS.SOURCE_MISMATCH,
        message: 'proof sourceHash does not match the promotion candidate',
      })
    }
  }

  const gateResult = evaluateProofGate(bundle, policy.proofPolicy ?? {})
  violations.push(...gateResult.violations)

  if (violations.length > 0 || !gateResult.allowed) {
    return {
      allowed: false,
      violations,
      reason: violations.map(violation => violation.code).join(', '),
    }
  }

  return {
    allowed: true,
    violations: [],
    proofRef: createProofRef(bundle as RattleProofBundle, policy.proofRequired ? 'passed' : 'not-required'),
  }
}

/** Options for {@link MeshPromotionGate}. */
export interface MeshPromotionGateOptions {
  policy?: MeshPromotionPolicy
}

/** Reusable promotion gate bound to one policy; defaults to proof-required. */
export class MeshPromotionGate {
  private readonly policy: MeshPromotionPolicy

  /** @param options - optional policy; defaults to `{ proofRequired: true }`. */
  constructor(options: MeshPromotionGateOptions = {}) {
    this.policy = options.policy ?? { proofRequired: true }
  }

  /**
   * Evaluate a candidate using the bound policy.
   *
   * @param candidate - promotion target identity.
   * @param bundle - untrusted proof bundle, or `undefined` when absent.
   * @returns the promotion decision.
   */
  evaluate(candidate: MeshPromotionCandidate, bundle: unknown): MeshPromotionResult {
    return evaluateMeshPromotion(candidate, bundle, this.policy)
  }
}
