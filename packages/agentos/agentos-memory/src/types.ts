/**
 * Shared Agent Memory types: memory records, scope and access isolation, write
 * candidates, retrieval and context assembly requests, lifecycle management,
 * evolution outcomes, working memory snapshots and validated policy defaults.
 *
 * @module @deepseek-ai/dsh-agentos-memory/types
 */

import { AgentOsError, isRecord } from '@deepseek-ai/dsh-agentos-core'

/** Wire and persistence protocol version for the Agent Memory kernel. */
export const MEMORY_PROTOCOL_VERSION = '1' as const

/** Retention horizon along the memory-cycle dimension. */
export type MemoryRetention = 'short_term' | 'long_term'

/** Cognitive function along the memory-type dimension. */
export type MemoryKind = 'working' | 'semantic' | 'episodic' | 'procedural'

/** Representation dimension; this kernel stores explicit token records. */
export type MemoryRepresentation = 'explicit' | 'parametric' | 'latent'

/** Hot/warm/cold storage tier used by hierarchical memory. */
export type MemoryTier = 'hot' | 'warm' | 'cold'

/** Lifecycle status of a stored memory record. */
export type MemoryStatus = 'active' | 'archived' | 'superseded' | 'deleted' | 'quarantined'

/** Origin category for a write request or evidence item. */
export type MemorySourceType =
  | 'user_interaction'
  | 'tool_result'
  | 'task_info'
  | 'reflection'
  | 'system'
  | 'imported'

/** Trust level assigned to a source before content validation. */
export type MemoryTrust = 'trusted' | 'untrusted'

/** Visibility class of a memory scope. */
export type MemoryVisibility = 'private' | 'shared'

/** Retrieval scoring strategy. */
export type MemoryRetrievalStrategy = 'keyword' | 'semantic' | 'hybrid'

/** Architecture preset exposed for inspection and policy defaults. */
export type MemoryArchitectureMode = 'window_summary' | 'hierarchical' | 'shared' | 'hybrid'

/**
 * Tenant and session scope attached to every memory and query.
 */
export interface MemoryScope {
  /** Owner user identifier; records never cross users. */
  readonly userId: string
  /** Project identifier; private records never cross projects. */
  readonly projectId: string
  /** Optional session identifier for session-private records and working memory. */
  readonly sessionId?: string
  /** Optional agent identifier within the session. */
  readonly agentId?: string
  /** Private to the owner session/user or shared through an explicit namespace. */
  readonly visibility: MemoryVisibility
  /** Explicit shared namespace name; required when `visibility` is `shared`. */
  readonly sharedNamespace?: string
}

/**
 * Caller identity used for memory access checks.
 */
export interface MemoryAccessContext {
  /** Authenticated user identifier. */
  readonly userId: string
  /** Authenticated project identifier. */
  readonly projectId: string
  /** Active session identifier when the caller is session-scoped. */
  readonly sessionId?: string
  /** Active agent identifier. */
  readonly agentId?: string
  /** Explicit shared namespaces the caller may read or write; absent denies all shared access. */
  readonly sharedNamespaces?: readonly string[]
}

/**
 * Source attribution of a memory record or candidate.
 */
export interface MemorySource {
  /** Input category that produced the memory. */
  readonly type: MemorySourceType
  /** Optional source reference such as a tool call or task id. */
  readonly ref?: string
  /** Trust tier of the source. */
  readonly trust: MemoryTrust
  /** Whether the source content was verified as authentic. */
  readonly verified: boolean
}

/**
 * Evidence reference retained through compression, consolidation and version updates.
 */
export interface MemoryEvidence {
  /** Stable evidence identifier. */
  readonly id: string
  /** Evidence origin type. */
  readonly type: MemorySourceType | 'memory'
  /** Optional external reference (session event, tool call, URL). */
  readonly ref: string | null
  /** Redacted excerpt; full raw evidence stays in the raw archive. */
  readonly excerpt: string | null
  /** SHA-256 digest of the original evidence text. */
  readonly digest: string | null
  /** ISO timestamp when the evidence was observed. */
  readonly observedAt: string
}

/**
 * One directed relation extracted for the knowledge-graph index.
 */
export interface MemoryRelation {
  /** Normalized subject entity. */
  readonly subject: string
  /** Normalized predicate. */
  readonly predicate: string
  /** Normalized object entity. */
  readonly object: string
}

/**
 * Logical deletion metadata retained for restorable deletions.
 */
export interface MemoryDeletion {
  /** Delete mode; physical purge removes the record and raw archive entries instead. */
  readonly mode: 'logical' | 'physical'
  /** ISO timestamp of the delete request. */
  readonly at: string
  /** Caller-supplied reason. */
  readonly reason: string
  /** Status before logical deletion, used by restore. */
  readonly previousStatus: MemoryStatus
}

/**
 * Stored memory record; immutable values are replaced with a new revision on every change.
 */
export interface MemoryRecord {
  /** Stable record identifier. */
  readonly id: string
  /** Derived namespace key for tenant, visibility and shared namespace isolation. */
  readonly namespace: string
  /** Tenant and session scope. */
  readonly scope: MemoryScope
  /** Canonical memory text. */
  readonly content: string
  /** Optional compressed summary. */
  readonly summary: string | null
  /** Retention horizon. */
  readonly retention: MemoryRetention
  /** Cognitive memory kind. */
  readonly kind: MemoryKind
  /** Representation dimension. */
  readonly representation: MemoryRepresentation
  /** Current storage tier. */
  readonly tier: MemoryTier
  /** Lifecycle status. */
  readonly status: MemoryStatus
  /** Visibility class copied from scope for filtering. */
  readonly visibility: MemoryVisibility
  /** Source attribution. */
  readonly source: MemorySource
  /** Topic tags used for filtering and consolidation. */
  readonly tags: readonly string[]
  /** Entities indexed by the graph index. */
  readonly entities: readonly string[]
  /** Relation triples indexed by the graph index. */
  readonly relations: readonly MemoryRelation[]
  /** Evidence references preserved across lifecycle operations. */
  readonly evidence: readonly MemoryEvidence[]
  /** Importance score in `[0, 1]`. */
  readonly importance: number
  /** Confidence score in `[0, 1]`. */
  readonly confidence: number
  /** Whether the content passed authenticity verification. */
  readonly verified: boolean
  /** Logical content version; a superseding update increments it. */
  readonly version: number
  /** Monotonic revision used for optimistic concurrency checks. */
  readonly revision: number
  /** ISO creation timestamp. */
  readonly createdAt: string
  /** ISO last-mutation timestamp. */
  readonly updatedAt: string
  /** ISO timestamp when the fact became effective. */
  readonly effectiveAt: string
  /** ISO expiry timestamp, or null when the record does not expire. */
  readonly expiresAt: string | null
  /** ISO timestamp of the latest retrieval access, or null. */
  readonly lastAccessedAt: string | null
  /** Retrieval access count. */
  readonly accessCount: number
  /** SHA-256 digest over the content and source-attribution fields, excluding access statistics. */
  readonly contentDigest: string
  /** Record ids superseded by this record. */
  readonly supersedes: readonly string[]
  /** Id of the record that superseded this one, or null. */
  readonly supersededBy: string | null
  /** Reason a quarantined record was rejected, or null. */
  readonly quarantineReason: string | null
  /** Logical deletion details, or null. */
  readonly deletion: MemoryDeletion | null
  /** Flat string/number/boolean metadata for callers and evolution. */
  readonly metadata: Readonly<Record<string, string | number | boolean | null>>
}

/**
 * Raw candidate extracted from task input or memory evolution before write checks.
 */
export interface MemoryCandidate {
  /** Target tenant and session scope. */
  readonly scope: MemoryScope
  /** Candidate text; redacted and trimmed by the security guard. */
  readonly content: string
  /** Optional compressed summary. */
  readonly summary?: string | null
  /** Cognitive memory kind. */
  readonly kind: MemoryKind
  /** Retention horizon. */
  readonly retention: MemoryRetention
  /** Representation; only `explicit` is stored by this kernel. */
  readonly representation?: MemoryRepresentation
  /** Source attribution. */
  readonly source: MemorySource
  /** Importance score in `[0, 1]`. */
  readonly importance: number
  /** Confidence score in `[0, 1]`. */
  readonly confidence: number
  /** Topic tags. */
  readonly tags: readonly string[]
  /** Optional entities; otherwise extracted from content. */
  readonly entities?: readonly string[]
  /** Optional relations; otherwise extracted from content. */
  readonly relations?: readonly MemoryRelation[]
  /** Evidence references backing the candidate. */
  readonly evidence: readonly MemoryEvidence[]
  /** Optional ISO expiry timestamp. */
  readonly expiresAt?: string | null
  /** Optional flat metadata. */
  readonly metadata?: Readonly<Record<string, string | number | boolean | null>>
}

/**
 * One tool result supplied as memory input.
 */
export interface MemoryToolResultInput {
  /** Tool name. */
  readonly name: string
  /** Tool output text. */
  readonly content: string
  /** Optional tool-call or artifact reference. */
  readonly ref?: string
  /** Whether the tool call succeeded. */
  readonly success?: boolean
}

/**
 * Write request coming from the current task: user interaction, task info and tool results.
 */
export interface MemoryInput {
  /** Target tenant and session scope. */
  readonly scope: MemoryScope
  /** User message text for this turn. */
  readonly userText?: string
  /** Task description or task metadata text. */
  readonly taskInfo?: string
  /** Optional task reference used as evidence locator. */
  readonly taskRef?: string
  /** Tool results from the current task. */
  readonly toolResults?: readonly MemoryToolResultInput[]
  /** Explicit trust override for user and task text; tool results stay untrusted. */
  readonly trust?: MemoryTrust
  /** Explicit domain tags added to every extracted candidate. */
  readonly tags?: readonly string[]
  /** Explicit importance floor for extracted candidates. */
  readonly importance?: number
  /** ISO timestamp used for evidence and candidate timestamps. */
  readonly occurredAt?: string
  /** Optional metadata copied onto extracted candidates. */
  readonly metadata?: Readonly<Record<string, string | number | boolean | null>>
}

/**
 * Result of writing one candidate through dedupe, conflict and security checks.
 */
export interface MemoryWriteResult {
  /** Write outcome category. */
  readonly decision: 'created' | 'merged' | 'updated' | 'duplicate' | 'rejected' | 'quarantined'
  /** Stored record for created, merged, updated, quarantine or duplicate outcomes. */
  readonly record: MemoryRecord | null
  /** Machine-readable reasons for rejection, quarantine, duplicate or merge. */
  readonly reasons: readonly string[]
}

/**
 * Aggregated result of writing all candidates extracted from one `MemoryInput`.
 */
export interface MemoryWriteBatchResult {
  /** Per-candidate results in extraction order. */
  readonly results: readonly MemoryWriteResult[]
  /** Number of newly created records. */
  readonly created: number
  /** Number of merged records. */
  readonly merged: number
  /** Number of records superseded by an update. */
  readonly updated: number
  /** Number of duplicate candidates. */
  readonly duplicates: number
  /** Number of rejected candidates. */
  readonly rejected: number
  /** Number of quarantined candidates. */
  readonly quarantined: number
}

/**
 * Update request for an existing record.
 */
export interface MemoryUpdateInput {
  /** Replacement content; omitted keeps existing content. */
  readonly content?: string
  /** Replacement summary; omitted keeps existing summary. */
  readonly summary?: string | null
  /** Optional new cognitive kind. */
  readonly kind?: MemoryKind
  /** Optional new retention horizon. */
  readonly retention?: MemoryRetention
  /** Optional new importance. */
  readonly importance?: number
  /** Optional new confidence. */
  readonly confidence?: number
  /** Optional replacement tags. */
  readonly tags?: readonly string[]
  /** Optional replacement expiry timestamp. */
  readonly expiresAt?: string | null
  /** Human-readable update reason. */
  readonly reason?: string
  /** Optional evidence appended to the new version. */
  readonly evidence?: readonly MemoryEvidence[]
}

/**
 * Retrieval request over the layered memory system.
 */
export interface MemoryQuery {
  /** Tenant and session scope; must match the caller tenant. */
  readonly scope: MemoryScope
  /** Query text used by keyword, semantic and graph indexes. */
  readonly text: string
  /** Optional cognitive-kind filter. */
  readonly kinds?: readonly MemoryKind[]
  /** Optional retention filter. */
  readonly retentions?: readonly MemoryRetention[]
  /** Optional tag filter; records must contain every requested tag. */
  readonly tags?: readonly string[]
  /** Optional tier filter. */
  readonly tiers?: readonly MemoryTier[]
  /** Visibility filter; defaults to `all` accessible records. */
  readonly visibility?: 'private' | 'shared' | 'all'
  /** Explicit shared namespace filter. */
  readonly sharedNamespace?: string
  /** Retrieval strategy; defaults to `hybrid`. */
  readonly strategy?: MemoryRetrievalStrategy
  /** Maximum returned hits; defaults to policy `defaultTopK`. */
  readonly topK?: number
  /** Maximum total estimated tokens of returned memory content. */
  readonly tokenBudget?: number
  /** Minimum final score in `[0, 1]`. */
  readonly minScore?: number
  /** Include archived records; defaults to false. */
  readonly includeArchived?: boolean
  /** Include expired records; defaults to false. */
  readonly includeExpired?: boolean
  /** Include unverified records; defaults to true with a trust penalty. */
  readonly includeUnverified?: boolean
  /** Update access statistics on hits; defaults to true. */
  readonly recordAccess?: boolean
}

/**
 * Component scores explaining a retrieval hit.
 */
export interface MemoryRetrievalSignals {
  /** Keyword-index cosine score. */
  readonly keyword: number
  /** Semantic vector cosine score. */
  readonly semantic: number
  /** Graph-index entity/relation overlap score. */
  readonly graph: number
  /** Recency decay score. */
  readonly recency: number
  /** Record importance. */
  readonly importance: number
  /** Verification/trust score. */
  readonly trust: number
}

/**
 * One ranked retrieval hit.
 */
export interface MemoryRetrievalHit {
  /** Retrieved memory record. */
  readonly memory: MemoryRecord
  /** Final combined score in `[0, 1]`. */
  readonly score: number
  /** Component score breakdown. */
  readonly signals: MemoryRetrievalSignals
  /** Query terms matched by the keyword index. */
  readonly matchedTerms: readonly string[]
}

/**
 * Result of one retrieval request.
 */
export interface MemoryRetrievalResult {
  /** Effective strategy used. */
  readonly strategy: MemoryRetrievalStrategy
  /** Ranked hits within topK and token budget. */
  readonly hits: readonly MemoryRetrievalHit[]
  /** Number of records considered before filtering. */
  readonly scanned: number
  /** Number of candidates excluded by TTL/status filters. */
  readonly filtered: number
  /** Total estimated tokens of returned memory content. */
  readonly tokenEstimate: number
  /** Whether the ranked result came from the retrieval cache. */
  readonly cacheHit: boolean
}

/**
 * Tool result block supplied to context assembly.
 */
export interface MemoryContextToolResult {
  /** Tool name. */
  readonly name: string
  /** Tool output text. */
  readonly content: string
  /** Optional reference. */
  readonly ref?: string
}

/**
 * Request to assemble a token-bounded model context from task text, memories and tool results.
 */
export interface MemoryContextRequest {
  /** Tenant and session scope. */
  readonly scope: MemoryScope
  /** Current task text; included before memories. */
  readonly task: string
  /** Optional instructions; included before the task. */
  readonly instructions?: string
  /** Optional tool results; included after memories. */
  readonly toolResults?: readonly MemoryContextToolResult[]
  /** Optional retrieval text; defaults to task plus instructions. */
  readonly query?: string
  /** Optional retrieval overrides; scope and query text come from this request. */
  readonly retrieval?: Partial<Omit<MemoryQuery, 'scope' | 'text'>>
  /** Hard token budget for the assembled prompt. */
  readonly tokenBudget: number
  /** Tokens reserved inside the budget for the model response; defaults to 0. */
  readonly reserveForResponse?: number
  /** Include the session working-memory window and summary; defaults to true. */
  readonly includeWorking?: boolean
}

/**
 * One block in the assembled context.
 */
export interface MemoryContextBlock {
  /** Block category. */
  readonly kind: 'instructions' | 'task' | 'memory' | 'tool_result'
  /** Rendered block text. */
  readonly text: string
  /** Estimated token count. */
  readonly tokens: number
  /** Memory id for memory blocks. */
  readonly memoryId?: string
  /** Retrieval score for memory blocks. */
  readonly score?: number
  /** Whether the block was truncated to fit the budget. */
  readonly truncated: boolean
}

/**
 * Result of context assembly with source-attribution markers and budget accounting.
 */
export interface MemoryContextResult {
  /** Ordered context blocks. */
  readonly blocks: readonly MemoryContextBlock[]
  /** Deterministic rendered prompt text. */
  readonly prompt: string
  /** Estimated tokens used by all blocks. */
  readonly usedTokens: number
  /** Effective total token budget. */
  readonly budgetTokens: number
  /** Tokens reserved for the model response. */
  readonly responseReserve: number
  /** Estimated tokens used by memory blocks. */
  readonly memoryTokens: number
  /** Memory ids whose blocks did not fit the budget. */
  readonly droppedMemoryIds: readonly string[]
  /** Retrieval result backing memory blocks. */
  readonly retrieval: MemoryRetrievalResult
}

/**
 * Forget request covering explicit ids, TTL expiry, age cutoffs and capacity trimming.
 */
export interface MemoryForgetRequest {
  /** Tenant scope; access is checked against the caller. */
  readonly scope: MemoryScope
  /** Explicit record ids to forget; omitted selects records by filters/strategy. */
  readonly ids?: readonly string[]
  /** Logical deletion or physical purge; logical deletion is restorable. */
  readonly mode?: 'logical' | 'physical'
  /** Caller-supplied reason stored in deletion metadata and audit. */
  readonly reason: string
  /** Select records expired at or before this epoch-ms; defaults to now when `strategy` is `ttl`. */
  readonly expiredAtMs?: number
  /** Select records last updated at or before this epoch-ms. */
  readonly updatedBeforeMs?: number
  /** Capacity selection strategy when `maxRecords` is provided. */
  readonly strategy?: 'ttl' | 'importance' | 'lru'
  /** Keep at most this many active/archived records in scope, forgetting the excess. */
  readonly maxRecords?: number
  /** Optional kind filter for non-id forget operations. */
  readonly kind?: MemoryKind
  /** Optional tag filter; records must contain every tag. */
  readonly tags?: readonly string[]
}

/**
 * Result of a forget request.
 */
export interface MemoryForgetResult {
  /** Records logically deleted in this operation. */
  readonly logicalIds: readonly string[]
  /** Records physically removed in this operation. */
  readonly physicalIds: readonly string[]
  /** Records moved to archived status instead of deletion. */
  readonly archivedIds: readonly string[]
}

/**
 * Result of consolidating similar long-term memories.
 */
export interface MemoryConsolidationResult {
  /** Newly created consolidated records. */
  readonly consolidated: readonly MemoryRecord[]
  /** Ids of records superseded by consolidation. */
  readonly supersededIds: readonly string[]
}

/**
 * Evaluation attached to a task outcome for memory evolution.
 */
export interface MemoryOutcomeEvaluation {
  /** Outcome score in `[0, 1]`. */
  readonly score?: number
  /** Evaluation notes. */
  readonly notes?: string
  /** Whether the evaluator verified the reflection as trustworthy. */
  readonly verified?: boolean
}

/**
 * Task outcome fed into feedback, reflection and candidate extraction.
 */
export interface MemoryOutcome {
  /** Tenant and session scope. */
  readonly scope: MemoryScope
  /** Task text. */
  readonly task: string
  /** Task result text. */
  readonly result: string
  /** Whether the task succeeded. */
  readonly success: boolean
  /** Optional evaluation from a verifier or user. */
  readonly evaluation?: MemoryOutcomeEvaluation
  /** Optional explicit lesson to extract as procedural memory. */
  readonly lesson?: string
  /** Optional explicit user preference learned from the outcome. */
  readonly preference?: string
  /** Optional evidence references. */
  readonly evidence?: readonly MemoryEvidence[]
  /** Optional tags added to generated candidates. */
  readonly tags?: readonly string[]
  /** Optional ISO timestamp. */
  readonly occurredAt?: string
}

/**
 * Deterministic feedback derived from a task outcome.
 */
export interface MemoryFeedback {
  /** Normalized outcome score in `[0, 1]`. */
  readonly score: number
  /** Outcome classification. */
  readonly label: 'success' | 'partial' | 'failure'
  /** Concise explanation. */
  readonly notes: string
}

/**
 * Result of one memory evolution pass.
 */
export interface MemoryEvolutionResult {
  /** Feedback derived from the outcome. */
  readonly feedback: MemoryFeedback
  /** Reflection sentence generated from the outcome. */
  readonly reflection: string
  /** Write results for candidates extracted during evolution. */
  readonly writes: readonly MemoryWriteResult[]
}

/**
 * Role of a working-memory item.
 */
export type WorkingMemoryRole = 'user' | 'tool' | 'task' | 'assistant'

/**
 * One recent working-memory item kept in the session window.
 */
export interface WorkingMemoryItem {
  /** Item identifier. */
  readonly id: string
  /** Item role. */
  readonly role: WorkingMemoryRole
  /** Redacted item text. */
  readonly content: string
  /** Estimated token count. */
  readonly tokens: number
  /** ISO timestamp. */
  readonly createdAt: string
  /** Optional evidence id backing the item. */
  readonly evidenceId: string | null
}

/**
 * Working-memory snapshot for one session scope.
 */
export interface WorkingMemorySnapshot {
  /** Derived session key. */
  readonly key: string
  /** Namespace key of the owning scope. */
  readonly namespace: string
  /** Recent items retained in the window. */
  readonly items: readonly WorkingMemoryItem[]
  /** Rolling summary of compressed older items. */
  readonly summary: string
  /** Evidence ids referenced by the summary. */
  readonly summaryEvidenceIds: readonly string[]
  /** Total items ever appended. */
  readonly totalItems: number
  /** Number of items compressed into the summary. */
  readonly compressedCount: number
  /** ISO last-update timestamp. */
  readonly updatedAt: string
}

/**
 * Retrieval cache statistics per memory system.
 */
export interface MemoryCacheStats {
  /** Current cache entries. */
  readonly entries: number
  /** Cache hits since construction. */
  readonly hits: number
  /** Cache misses since construction. */
  readonly misses: number
}

/**
 * Counters describing stored memories.
 */
export interface MemoryStats {
  /** Total records in the store. */
  readonly total: number
  /** Active records. */
  readonly active: number
  /** Archived records. */
  readonly archived: number
  /** Superseded records. */
  readonly superseded: number
  /** Logically deleted records. */
  readonly deleted: number
  /** Quarantined records. */
  readonly quarantined: number
  /** Counts by cognitive kind. */
  readonly byKind: Readonly<Record<MemoryKind, number>>
  /** Counts by retention horizon. */
  readonly byRetention: Readonly<Record<MemoryRetention, number>>
  /** Counts by storage tier. */
  readonly byTier: Readonly<Record<MemoryTier, number>>
}

/**
 * Integrity verification report covering structured records, raw archive and indexes.
 */
export interface MemoryVerificationReport {
  /** Whether all checks passed. */
  readonly ok: boolean
  /** Number of structured records checked. */
  readonly recordsChecked: number
  /** Number of records whose content digest matched. */
  readonly recordsOk: number
  /** Whether the raw archive hash chain and payload digests are valid. */
  readonly archiveOk: boolean
  /** Whether indexes match a rebuild from stored records. */
  readonly indexesOk: boolean
  /** Human-readable issue descriptions. */
  readonly issues: readonly string[]
}

/**
 * Index load state exposed for observability and tests.
 */
export interface MemoryIndexStatus {
  /** Whether indexes were loaded from disk, rebuilt, or initialized fresh. */
  readonly source: 'loaded' | 'rebuilt' | 'fresh'
  /** Generation hash of indexed records. */
  readonly generation: string
  /** Number of indexed records. */
  readonly indexed: number
}

/**
 * Policy controlling write thresholds, lifecycle timings, capacity and scoring.
 */
export interface MemoryPolicy {
  /** Default retrieval hit count. */
  readonly defaultTopK: number
  /** Default retrieval token budget. */
  readonly defaultRetrievalTokenBudget: number
  /** Maximum accepted topK. */
  readonly maxTopK: number
  /** Short-term memory TTL in ms. */
  readonly shortTermTtlMs: number
  /** Long-term memory TTL in ms; null means no expiry. */
  readonly longTermTtlMs: number | null
  /** Cosine/token similarity at or above which a candidate is a duplicate. */
  readonly dedupeThreshold: number
  /** Similarity at or above which a candidate merges into an existing record. */
  readonly mergeThreshold: number
  /** Minimum similarity for conflict detection. */
  readonly conflictMinSimilarity: number
  /** Similarity at or above which verified long-term records consolidate. */
  readonly consolidateThreshold: number
  /** Minimum candidate importance accepted by the write pipeline. */
  readonly minWriteImportance: number
  /** Maximum stored content length in characters. */
  readonly maxContentChars: number
  /** Maximum evidence excerpt length in characters. */
  readonly maxEvidenceExcerptChars: number
  /** Minimum content length before compression applies. */
  readonly compressMinChars: number
  /** Target content length after compression. */
  readonly compressTargetChars: number
  /** Age threshold for hot tier in ms. */
  readonly hotWindowMs: number
  /** Age threshold for cold tier in ms. */
  readonly coldAfterMs: number
  /** Age threshold for archival in ms. */
  readonly archiveAfterMs: number
  /** Maximum active/archived records retained per tenant after capacity trimming. */
  readonly maxRecordsPerTenant: number
  /** Maximum retrieval cache entries. */
  readonly cacheMaxEntries: number
  /** Working-memory window item count. */
  readonly workingWindowSize: number
  /** Working-memory token budget. */
  readonly workingTokenBudget: number
  /** Rolling summary token budget. */
  readonly summaryTokenBudget: number
  /** Local hash embedder dimension. */
  readonly vectorDimensions: number
  /** Recency decay half-life in ms. */
  readonly recencyHalfLifeMs: number
  /** Minimum score accepted for a retrieval hit. */
  readonly minRetrievalScore: number
  /** Hybrid scoring weights; normalized at query time. */
  readonly retrievalWeights: {
    readonly keyword: number
    readonly semantic: number
    readonly graph: number
  }
}

/** Default policy values used when callers omit overrides. */
export const DEFAULT_MEMORY_POLICY: MemoryPolicy = Object.freeze({
  defaultTopK: 8,
  defaultRetrievalTokenBudget: 1600,
  maxTopK: 64,
  shortTermTtlMs: 24 * 60 * 60 * 1000,
  longTermTtlMs: null,
  dedupeThreshold: 0.92,
  mergeThreshold: 0.7,
  conflictMinSimilarity: 0.35,
  consolidateThreshold: 0.6,
  minWriteImportance: 0.25,
  maxContentChars: 4000,
  maxEvidenceExcerptChars: 160,
  compressMinChars: 240,
  compressTargetChars: 140,
  hotWindowMs: 7 * 24 * 60 * 60 * 1000,
  coldAfterMs: 30 * 24 * 60 * 60 * 1000,
  archiveAfterMs: 90 * 24 * 60 * 60 * 1000,
  maxRecordsPerTenant: 5000,
  cacheMaxEntries: 128,
  workingWindowSize: 8,
  workingTokenBudget: 1200,
  summaryTokenBudget: 240,
  vectorDimensions: 256,
  recencyHalfLifeMs: 14 * 24 * 60 * 60 * 1000,
  minRetrievalScore: 0.08,
  retrievalWeights: Object.freeze({ keyword: 0.45, semantic: 0.35, graph: 0.2 }),
})

function requireRange(value: number, min: number, max: number, label: string): void {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new AgentOsError('AGENTOS_MEMORY_INVALID', `记忆策略 ${label} 超出范围 [${min}, ${max}]`, { label, value })
  }
}

function requirePositiveInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new AgentOsError('AGENTOS_MEMORY_INVALID', `记忆策略 ${label} 必须为正整数`, { label, value })
  }
}

function validatePolicy(policy: MemoryPolicy): void {
  requirePositiveInteger(policy.defaultTopK, 'defaultTopK')
  requirePositiveInteger(policy.maxTopK, 'maxTopK')
  if (policy.defaultTopK > policy.maxTopK) {
    throw new AgentOsError('AGENTOS_MEMORY_INVALID', 'defaultTopK 不能大于 maxTopK')
  }
  requirePositiveInteger(policy.defaultRetrievalTokenBudget, 'defaultRetrievalTokenBudget')
  requirePositiveInteger(policy.shortTermTtlMs, 'shortTermTtlMs')
  if (policy.longTermTtlMs !== null) requirePositiveInteger(policy.longTermTtlMs, 'longTermTtlMs')
  requireRange(policy.dedupeThreshold, 0, 1, 'dedupeThreshold')
  requireRange(policy.mergeThreshold, 0, 1, 'mergeThreshold')
  requireRange(policy.conflictMinSimilarity, 0, 1, 'conflictMinSimilarity')
  requireRange(policy.consolidateThreshold, 0, 1, 'consolidateThreshold')
  requireRange(policy.minWriteImportance, 0, 1, 'minWriteImportance')
  requirePositiveInteger(policy.maxContentChars, 'maxContentChars')
  requirePositiveInteger(policy.maxEvidenceExcerptChars, 'maxEvidenceExcerptChars')
  requirePositiveInteger(policy.compressMinChars, 'compressMinChars')
  requirePositiveInteger(policy.compressTargetChars, 'compressTargetChars')
  if (policy.compressTargetChars >= policy.compressMinChars) {
    throw new AgentOsError('AGENTOS_MEMORY_INVALID', 'compressTargetChars 必须小于 compressMinChars')
  }
  requirePositiveInteger(policy.hotWindowMs, 'hotWindowMs')
  requirePositiveInteger(policy.coldAfterMs, 'coldAfterMs')
  requirePositiveInteger(policy.archiveAfterMs, 'archiveAfterMs')
  requirePositiveInteger(policy.maxRecordsPerTenant, 'maxRecordsPerTenant')
  requirePositiveInteger(policy.cacheMaxEntries, 'cacheMaxEntries')
  requirePositiveInteger(policy.workingWindowSize, 'workingWindowSize')
  requirePositiveInteger(policy.workingTokenBudget, 'workingTokenBudget')
  requirePositiveInteger(policy.summaryTokenBudget, 'summaryTokenBudget')
  requirePositiveInteger(policy.vectorDimensions, 'vectorDimensions')
  requirePositiveInteger(policy.recencyHalfLifeMs, 'recencyHalfLifeMs')
  requireRange(policy.minRetrievalScore, 0, 1, 'minRetrievalScore')
  requireRange(policy.retrievalWeights.keyword, 0, 1, 'retrievalWeights.keyword')
  requireRange(policy.retrievalWeights.semantic, 0, 1, 'retrievalWeights.semantic')
  requireRange(policy.retrievalWeights.graph, 0, 1, 'retrievalWeights.graph')
  const weightSum = policy.retrievalWeights.keyword + policy.retrievalWeights.semantic + policy.retrievalWeights.graph
  if (weightSum <= 0) throw new AgentOsError('AGENTOS_MEMORY_INVALID', '检索权重之和必须大于 0')
}

/**
 * Merge caller overrides onto the default policy and validate every field.
 * @param overrides - optional partial policy overrides.
 * @returns a complete validated policy.
 */
export function resolveMemoryPolicy(overrides: Partial<MemoryPolicy> = {}): MemoryPolicy {
  const weightsOverride = overrides.retrievalWeights
  const weights = weightsOverride === undefined
    ? DEFAULT_MEMORY_POLICY.retrievalWeights
    : {
      keyword: weightsOverride.keyword,
      semantic: weightsOverride.semantic,
      graph: weightsOverride.graph,
    }
  const resolved: MemoryPolicy = {
    defaultTopK: overrides.defaultTopK ?? DEFAULT_MEMORY_POLICY.defaultTopK,
    defaultRetrievalTokenBudget: overrides.defaultRetrievalTokenBudget ?? DEFAULT_MEMORY_POLICY.defaultRetrievalTokenBudget,
    maxTopK: overrides.maxTopK ?? DEFAULT_MEMORY_POLICY.maxTopK,
    shortTermTtlMs: overrides.shortTermTtlMs ?? DEFAULT_MEMORY_POLICY.shortTermTtlMs,
    longTermTtlMs: overrides.longTermTtlMs === undefined ? DEFAULT_MEMORY_POLICY.longTermTtlMs : overrides.longTermTtlMs,
    dedupeThreshold: overrides.dedupeThreshold ?? DEFAULT_MEMORY_POLICY.dedupeThreshold,
    mergeThreshold: overrides.mergeThreshold ?? DEFAULT_MEMORY_POLICY.mergeThreshold,
    conflictMinSimilarity: overrides.conflictMinSimilarity ?? DEFAULT_MEMORY_POLICY.conflictMinSimilarity,
    consolidateThreshold: overrides.consolidateThreshold ?? DEFAULT_MEMORY_POLICY.consolidateThreshold,
    minWriteImportance: overrides.minWriteImportance ?? DEFAULT_MEMORY_POLICY.minWriteImportance,
    maxContentChars: overrides.maxContentChars ?? DEFAULT_MEMORY_POLICY.maxContentChars,
    maxEvidenceExcerptChars: overrides.maxEvidenceExcerptChars ?? DEFAULT_MEMORY_POLICY.maxEvidenceExcerptChars,
    compressMinChars: overrides.compressMinChars ?? DEFAULT_MEMORY_POLICY.compressMinChars,
    compressTargetChars: overrides.compressTargetChars ?? DEFAULT_MEMORY_POLICY.compressTargetChars,
    hotWindowMs: overrides.hotWindowMs ?? DEFAULT_MEMORY_POLICY.hotWindowMs,
    coldAfterMs: overrides.coldAfterMs ?? DEFAULT_MEMORY_POLICY.coldAfterMs,
    archiveAfterMs: overrides.archiveAfterMs ?? DEFAULT_MEMORY_POLICY.archiveAfterMs,
    maxRecordsPerTenant: overrides.maxRecordsPerTenant ?? DEFAULT_MEMORY_POLICY.maxRecordsPerTenant,
    cacheMaxEntries: overrides.cacheMaxEntries ?? DEFAULT_MEMORY_POLICY.cacheMaxEntries,
    workingWindowSize: overrides.workingWindowSize ?? DEFAULT_MEMORY_POLICY.workingWindowSize,
    workingTokenBudget: overrides.workingTokenBudget ?? DEFAULT_MEMORY_POLICY.workingTokenBudget,
    summaryTokenBudget: overrides.summaryTokenBudget ?? DEFAULT_MEMORY_POLICY.summaryTokenBudget,
    vectorDimensions: overrides.vectorDimensions ?? DEFAULT_MEMORY_POLICY.vectorDimensions,
    recencyHalfLifeMs: overrides.recencyHalfLifeMs ?? DEFAULT_MEMORY_POLICY.recencyHalfLifeMs,
    minRetrievalScore: overrides.minRetrievalScore ?? DEFAULT_MEMORY_POLICY.minRetrievalScore,
    retrievalWeights: weights,
  }
  validatePolicy(resolved)
  return resolved
}

/**
 * Narrow a JSON value to a flat metadata record with primitive values.
 * @param value - candidate JSON value.
 * @returns true when every value is a string, finite number, boolean or null.
 */
export function isFlatMemoryMetadata(value: unknown): value is Record<string, string | number | boolean | null> {
  if (!isRecord(value)) return false
  return Object.values(value).every((item) => {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return true
    return typeof item === 'number' && Number.isFinite(item)
  })
}
