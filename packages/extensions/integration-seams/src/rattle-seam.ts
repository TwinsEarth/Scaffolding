/**
 * Verification seam: Rattle proof gate and AnTT prover adapter for ExecutionBroker
 * promotion (`RattlePromotionGate`) and standalone proof verification. Uses the
 * deterministic `evaluateProofGate` rules from `@deepseek-ai/dsh-comm/src/proof-gate.ts`
 * (freestanding `abi: none` x86_64, AnTT `proved`, all obligations `proved`, pinned
 * toolchain, x86-model `verified` by default).
 *
 * @module @deepseek-ai/dsh-integration-seams/rattle-seam
 */

import { evaluateProofGate, hashProofBundle } from '@deepseek-ai/dsh-comm/src/proof-gate.ts'
import type { ProofGatePolicy } from '@deepseek-ai/dsh-comm'
import type { RattlePromotionGate } from '@deepseek-ai/dsh-execution-broker'
import { IntegrationSeamsError } from './types.ts'

/** Structural port matching `RattleVerifier` (`prove` method only). */
export interface RattleVerifierPort {
  prove(request: unknown): Promise<unknown>
}

/** Options for `RattleVerificationSeam`. */
export interface RattleSeamOptions {
  readonly policy?: ProofGatePolicy | undefined
  readonly verifier?: RattleVerifierPort | undefined
  readonly requireProvedCache?: boolean
  readonly cacheTtlMs?: number
  readonly maxCacheEntries?: number
}

/** Outcome of checking one candidate Rattle proof bundle. */
export interface RattleBundleVerification {
  readonly allowed: boolean
  readonly violations: ReadonlyArray<{ readonly code: string; readonly message: string }>
  readonly bundleHash: string | null
  readonly cachedForPromotion: boolean
}

/** Result of running an external Rattle proof through `RattleVerificationSeam.prove`. */
export interface RattleProveOutcome {
  readonly allowed: boolean
  readonly bundle: unknown
  readonly verification: RattleBundleVerification
}

/**
 * Rattle verification seam for promotion gating. Bundles must satisfy the
 * deterministic proof gate; `requireProvedCache: true` additionally requires that
 * a bundle with the same canonical hash was produced by `prove()` on this instance
 * within `cacheTtlMs`.
 */
export class RattleVerificationSeam {
  private readonly policy: ProofGatePolicy
  private readonly verifier: RattleVerifierPort | undefined
  private readonly requireProvedCache: boolean
  private readonly cacheTtlMs: number
  private readonly maxCacheEntries: number
  private readonly provenBundles = new Map<string, number>()

  /**
   * Construct a Rattle verification seam.
   * @param options - policy, optional external prover and cache bounds.
   */
  constructor(options: RattleSeamOptions = {}) {
    this.policy = options.policy ?? {}
    this.verifier = options.verifier
    this.requireProvedCache = options.requireProvedCache ?? false
    this.cacheTtlMs = options.cacheTtlMs ?? 3_600_000
    this.maxCacheEntries = Math.max(16, options.maxCacheEntries ?? 1024)
  }

  private hasFreshProof(hash: string): boolean {
    const at = this.provenBundles.get(hash)
    if (at === undefined) return false
    if (Date.now() - at > this.cacheTtlMs) {
      this.provenBundles.delete(hash)
      return false
    }
    return true
  }

  private rememberProof(hash: string): void {
    this.provenBundles.set(hash, Date.now())
    while (this.provenBundles.size > this.maxCacheEntries) {
      const oldest = this.provenBundles.keys().next().value
      if (oldest === undefined) break
      this.provenBundles.delete(oldest)
    }
  }

  /**
   * Deterministically validate a candidate proof bundle with `evaluateProofGate`.
   * @param bundle - untrusted proof bundle candidate.
   * @returns Verification outcome (`allowed: true` only when zero violations).
   */
  verifyBundle(bundle: unknown): RattleBundleVerification {
    const gate = evaluateProofGate(bundle, this.policy)
    const bundleHash = typeof gate.bundleHash === 'string' ? gate.bundleHash : null
    const cachedForPromotion = bundleHash !== null && this.hasFreshProof(bundleHash)
    return {
      allowed: gate.allowed,
      violations: gate.violations.map(v => ({ code: v.code, message: v.message })),
      bundleHash,
      cachedForPromotion,
    }
  }

  /**
   * Run an external Rattle prover (`verifier.prove`) and independently re-verify the
   * returned bundle with `evaluateProofGate`. Only bundles that both prove and pass
   * the local gate are recorded in the proven-cache.
   * @param request - Rattle prove request (opaque to this seam).
   * @returns Verification result plus the raw bundle for broker `promote({ rattleProof })`.
   * @throws {Error} when no external verifier port is configured.
   */
  async prove(request: unknown): Promise<RattleProveOutcome> {
    if (this.verifier === undefined) {
      throw new IntegrationSeamsError(
        'RattleVerificationSeam has no external verifier configured (pass RattleSeamOptions.verifier)',
        'RATTLE_VERIFIER_MISSING',
      )
    }
    const raw = await this.verifier.prove(request)
    const bundle = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)['bundle']
      : undefined
    const verification = this.verifyBundle(bundle)
    if (verification.allowed && verification.bundleHash !== null) {
      this.rememberProof(verification.bundleHash)
    }
    return {
      allowed: verification.allowed,
      bundle,
      verification,
    }
  }

  /**
   * Build a synchronous `RattlePromotionGate` for `ctx.executionBroker.attachPromotionGate`.
   * @returns Gate whose `evaluate` returns `allowed` and hex `proofRef` on pass.
   */
  createPromotionGate(): RattlePromotionGate {
    return {
      evaluate: (_candidate, bundle) => {
        const check = this.verifyBundle(bundle)
        if (!check.allowed) {
          return { allowed: false, violations: check.violations }
        }
        if (this.requireProvedCache && !check.cachedForPromotion) {
          return {
            allowed: false,
            violations: [{ code: 'PROOF_NOT_PROVEN_IN_CACHE', message: 'bundle passed static checks but was not produced by seam.prove() (or cache expired)' }],
          }
        }
        const proofRef = check.bundleHash ?? hashProofBundle(bundle)
        return { allowed: true, proofRef }
      },
    }
  }
}
