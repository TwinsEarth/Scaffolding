import type { AuditLedger } from '@deepseek-ai/dsh-agentos-core'

/**
 * Exact isolation label strings required by design section 9.2.
 */
export const ISOLATION_LABELS = {
  container: '容器沙箱（container）',
  process: '进程沙箱（process）',
  directory: '仅目录快照（directory）',
} as const

/**
 * Union of exact Chinese/full-width-parenthesis isolation labels.
 */
export type IsolationLabel = (typeof ISOLATION_LABELS)[keyof typeof ISOLATION_LABELS]

/**
 * Sandbox lifecycle states (section 9.1).
 */
export type SandboxState =
  | 'provisioning'
  | 'ready'
  | 'running'
  | 'verifying'
  | 'snapshot'
  | 'promoted'
  | 'rolled-back'
  | 'discarded'
  | 'failed'
  | 'archived'
  | 'expired'

/**
 * Lifecycle state rank for monotonic transitions.
 */
export const SANDBOX_STATE_ORDER: Record<SandboxState, number> = {
  provisioning: 0,
  ready: 1,
  running: 2,
  verifying: 3,
  snapshot: 4,
  promoted: 5,
  'rolled-back': 5,
  discarded: 5,
  failed: 5,
  archived: 5,
  expired: 5,
}

/**
 * Network policy for a sandbox lease.
 */
export type SandboxNetworkPolicy = 'none' | 'allowlist' | 'egress-proxy'

/**
 * Input to provision a sandbox lease.
 */
export interface SandboxProvisionInput {
  readonly taskId: string
  readonly baseTemplate: string
  readonly workspaceSnapshotRef?: string
  readonly isolation: 'process' | 'container'
  readonly networkPolicy: SandboxNetworkPolicy
  readonly budgetId: string
  readonly ttlMs: number
  /** True when executing untrusted external tasks (requires container isolation, Decision 5). */
  readonly externalUntrusted?: boolean
}

/**
 * Mutable sandbox lease handle tracked by providers and SandboxManager.
 */
export interface SandboxHandle {
  readonly sandboxId: string
  readonly taskId: string
  readonly providerId: string
  readonly isolation: 'process' | 'container' | 'directory'
  readonly label: IsolationLabel
  state: SandboxState
  readonly createdAtMs: number
  readonly ttlMs: number
  lastActiveMs: number
  readonly workspaceDir: string
  readonly baseWorkspaceDir: string | undefined
  readonly budgetId: string
  readonly networkPolicy: SandboxNetworkPolicy
  snapshots: SandboxSnapshotInfo[]
  archivedRef: string | undefined
  rollbackFromRef: string | undefined
}

/**
 * Snapshot metadata (contains digests and redacted metadata, never secret file contents).
 */
export interface SandboxSnapshotInfo {
  readonly snapshotRef: string
  readonly label: string
  readonly createdAt: string
  readonly isolationLabel: IsolationLabel
  readonly fileCount: number
  readonly manifestDigest: string
  readonly redactedPaths: readonly string[]
}

/**
 * Output from running a command inside a sandbox.
 */
export interface SandboxExecResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
  readonly isolationLabel: IsolationLabel
  readonly durationMs: number
}

/**
 * User and verification approval needed to promote a snapshot back to the workspace.
 */
export interface SandboxPromoteApproval {
  readonly approvedByUser: boolean
  readonly testEvidence: {
    readonly passed: boolean
    readonly summary: string
  }
  /** True when existing workspace files would be overwritten or removed (requires G2 token). */
  readonly touchesExistingFiles: boolean
  readonly g2ApprovalToken?: string
}

/**
 * Result of promoting a sandbox snapshot to the host workspace.
 */
export interface SandboxPromoteResult {
  readonly promotedFiles: number
  readonly removedFiles: number
  readonly targetWorkspace: string
  readonly snapshotRef: string
  readonly isolationLabel: IsolationLabel
}

/**
 * Result of archiving a sandbox lease.
 */
export interface SandboxArchiveResult {
  readonly archivedRef: string
  readonly summary: string
  readonly isolationLabel: IsolationLabel
}

/**
 * Pluggable sandbox provider contract (design section 9.1).
 */
export interface SandboxProvider {
  /** Provider identifier (`process`, `directory`, `container`, `wengcheng`). */
  readonly providerId: string
  /** Probe provider availability. */
  health(): Promise<{ ok: boolean; detail?: string }>
  /** Create an isolated sandbox handle. */
  provision(input: SandboxProvisionInput): Promise<SandboxHandle>
  /** Execute a shell command inside the sandbox. */
  exec(handle: SandboxHandle, command: string, opts?: { cwd?: string; timeoutMs?: number }): Promise<SandboxExecResult>
  /** Create a snapshot with sensitive files excluded. */
  snapshot(handle: SandboxHandle, label: string): Promise<SandboxSnapshotInfo>
  /** Open a user-inspectable URL for the sandbox workspace. */
  open(handle: SandboxHandle): Promise<{ url: string }>
  /** Promote verified changes back to the base workspace (requires evidence and G2 where applicable). */
  promote(handle: SandboxHandle, diffRef: string, approval: SandboxPromoteApproval): Promise<SandboxPromoteResult>
  /** Archive the sandbox after taking a final snapshot and audit summary. */
  archive(handle: SandboxHandle, reason: string): Promise<SandboxArchiveResult>
  /** Return current handle status (synchronously refreshed from disk if needed). */
  status(handle: SandboxHandle): Promise<SandboxHandle>
  /** Restore sandbox workspace to a prior snapshot. */
  rollback?(handle: SandboxHandle, snapshotRef?: string): Promise<SandboxHandle>
}

/**
 * Shared options for local filesystem-backed sandbox providers.
 */
export interface LocalSandboxProviderOptions {
  /** Root directory that MUST live under project tmp or injected test dir. */
  readonly rootDir: string
  /** Base workspace directory sandboxes copy from and promote into. */
  readonly baseWorkspaceDir: string
  /** Optional audit ledger receiving lifecycle events. */
  readonly audit?: AuditLedger
  /** Maximum concurrent non-terminal leases (default 4, ceiling 4). */
  readonly maxConcurrent?: number
  /** Override wall-clock for deterministic tests. */
  readonly now?: () => number
  /** Optional G2 token verifier (return true iff token is valid for this promote action). */
  readonly verifyG2Token?: (token: string) => boolean
  /** Optional network policy label override; never claim strong network isolation. */
  readonly providerId?: string
}
