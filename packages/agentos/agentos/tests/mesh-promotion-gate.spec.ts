import {
  PROOF_PROTOCOL_ID,
  PROOF_VIOLATIONS,
  createProofRef,
  type RattleProofBundle,
} from '@deepseek-ai/dsh-comm/library'
import { describe, expect, it } from 'vitest'
import {
  MESH_PROMOTION_VIOLATIONS,
  MeshPromotionGate,
  evaluateMeshPromotion,
  type MeshPromotionCandidate,
  type MeshPromotionPolicy,
  type MeshPromotionResult,
} from '../src/mesh-promotion-gate.ts'

const SOURCE_HASH = 'a'.repeat(64)

function makeBundle(overrides: Partial<RattleProofBundle> = {}): RattleProofBundle {
  return {
    protocol: PROOF_PROTOCOL_ID,
    contractId: 'contract-1',
    sourceHash: SOURCE_HASH,
    toolchain: {
      rattle: 'rattle@1.0.0',
      antt: 'antt@1.0.0',
      x86Model: 'x86-model@1.0.0',
    },
    environment: {
      arch: 'x86_64',
      abi: 'none',
      kernelVersion: '6.0.0',
      cpuFeatures: ['sse2'],
    },
    obligations: [{ id: 'o1', statement: 'safe', status: 'proved' }],
    antt: 'proved',
    x86Model: 'verified',
    ...overrides,
  }
}

function candidateFor(bundle: RattleProofBundle): MeshPromotionCandidate {
  return { contractId: bundle.contractId, sourceHash: bundle.sourceHash }
}

const REQUIRED: MeshPromotionPolicy = { proofRequired: true }
const OPTIONAL: MeshPromotionPolicy = { proofRequired: false }

function codes(result: MeshPromotionResult): string[] {
  return result.violations.map(violation => violation.code)
}

describe('evaluateMeshPromotion', () => {
  it('allows a valid synthetic bundle when proof is required and returns a passed proofRef', () => {
    const bundle = makeBundle()
    const result = evaluateMeshPromotion(candidateFor(bundle), bundle, REQUIRED)

    expect(result.allowed).toBe(true)
    expect(result.violations).toEqual([])
    expect(result.proofRef).toEqual({
      contractId: bundle.contractId,
      bundleHash: createProofRef(bundle).bundleHash,
      gate: 'passed',
    })
  })

  it('denies a missing or non-object bundle when proof is required', () => {
    const candidate = candidateFor(makeBundle())

    for (const bundle of [undefined, null, 'not-an-object', 42]) {
      const result = evaluateMeshPromotion(candidate, bundle, REQUIRED)
      expect(result.allowed).toBe(false)
      expect(codes(result)).toEqual([MESH_PROMOTION_VIOLATIONS.PROOF_MISSING])
      expect(result.proofRef).toBeUndefined()
    }
  })

  it('merges comm proof gate violations for an unproved AnTT result', () => {
    const bundle = makeBundle({ antt: 'unproved' })
    const result = evaluateMeshPromotion(candidateFor(bundle), bundle, REQUIRED)

    expect(result.allowed).toBe(false)
    expect(codes(result)).toContain(PROOF_VIOLATIONS.ANTT_NOT_PROVED)
    expect(result.proofRef).toBeUndefined()
  })

  it('denies skipped x86-model verification by default but honors requireX86Model false', () => {
    const bundle = makeBundle({ x86Model: 'skipped' })

    const denied = evaluateMeshPromotion(candidateFor(bundle), bundle, REQUIRED)
    expect(denied.allowed).toBe(false)
    expect(codes(denied)).toContain(PROOF_VIOLATIONS.X86_MODEL_NOT_VERIFIED)

    const allowed = evaluateMeshPromotion(candidateFor(bundle), bundle, {
      proofRequired: true,
      proofPolicy: { requireX86Model: false },
    })
    expect(allowed.allowed).toBe(true)
    expect(allowed.proofRef?.gate).toBe('passed')
  })

  it('denies open obligations', () => {
    const bundle = makeBundle({
      obligations: [{ id: 'o1', statement: 'safe', status: 'open' }],
    })
    const result = evaluateMeshPromotion(candidateFor(bundle), bundle, REQUIRED)

    expect(result.allowed).toBe(false)
    expect(codes(result)).toContain(PROOF_VIOLATIONS.OBLIGATIONS_OPEN)
  })

  it('denies contractId and sourceHash mismatches against the candidate', () => {
    const bundle = makeBundle()
    const contractMismatch = evaluateMeshPromotion(
      { contractId: 'contract-other', sourceHash: bundle.sourceHash },
      bundle,
      REQUIRED,
    )
    expect(contractMismatch.allowed).toBe(false)
    expect(codes(contractMismatch)).toContain(MESH_PROMOTION_VIOLATIONS.CONTRACT_MISMATCH)

    const sourceMismatch = evaluateMeshPromotion(
      { contractId: bundle.contractId, sourceHash: 'b'.repeat(64) },
      bundle,
      REQUIRED,
    )
    expect(sourceMismatch.allowed).toBe(false)
    expect(codes(sourceMismatch)).toContain(MESH_PROMOTION_VIOLATIONS.SOURCE_MISMATCH)
  })

  it('denies environment drift through the comm proof policy', () => {
    const bundle = makeBundle()
    const result = evaluateMeshPromotion(candidateFor(bundle), bundle, {
      proofRequired: true,
      proofPolicy: {
        expectedEnvironment: {
          arch: 'x86_64',
          abi: 'none',
          kernelVersion: '6.1.0',
          cpuFeatures: ['sse2'],
        },
      },
    })

    expect(result.allowed).toBe(false)
    expect(codes(result)).toContain(PROOF_VIOLATIONS.ENVIRONMENT_MISMATCH)
  })

  it('allows absent proof when proof is not required and omits proofRef', () => {
    const result = evaluateMeshPromotion(candidateFor(makeBundle()), undefined, OPTIONAL)

    expect(result.allowed).toBe(true)
    expect(result.violations).toEqual([])
    expect('proofRef' in result).toBe(false)
  })

  it('validates a supplied bundle when proof is not required and labels proofRef not-required', () => {
    const valid = makeBundle()
    const allowed = evaluateMeshPromotion(candidateFor(valid), valid, OPTIONAL)
    expect(allowed.allowed).toBe(true)
    expect(allowed.proofRef?.gate).toBe('not-required')

    const invalid = makeBundle({ obligations: [] })
    const denied = evaluateMeshPromotion(candidateFor(invalid), invalid, OPTIONAL)
    expect(denied.allowed).toBe(false)
    expect(codes(denied)).toContain(PROOF_VIOLATIONS.NO_OBLIGATIONS)

    const nonObject = evaluateMeshPromotion(candidateFor(valid), 'invalid', OPTIONAL)
    expect(nonObject.allowed).toBe(false)
    expect(codes(nonObject)).toContain(PROOF_VIOLATIONS.INVALID_BUNDLE)
  })
})

describe('MeshPromotionGate', () => {
  it('defaults to fail-closed proof-required policy', () => {
    const gate = new MeshPromotionGate()
    const result = gate.evaluate(candidateFor(makeBundle()), undefined)

    expect(result.allowed).toBe(false)
    expect(codes(result)).toEqual([MESH_PROMOTION_VIOLATIONS.PROOF_MISSING])
  })

  it('applies a bound optional-proof policy to evaluate calls', () => {
    const gate = new MeshPromotionGate({ policy: OPTIONAL })
    const result = gate.evaluate(candidateFor(makeBundle()), undefined)

    expect(result.allowed).toBe(true)
  })
})
