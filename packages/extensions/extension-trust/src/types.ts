/**
 * Public contracts for extension trust and compatibility governance: unified
 * capability manifests, permission operations, signature/allowlist trust
 * decisions, upstream DSH compatibility baselines, and rollout records.
 *
 * @module @deepseek-ai/dsh-extension-trust/types
 */

import { HarnessError } from '@deepseek-ai/dsh-error'

/** Kind of extension governed by one capability manifest. */
export type CapabilitySubjectKind = 'plugin' | 'mcp' | 'connector' | 'skill'

/** Sandbox requirement declared for command execution. */
export type ExecutionSandboxMode = 'required' | 'workspace' | 'trusted' | 'none'

/** Filesystem read and write path globs; empty lists mean no access. */
export interface FilesystemPermission {
  readonly read: readonly string[]
  readonly write: readonly string[]
}

/** Outbound network destinations; entries are origins, hosts or host:port. */
export interface NetworkPermission {
  readonly allow: readonly string[]
}

/** Symbolic credential references (`env:`, `credential:`, `oauth:`, `keychain:`); never raw secret values. */
export interface CredentialPermission {
  readonly refs: readonly string[]
}

/** Command, shell, model-tool and sandbox execution permissions. */
export interface ExecutionPermission {
  readonly shell: boolean
  readonly spawn: readonly string[]
  readonly tools: readonly string[]
  readonly sandbox: ExecutionSandboxMode
}

/** The four permission domains every extension capability manifest declares. */
export interface CapabilityPermissionSet {
  readonly filesystem: FilesystemPermission
  readonly network: NetworkPermission
  readonly credentials: CredentialPermission
  readonly execution: ExecutionPermission
}

/** Identity of the extension subject a manifest describes. */
export interface CapabilitySubject {
  readonly kind: CapabilitySubjectKind
  readonly id: string
  readonly version: string
}

/** Unified capability manifest shared by plugins, MCP servers, connectors and skills. */
export interface CapabilityManifest {
  readonly manifestVersion: 1
  readonly subject: CapabilitySubject
  readonly permissions: CapabilityPermissionSet
  readonly engines?: { readonly dsh?: string }
  readonly integrity?: { readonly sha256?: string }
  readonly metadata?: Readonly<Record<string, string>>
}

/** One validation finding with machine code and manifest field path. */
export interface ManifestIssue {
  readonly code: string
  readonly path: string
  readonly message: string
  readonly severity: 'error' | 'warning'
}

/** Host policy limits bounding which manifest permissions may be accepted at all. */
export interface ManifestPolicyLimits {
  readonly allowAbsolutePaths: boolean
  readonly allowBroadFilesystem: boolean
  readonly allowBroadNetwork: boolean
  readonly allowUnsandboxedExec: boolean
  readonly allowHighRiskCombinations: boolean
}

/** Outcome of capability manifest validation and normalization. */
export interface ManifestValidationResult {
  readonly valid: boolean
  readonly errors: readonly ManifestIssue[]
  readonly warnings: readonly ManifestIssue[]
  readonly manifest?: CapabilityManifest
}

/** Operation categories checked against a manifest's permission envelope. */
export type PermissionOperationKind =
  | 'fs.read'
  | 'fs.write'
  | 'network'
  | 'credential'
  | 'exec.spawn'
  | 'exec.shell'
  | 'tool'

/** A concrete resource or action an extension asks to perform. */
export interface PermissionOperation {
  readonly kind: PermissionOperationKind
  readonly target: string
}

/** Fail-closed permission decision for one requested operation. */
export interface OperationAuthorization {
  readonly allowed: boolean
  readonly code: string
  readonly reason: string
}

/** Policy mode combining allowlist membership and ed25519 signatures. */
export type TrustMode = 'allowlist' | 'signature' | 'signature-or-allowlist'

/** Detached ed25519 signature bound to the canonical manifest digest. */
export interface CapabilityManifestSignature {
  readonly algorithm: 'ed25519'
  readonly keyId: string
  readonly signature: string
  readonly manifestDigest: string
}

/** A manifest paired with its detached signature. */
export interface SignedCapabilityManifest {
  readonly manifest: CapabilityManifest
  readonly signature: CapabilityManifestSignature
}

/** Caller-supplied context about where an extension came from and what artifact it loaded. */
export interface TrustSubjectContext {
  readonly origin?: 'builtin' | 'installed' | 'unknown'
  readonly artifactSha256?: string
}

/** Trust policy settings evaluated for every manifest. */
export interface TrustPolicySnapshot {
  readonly mode: TrustMode
  readonly allowUnsignedBuiltin: boolean
  readonly trustedKeys: Readonly<Record<string, string>>
  readonly allowlist: readonly string[]
  readonly blocklist: readonly string[]
  readonly pinnedHashes: Readonly<Record<string, string>>
}

/** Result of trust verification for one manifest and signature. */
export interface TrustDecision {
  readonly trusted: boolean
  readonly code: string
  readonly reason: string
  readonly basis: 'blocklist' | 'builtin' | 'allowlist' | 'signature' | 'none'
  readonly manifestDigest: string
  readonly keyId?: string
}

/** Per-package snapshot fields compared by compatibility contract tests. */
export interface PackageContractEntry {
  readonly version: string
  readonly enginesDsh?: string
  readonly peerDependencies: Readonly<Record<string, string>>
  readonly exports?: readonly string[]
}

/** Immutable compatibility baseline captured before an upstream DSH rc upgrade. */
export interface ContractBaseline {
  readonly schemaVersion: 1
  readonly capturedAt: string
  readonly dshVersion: string
  readonly cordisVersion: string
  readonly packages: Readonly<Record<string, PackageContractEntry>>
  readonly serviceKeys: readonly string[]
  readonly capabilitySchemaVersion: number
}

/** Time-bounded, owned exception for a specific breaking contract finding. */
export interface ContractWaiver {
  readonly id: string
  readonly rule: string
  readonly subject?: string
  readonly owner: string
  readonly reason: string
  readonly expiresAt: string
}

/** One compatibility difference found by contract tests. */
export interface ContractFinding {
  readonly rule: string
  readonly subject: string
  readonly detail: string
  readonly severity: 'breaking' | 'warning'
}

/** Options controlling contract test execution. */
export interface ContractTestOptions {
  readonly waivers?: readonly ContractWaiver[]
  readonly now?: string
}

/** Machine-readable contract test verdict. */
export interface ContractTestReport {
  readonly passed: boolean
  readonly ranAt: string
  readonly baselineDsh: string
  readonly candidateDsh: string
  readonly baselineCordis: string
  readonly candidateCordis: string
  readonly breaking: readonly ContractFinding[]
  readonly waived: readonly (ContractFinding & { readonly waiverId: string })[]
  readonly warnings: readonly ContractFinding[]
  readonly checkedPackages: number
  readonly checkedServiceKeys: number
}

/** Lifecycle stage of a canary or full rollout. */
export type RolloutStatus = 'canary' | 'rolling-out' | 'promoted' | 'rolled-back' | 'halted'

/** Persisted rollout policy for one extension subject. */
export interface RolloutRecord {
  readonly id: string
  readonly kind: CapabilitySubjectKind
  readonly subjectId: string
  readonly candidateVersion: string
  readonly previousVersion: string | null
  readonly percentage: number
  readonly cohort: readonly string[]
  readonly status: RolloutStatus
  readonly revision: number
  readonly actor: string
  readonly reason: string
  readonly createdAt: string
  readonly updatedAt: string
}

/** Input to create a rollout for one extension subject. */
export interface StartRolloutInput {
  readonly kind: CapabilitySubjectKind
  readonly subjectId: string
  readonly candidateVersion: string
  readonly previousVersion?: string | null
  readonly percentage?: number
  readonly cohort?: readonly string[]
  readonly actor: string
  readonly reason?: string
}

/** Serving decision returned to callers deciding whether to load an extension candidate. */
export interface RolloutDecision {
  readonly id: string
  readonly serveCandidate: boolean
  readonly allowed: boolean
  readonly version: string | null
  readonly status: RolloutStatus | 'none'
  readonly reason: string
  readonly revision: number
}

/** Hash-chained audit record appended for trust, contract and rollout actions. */
export interface AuditEntry {
  readonly seq: number
  readonly at: string
  readonly action: string
  readonly actor: string
  readonly summary: string
  readonly detail: Readonly<Record<string, unknown>>
  readonly prevHash: string
  readonly hash: string
}

/** Configuration for the extension trust service. */
export interface ExtensionTrustConfig extends ManifestPolicyLimits {
  readonly dataDir: string
  readonly mode: TrustMode
  readonly allowUnsignedBuiltin: boolean
  readonly trustedKeys: Record<string, string>
  readonly allowlist: string[]
  readonly blocklist: string[]
  readonly pinnedHashes: Record<string, string>
}

/** Machine-readable error codes thrown by the extension trust package. */
export type ExtensionTrustErrorCode =
  | 'INVALID_MANIFEST'
  | 'CANONICAL_JSON_UNSUPPORTED'
  | 'SIGNING_FAILED'
  | 'ROLL_OUT_EXISTS'
  | 'ROLLOUT_NOT_FOUND'
  | 'INVALID_ROLLOUT'
  | 'AUDIT_CORRUPT'
  | 'STATE_CORRUPT'

/** Typed error raised by extension trust operations. */
export class ExtensionTrustError extends HarnessError {
  override readonly code: ExtensionTrustErrorCode

  constructor(message: string, code: ExtensionTrustErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.code = code
  }
}
