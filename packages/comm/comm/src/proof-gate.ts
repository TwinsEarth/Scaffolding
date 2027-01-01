/**
 * Rattle proof gate: the "proof closed before promotion" check.
 *
 * Rattle/AnTT/x86-model is a research preview aimed at x86-64 Linux without
 * glibc. The gate therefore encodes those assumptions as explicit data:
 * a promotion candidate passes only when the AnTT result is `proved`, every
 * proof obligation is proved, and (by default) the x86-model verified the
 * lowered machine code against the recorded environment. Environment drift
 * invalidates the proof and fails the gate.
 *
 * @module @deepseek-ai/dsh-comm/proof-gate
 */
/* oxlint-disable typescript/no-unnecessary-condition -- proof bundles and policy are runtime-validated beyond static types. */
import { canonicalJson, sha256Hex } from './audit.ts'
import { isPlainObject } from './protocol.ts'
import { PROOF_PROTOCOL_ID, type CommProofRef } from './types.ts'

const SHA256_HEX = /^[a-f0-9]{64}$/

/** Environment assumptions the proof was produced against. */
export interface RattleEnvironment {
  /** Target CPU architecture; proof bundles only cover x86-64. */
  arch: 'x86_64'
  /** Target ABI; `none` denotes a freestanding binary without a C runtime. */
  abi: 'none' | 'glibc'
  /** Reported target kernel version string. */
  kernelVersion: string
  /** CPU feature names assumed by the proof. */
  cpuFeatures: string[]
}

/** One proof obligation discharged by AnTT. */
export interface ProofObligation {
  id: string
  statement: string
  status: 'proved' | 'open' | 'failed'
}

/** Proof bundle a subagent must attach when promoting code back to the parent. */
export interface RattleProofBundle {
  protocol: typeof PROOF_PROTOCOL_ID
  contractId: string
  sourceHash: string
  toolchain: {
    rattle: string
    antt: string
    x86Model: string
  }
  environment: RattleEnvironment
  obligations: ProofObligation[]
  antt: 'proved' | 'unproved' | 'failed'
  x86Model: 'verified' | 'skipped' | 'failed'
  cacheKey?: string
}

/** Gate policy; `requireX86Model` defaults to true. */
export interface ProofGatePolicy {
  requireX86Model?: boolean
  expectedEnvironment?: RattleEnvironment
}

/** Stable violation codes returned by the gate. */
export const PROOF_VIOLATIONS = {
  INVALID_BUNDLE: 'PROOF_INVALID_BUNDLE',
  UNSUPPORTED_PROTOCOL: 'PROOF_UNSUPPORTED_PROTOCOL',
  SOURCE_HASH_INVALID: 'PROOF_SOURCE_HASH_INVALID',
  NO_OBLIGATIONS: 'PROOF_NO_OBLIGATIONS',
  OBLIGATIONS_OPEN: 'PROOF_OBLIGATIONS_OPEN',
  ANTT_NOT_PROVED: 'PROOF_ANTT_NOT_PROVED',
  X86_MODEL_NOT_VERIFIED: 'PROOF_X86_MODEL_NOT_VERIFIED',
  ENVIRONMENT_MISMATCH: 'PROOF_ENVIRONMENT_MISMATCH',
  TOOLCHAIN_UNPINNED: 'PROOF_TOOLCHAIN_UNPINNED',
} as const

/** Union of proof gate violation codes. */
export type ProofViolationCode = typeof PROOF_VIOLATIONS[keyof typeof PROOF_VIOLATIONS]

/** One reason a promotion candidate was rejected. */
export interface ProofGateViolation {
  code: ProofViolationCode
  message: string
}

/** Gate outcome with the canonical bundle hash when computable. */
export interface ProofGateResult {
  allowed: boolean
  violations: ProofGateViolation[]
  bundleHash?: string
}

/**
 * Canonical SHA-256 hash of a JSON-safe proof bundle.
 * @param bundle - Bundle to inspect.
 * @returns The resulting string.
 */
export function hashProofBundle(bundle: unknown): string {
  return sha256Hex(canonicalJson(bundle))
}

function sameFeatureSet(left: readonly string[], right: readonly string[]): boolean {
  const a = [...new Set(left)].sort()
  const b = [...new Set(right)].sort()
  if (a.length !== b.length) return false
  return a.every((value, index) => value === b[index])
}

function validateEnvironment(raw: unknown, add: (code: ProofViolationCode, message: string) => void): RattleEnvironment | undefined {
  if (!isPlainObject(raw)) {
    add(PROOF_VIOLATIONS.ENVIRONMENT_MISMATCH, 'environment must be an object')
    return undefined
  }
  const arch = raw.arch
  const abi = raw.abi
  const kernelVersion = raw.kernelVersion
  const cpuFeatures = raw.cpuFeatures
  const validArch = arch === 'x86_64'
  const validAbi = abi === 'none' || abi === 'glibc'
  const validKernel = typeof kernelVersion === 'string' && kernelVersion.length > 0
  const validFeatures = Array.isArray(cpuFeatures) && cpuFeatures.every(item => typeof item === 'string' && item.length > 0)
  if (!validArch) add(PROOF_VIOLATIONS.ENVIRONMENT_MISMATCH, 'Rattle requires the x86_64 architecture')
  if (!validAbi) add(PROOF_VIOLATIONS.ENVIRONMENT_MISMATCH, 'environment.abi must be none or glibc')
  if (!validKernel) add(PROOF_VIOLATIONS.ENVIRONMENT_MISMATCH, 'environment.kernelVersion must be a non-empty string')
  if (!validFeatures) add(PROOF_VIOLATIONS.ENVIRONMENT_MISMATCH, 'environment.cpuFeatures must be an array of non-empty strings')
  if (!validArch || !validAbi || !validKernel || !validFeatures) return undefined
  if (abi !== 'none') add(PROOF_VIOLATIONS.ENVIRONMENT_MISMATCH, 'Rattle supports only glibc-free (abi = none) targets')
  return {
    arch: 'x86_64',
    abi: abi,
    kernelVersion: kernelVersion,
    cpuFeatures: [...cpuFeatures as string[]],
  }
}

/**
 * Evaluate whether a proof bundle closes the promotion gate.
 * @param bundle - untrusted candidate bundle (typically parsed JSON).
 * @param policy - whether x86-model verification is mandatory and the expected environment.
 * @returns allowed only when no violation was recorded.
 */
export function evaluateProofGate(bundle: unknown, policy: ProofGatePolicy = {}): ProofGateResult {
  const violations: ProofGateViolation[] = []
  const add = (code: ProofViolationCode, message: string): void => {
    violations.push({ code, message })
  }
  if (!isPlainObject(bundle)) {
    add(PROOF_VIOLATIONS.INVALID_BUNDLE, 'proof bundle must be a JSON object')
    return { allowed: false, violations }
  }
  let bundleHash: string | undefined
  try {
    bundleHash = hashProofBundle(bundle)
  } catch {
    add(PROOF_VIOLATIONS.INVALID_BUNDLE, 'proof bundle must be JSON-serializable')
  }

  if (bundle.protocol !== PROOF_PROTOCOL_ID) {
    add(PROOF_VIOLATIONS.UNSUPPORTED_PROTOCOL, `protocol must be ${PROOF_PROTOCOL_ID}`)
  }
  if (typeof bundle.contractId !== 'string' || bundle.contractId.length === 0) {
    add(PROOF_VIOLATIONS.INVALID_BUNDLE, 'contractId must be a non-empty string')
  }
  if (typeof bundle.sourceHash !== 'string' || !SHA256_HEX.test(bundle.sourceHash)) {
    add(PROOF_VIOLATIONS.SOURCE_HASH_INVALID, 'sourceHash must be a lowercase SHA-256 hex digest')
  }

  const toolchain = bundle.toolchain
  if (!isPlainObject(toolchain)
    || typeof toolchain.rattle !== 'string' || toolchain.rattle.length === 0
    || typeof toolchain.antt !== 'string' || toolchain.antt.length === 0
    || typeof toolchain.x86Model !== 'string' || toolchain.x86Model.length === 0) {
    add(PROOF_VIOLATIONS.TOOLCHAIN_UNPINNED, 'toolchain must pin non-empty rattle, antt, and x86Model versions')
  }

  const obligations = bundle.obligations
  if (!Array.isArray(obligations) || obligations.length === 0) {
    add(PROOF_VIOLATIONS.NO_OBLIGATIONS, 'at least one proof obligation is required')
  } else {
    let malformed = false
    let open = false
    for (const obligation of obligations) {
      if (!isPlainObject(obligation)
        || typeof obligation.id !== 'string' || obligation.id.length === 0
        || typeof obligation.statement !== 'string' || obligation.statement.length === 0
        || (obligation.status !== 'proved' && obligation.status !== 'open' && obligation.status !== 'failed')) {
        malformed = true
        continue
      }
      if (obligation.status !== 'proved') open = true
    }
    if (malformed) add(PROOF_VIOLATIONS.INVALID_BUNDLE, 'each obligation needs id, statement, and status')
    if (open) add(PROOF_VIOLATIONS.OBLIGATIONS_OPEN, 'every proof obligation must be proved')
  }

  if (bundle.antt !== 'proved') {
    add(PROOF_VIOLATIONS.ANTT_NOT_PROVED, 'AnTT result must be proved')
  }
  if (policy.requireX86Model !== false && bundle.x86Model !== 'verified') {
    add(PROOF_VIOLATIONS.X86_MODEL_NOT_VERIFIED, 'x86-model result must be verified before promotion')
  }

  const environment = validateEnvironment(bundle.environment, add)
  const expected = policy.expectedEnvironment
  if (environment !== undefined && expected !== undefined) {
    const matches = environment.arch === expected.arch
      && environment.abi === expected.abi
      && environment.kernelVersion === expected.kernelVersion
      && sameFeatureSet(environment.cpuFeatures, expected.cpuFeatures)
    if (!matches) {
      add(PROOF_VIOLATIONS.ENVIRONMENT_MISMATCH, 'proof environment drifted from the target worker environment')
    }
  }

  return {
    allowed: violations.length === 0,
    violations,
    ...(bundleHash === undefined ? {} : { bundleHash }),
  }
}

/**
 * Build the compact proof reference carried on a comm envelope.
 * @param bundle - proof bundle whose canonical hash is referenced.
 * @param gate - whether the proof gate already passed.
 * @returns The resulting value.
 */
export function createProofRef(bundle: RattleProofBundle, gate: 'passed' | 'not-required' = 'passed'): CommProofRef {
  return {
    contractId: bundle.contractId,
    bundleHash: hashProofBundle(bundle),
    gate,
  }
}
