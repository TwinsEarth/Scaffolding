/**
 * Shared Personal Agent Mesh types: node cards, commander identity, leader leases,
 * append-only event log events, placement plans, proactive intents, approvals and
 * capability provider bindings.
 *
 * @module @deepseek-ai/dsh-agentos-mesh/types
 */

import type { AuditLedger } from '@deepseek-ai/dsh-agentos-core'

/**
 * Wire and persistence protocol version for the Personal Agent Mesh kernel.
 */
export const MESH_PROTOCOL_VERSION = '1' as const

/**
 * Genesis digest used as `prevDigest` for the first event in every stream.
 */
export const MESH_GENESIS_DIGEST = '0'.repeat(64)

/**
 * Physical/logical role of a device shell participating in the personal mesh.
 */
export type MeshNodeRole = 'mothership' | 'desktop' | 'mobile' | 'compute' | 'edge'

/**
 * Operating-system family reported by a mesh node.
 */
export type MeshNodePlatform = 'windows' | 'macos' | 'linux' | 'ios' | 'android' | 'unknown'

/**
 * Trust tier assigned to a mesh node. Only `trusted` owned nodes are schedulable by default.
 */
export type MeshTrustTier = 'trusted' | 'restricted' | 'untrusted'

/**
 * Isolation tier advertised by a node or required by a task.
 */
export type MeshIsolationTier = 'directory' | 'process' | 'wengcheng' | 'container'

/**
 * Runtime status of a mesh node.
 */
export type MeshNodeStatus = 'online' | 'offline' | 'draining' | 'quarantined'

/**
 * One personal mesh commander identity (one user = one commander across devices).
 */
export interface MeshIdentity {
  readonly commanderId: string
  readonly displayName: string
  readonly createdAt: string
}

/**
 * Active leader lease carrying a monotonically increasing fencing epoch.
 */
export interface MeshLeader {
  readonly commanderId: string
  readonly nodeId: string
  readonly epoch: number
  readonly leaseExpiresAtMs: number
  readonly claimedAt: string
}

/**
 * Node card describing one device shell and its capabilities.
 */
export interface MeshNode {
  readonly nodeId: string
  readonly displayName: string
  readonly role: MeshNodeRole
  readonly platform: MeshNodePlatform
  readonly owned: boolean
  readonly trust: MeshTrustTier
  readonly capabilities: readonly string[]
  readonly isolationTiers: readonly MeshIsolationTier[]
  readonly maxConcurrent: number
  readonly activeTasks: number
  readonly latencyMs: number | null
  readonly batteryPct: number | null
  readonly isLocal: boolean
  readonly endpoint: string | null
  readonly labels: Readonly<Record<string, string>>
  readonly status: MeshNodeStatus
  readonly lastHeartbeatAt: string
  readonly leaseExpiresAtMs: number | null
  readonly registeredAt: string
  readonly updatedAt: string
  readonly revision: number
}

/**
 * Input for registering or replacing a node card.
 */
export interface RegisterMeshNodeInput {
  readonly nodeId: string
  readonly displayName?: string
  readonly role: MeshNodeRole
  readonly platform?: MeshNodePlatform
  readonly owned?: boolean
  readonly trust?: MeshTrustTier
  readonly capabilities?: readonly string[]
  readonly isolationTiers?: readonly MeshIsolationTier[]
  readonly maxConcurrent?: number
  readonly isLocal?: boolean
  readonly endpoint?: string
  readonly labels?: Readonly<Record<string, string>>
  readonly leaseTtlMs?: number
}

/**
 * Mutable heartbeat fields supplied by a node.
 */
export interface MeshHeartbeatPatch {
  readonly status?: 'online' | 'offline' | 'draining'
  readonly activeTasks?: number
  readonly latencyMs?: number | null
  readonly batteryPct?: number | null
  readonly leaseTtlMs?: number
}

/**
 * Persisted/returned registry snapshot.
 */
export interface MeshRegistrySnapshot {
  readonly protocolVersion: string
  readonly identity: MeshIdentity
  readonly leader: MeshLeader | null
  readonly nodes: readonly MeshNode[]
}

/**
 * Options for `MeshRegistry`.
 */
export interface MeshRegistryOptions {
  readonly filePath?: string
  readonly commanderId?: string
  readonly displayName?: string
  readonly leaseTtlMs?: number
  readonly now?: () => number
  readonly isReservedId?: (candidate: string) => boolean
  readonly audit?: AuditLedger
}

/**
 * One append-only mesh log event. `digest` covers the event header plus `payloadDigest`,
 * never the raw payload, so integrity can be checked before reading payload data.
 */
export interface MeshLogEvent {
  readonly eventId: string
  readonly streamId: string
  readonly seq: number
  readonly nodeId: string
  readonly epoch: number
  readonly type: string
  readonly payloadDigest: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly occurredAt: string
  readonly prevDigest: string
  readonly digest: string
}

/**
 * Input for appending one event to a log stream.
 */
export interface MeshLogAppendInput {
  readonly eventId?: string
  readonly streamId: string
  readonly nodeId: string
  readonly epoch: number
  readonly type: string
  readonly payload?: Readonly<Record<string, unknown>>
  readonly occurredAt?: string
}

/**
 * Cursor marking the last consumed sequence and digest of a stream.
 */
export interface MeshCursor {
  readonly seq: number
  readonly digest: string
}

/**
 * Summary metadata for one stream.
 */
export interface MeshStreamSummary {
  readonly streamId: string
  readonly seq: number
  readonly digest: string
  readonly ownerNodeId: string
  readonly lastEpoch: number
}

/**
 * Exportable batch of mesh log events plus the sender's current cursors.
 */
export interface MeshLogBatch {
  readonly protocolVersion: string
  readonly events: readonly MeshLogEvent[]
  readonly cursors: Readonly<Record<string, MeshCursor>>
}

/**
 * Result of verifying the full local mesh log.
 */
export interface MeshLogVerification {
  readonly ok: boolean
  readonly count: number
  readonly streams: number
  readonly brokenStreamId?: string
  readonly brokenSeq?: number
  readonly error?: string
}

/**
 * Result of importing a batch of mesh log events.
 */
export interface MeshLogImportResult {
  readonly imported: number
  readonly skipped: number
}

/**
 * Options for `MeshEventLog`.
 */
export interface MeshEventLogOptions {
  readonly filePath?: string
  readonly now?: () => number
  readonly audit?: AuditLedger
  readonly authorizeAppend?: (nodeId: string, epoch: number) => void
}

/**
 * Privacy scope for task placement. `local-only` forbids leaving the local machine.
 */
export type MeshTaskPrivacy = 'local-only' | 'owned' | 'fleet'

/**
 * Placement requirement for one task or DAG step.
 */
export interface MeshTaskRequirement {
  readonly taskId: string
  readonly requiredCapabilities?: readonly string[]
  readonly minIsolation?: MeshIsolationTier
  readonly privacy?: MeshTaskPrivacy
  readonly preferRole?: MeshNodeRole
  readonly preferredNodeId?: string
  readonly allowMobile?: boolean
  readonly maxLatencyMs?: number
  readonly requireTrusted?: boolean
  readonly estimatedTokens?: number
}

/**
 * Requirement for one DAG step; the aggregate task id is supplied by `planDag`.
 */
export type MeshDagStepRequirement = Omit<MeshTaskRequirement, 'taskId'>

/**
 * One step in a cross-device task DAG.
 */
export interface MeshDagStep {
  readonly stepId: string
  readonly dependsOn?: readonly string[]
  readonly requirement: MeshDagStepRequirement
}

/**
 * One ranked placement candidate.
 */
export interface MeshPlacementCandidate {
  readonly nodeId: string
  readonly score: number
  readonly isolation: MeshIsolationTier
  readonly reasons: readonly string[]
}

/**
 * Deterministic placement plan emitted by `MeshScheduler`.
 */
export interface MeshPlacementPlan {
  readonly taskId: string
  readonly selectedNodeId: string
  readonly isolation: MeshIsolationTier
  readonly candidates: readonly MeshPlacementCandidate[]
  readonly createdAt: string
}

/**
 * Placement plan for every step of a task DAG.
 */
export interface MeshDagPlacementPlan {
  readonly taskId: string
  readonly steps: readonly {
    readonly stepId: string
    readonly dependsOn: readonly string[]
    readonly placement: MeshPlacementPlan
  }[]
  readonly createdAt: string
}

/**
 * Event source for proactive environment observation.
 */
export type MeshEventSource = 'desktop' | 'mobile' | 'build' | 'filesystem' | 'network' | 'timer' | 'manual'

/**
 * Quiet-hours window in local (offset-adjusted) hours. `startHour > endHour` wraps midnight.
 */
export interface MeshQuietHours {
  readonly startHour: number
  readonly endHour: number
}

/**
 * Incoming environment event consumed by `ProactiveEngine`.
 */
export interface MeshEvent {
  readonly eventId: string
  readonly source: MeshEventSource
  readonly type: string
  readonly nodeId: string
  readonly occurredAt?: string
  readonly payload?: Readonly<Record<string, unknown>>
  readonly budgetTokens?: number
}

/**
 * Deterministic proactive trigger rule.
 */
export interface ProactiveRule {
  readonly ruleId: string
  readonly eventTypes: readonly string[]
  readonly sources?: readonly MeshEventSource[]
  readonly predicate?: (event: MeshEvent) => boolean
  readonly cooldownMs?: number
  readonly quietHours?: MeshQuietHours | null
  readonly allowDuringQuietHours?: boolean
  readonly maxTriggersPerDay?: number
  readonly tokenBudgetPerTrigger?: number
  readonly requiresApproval?: boolean
  readonly action: string
  readonly enabled?: boolean
}

/**
 * Result of matching one event against a rule; never executes an action directly.
 */
export interface ProactiveIntent {
  readonly intentId: string
  readonly ruleId: string
  readonly eventId: string
  readonly action: string
  readonly nodeId: string
  readonly createdAt: string
  readonly requiresApproval: boolean
  readonly tokenBudget: number
}

/**
 * Outcome of ingesting one environment event.
 */
export interface ProactiveDecision {
  readonly status: 'triggered' | 'suppressed' | 'duplicate'
  readonly ruleIds: readonly string[]
  readonly reasons: readonly string[]
  readonly intents: readonly ProactiveIntent[]
}

/**
 * Serializable proactive engine state for restart recovery.
 */
export interface ProactiveEngineState {
  readonly seenEventIds: readonly string[]
  readonly rules: Readonly<Record<string, {
    readonly lastTriggeredAtMs: number | null
    readonly dayKey: string | null
    readonly triggersToday: number
    readonly tokensToday: number
  }>>
}

/**
 * Options for `ProactiveEngine`.
 */
export interface ProactiveEngineOptions {
  readonly rules?: readonly ProactiveRule[]
  readonly quietHours?: MeshQuietHours | null
  readonly utcOffsetMinutes?: number
  readonly dailyTokenBudget?: number
  readonly stateFilePath?: string
  readonly audit?: AuditLedger
  readonly now?: () => number
}

/**
 * Approval risk class. G3 is always rejected; only G2 confirmations are queueable.
 */
export type MeshApprovalRisk = 'G2' | 'G3'

/**
 * Lifecycle of a cross-device approval request.
 */
export type MeshApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled' | 'consumed'

/**
 * One unified approval request visible across devices.
 */
export interface MeshApprovalRequest {
  readonly requestId: string
  readonly actionKind: string
  readonly actionDigest: string
  readonly riskClass: MeshApprovalRisk
  readonly originNodeId: string
  readonly sessionId: string | null
  readonly summary: string | null
  readonly createdAt: string
  readonly expiresAtMs: number
  readonly status: MeshApprovalStatus
  readonly decidedBy: string | null
  readonly decidedAt: string | null
  readonly consumedAt: string | null
}

/**
 * Input for submitting an approval request.
 */
export interface MeshApprovalSubmitInput {
  readonly actionKind: string
  readonly actionDigest: string
  readonly riskClass: MeshApprovalRisk
  readonly originNodeId: string
  readonly sessionId?: string
  readonly summary?: string
  readonly ttlMs?: number
}

/**
 * Capability kind routed through `CapabilitySeam`.
 */
export type MeshCapabilityKind = 'filesystem' | 'shell' | 'cua'

/**
 * Normalized provider binding for one capability on one device/sandbox.
 */
export interface CapabilityProviderBinding {
  readonly providerId: string
  readonly kind: MeshCapabilityKind
  readonly nodeId: string
  readonly sandboxId: string | null
  readonly isolation: MeshIsolationTier
  readonly allowedRoots: readonly string[]
  readonly readOnly: boolean
  readonly expiresAtMs: number | null
}

/**
 * Input for binding a capability provider.
 */
export interface BindCapabilityInput {
  readonly providerId: string
  readonly kind: MeshCapabilityKind
  readonly nodeId: string
  readonly sandboxId?: string
  readonly isolation: MeshIsolationTier
  readonly allowedRoots?: readonly string[]
  readonly readOnly?: boolean
  readonly expiresAtMs?: number
}

/**
 * Request passed to `CapabilitySeam.resolve`.
 */
export interface CapabilityResolveRequest {
  readonly kind: MeshCapabilityKind
  readonly targetNodeId: string
  readonly sandboxId?: string
  readonly path?: string
  readonly minIsolation?: MeshIsolationTier
}

/**
 * Unified mesh status snapshot for UI / diagnostics; contains no raw secrets.
 */
export interface MeshSnapshot {
  readonly protocolVersion: string
  readonly identity: MeshIdentity
  readonly leader: MeshLeader | null
  readonly nodes: readonly MeshNode[]
  readonly streams: readonly MeshStreamSummary[]
  readonly pendingApprovals: number
}
