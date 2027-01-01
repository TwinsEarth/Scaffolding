/**
 * Public contract of the external memory provider federation: the MemoryProvider seam
 * (recall / remember / forget / explain), provider descriptors, federated request and
 * result shapes, conflict and skip diagnostics, and host policy configuration.
 *
 * @module @deepseek-ai/dsh-memory-provider/types
 */

import { HarnessError } from '@deepseek-ai/dsh-error'
import type { MemoryKind } from '@deepseek-ai/dsh-agentos-memory'

/** Implementation kind behind one MemoryProvider: the built-in kernel, a native vendor adapter, or an MCP adapter. */
export type MemoryProviderKind = 'builtin' | 'native' | 'mcp'

/** Capability flags a provider advertises for the four federated memory operations. */
export interface MemoryProviderCapabilities {
  /** Provider can search stored memories. */
  readonly recall: boolean
  /** Provider can store new memories. */
  readonly remember: boolean
  /** Provider can delete stored memories. */
  readonly forget: boolean
  /** Provider can explain one stored memory's provenance. */
  readonly explain: boolean
}

/** Where one provider keeps its data; the federation policy uses this for residency decisions. */
export interface MemoryProviderResidency {
  /** True when data stays on the local machine or an operator-controlled local store. */
  readonly local: boolean
  /** Deployment region label (e.g. `cn`, `us`, `eu`); remote providers declare one. */
  readonly region?: string
}

/** Provider-side retention hints; the federation applies the stricter of host and provider horizons on recall. */
export interface MemoryProviderRetention {
  /** Maximum age in days of a returned item measured from its last update. */
  readonly maxAgeDays?: number
  /** Whether `forget` physically purges data instead of hiding it. */
  readonly purgeOnForget?: boolean
}

/** Static description of one provider registered behind the MemoryProvider seam. */
export interface MemoryProviderDescriptor {
  /** Stable provider identifier; unique inside one federation service. */
  readonly id: string
  /** Implementation kind. */
  readonly kind: MemoryProviderKind
  /** Vendor or project that owns the backing store, e.g. `agentos`, `mem0`, `retaindb`, `supermemory`. */
  readonly vendor: string
  /** Optional provider adapter version. */
  readonly version?: string
  /** Operations the provider actually implements. */
  readonly capabilities: MemoryProviderCapabilities
  /** Declared data residency used by the federation policy. */
  readonly residency: MemoryProviderResidency
  /** Optional retention hints. */
  readonly retention?: MemoryProviderRetention
  /** Conflict-resolution preference under the priority strategy; higher wins (default 0). */
  readonly priority?: number
}

/** Tenant-, user- and project-scoped memory boundary used by every provider request. */
export interface MemoryProviderScope {
  /** Tenant that owns the data; the federation rejects every other tenant. */
  readonly tenantId: string
  /** End-user owner inside the tenant. */
  readonly userId: string
  /** Project boundary inside the tenant. */
  readonly projectId: string
  /** Optional session boundary. */
  readonly sessionId?: string
  /** Optional agent boundary. */
  readonly agentId?: string
  /** Visibility class; defaults to `private`, which never reaches a remote provider unless allowed. */
  readonly visibility?: 'private' | 'shared'
  /** Shared namespace when `visibility` is `shared`. */
  readonly sharedNamespace?: string
}

/** One memory item as returned by one provider (or seen during aggregation). */
export interface MemoryProviderItem {
  /** Provider-local identifier passed back to forget and explain. */
  readonly id: string
  /** Canonical memory text. */
  readonly content: string
  /** Provider relevance score; the federation normalizes it to `[0, 1]`. */
  readonly score: number
  /** Optional confidence in `[0, 1]`. */
  readonly confidence?: number
  /** Optional importance in `[0, 1]`. */
  readonly importance?: number
  /** ISO timestamp of the last update, used for recency conflicts and retention. */
  readonly updatedAt?: string
  /** ISO expiry timestamp, or null/absent when the item never expires. */
  readonly expiresAt?: string | null
  /** Optional topic tags. */
  readonly tags?: readonly string[]
  /** Optional fact key; items sharing one fact key with different content are conflicts. */
  readonly factKey?: string
  /** Optional provider-specific provenance for explain output. */
  readonly provenance?: Readonly<Record<string, unknown>>
}

/** Recall request handed to one provider. */
export interface MemoryProviderRecallRequest {
  /** Tenant-scoped request boundary. */
  readonly scope: MemoryProviderScope
  /** Natural-language query. */
  readonly query: string
  /** Optional result limit. */
  readonly topK?: number
  /** Optional memory kind filter. */
  readonly kinds?: readonly string[]
  /** Optional tag filter (match all). */
  readonly tags?: readonly string[]
  /** Optional minimum score filter. */
  readonly minScore?: number
}

/** Recall result returned by one provider. */
export interface MemoryProviderRecallResult {
  /** Ranked memory items. */
  readonly items: readonly MemoryProviderItem[]
}

/** Remember request handed to one provider. */
export interface MemoryProviderRememberRequest {
  /** Tenant-scoped request boundary. */
  readonly scope: MemoryProviderScope
  /** Memory text to store. */
  readonly content: string
  /** Optional cognitive kind; providers that do not model kinds ignore it. */
  readonly kind?: MemoryKind
  /** Optional topic tags. */
  readonly tags?: readonly string[]
  /** Optional importance in `[0, 1]`. */
  readonly importance?: number
  /** Optional confidence in `[0, 1]`. */
  readonly confidence?: number
  /** Optional ISO expiry timestamp. */
  readonly expiresAt?: string | null
  /** Optional fact key stored alongside the memory for conflict detection. */
  readonly factKey?: string
  /** Optional flat metadata. */
  readonly metadata?: Readonly<Record<string, string | number | boolean | null>>
}

/** Outcome category of one remember call. */
export type MemoryProviderDecision = 'created' | 'merged' | 'updated' | 'duplicate' | 'rejected' | 'quarantined'

/** Remember result returned by one provider. */
export interface MemoryProviderRememberResult {
  /** Stored record id when the provider returned one. */
  readonly id: string | null
  /** Outcome category. */
  readonly decision: MemoryProviderDecision
  /** Optional machine-readable reasons. */
  readonly reasons?: readonly string[]
}

/** Forget request handed to one provider. */
export interface MemoryProviderForgetRequest {
  /** Tenant-scoped request boundary. */
  readonly scope: MemoryProviderScope
  /** Explicit record ids to forget. */
  readonly ids?: readonly string[]
  /** Optional text selector when the provider supports query-based forget. */
  readonly query?: string
  /** Human-readable reason recorded by the provider. */
  readonly reason: string
}

/** Forget result returned by one provider. */
export interface MemoryProviderForgetResult {
  /** Record ids actually forgotten. */
  readonly forgottenIds: readonly string[]
}

/** Explain request handed to one provider. */
export interface MemoryProviderExplainRequest {
  /** Tenant-scoped request boundary. */
  readonly scope: MemoryProviderScope
  /** Record id to explain. */
  readonly id: string
}

/** Provenance explanation for one stored memory. */
export interface MemoryProviderExplanation {
  /** Record id explained. */
  readonly id: string
  /** Stored content, or null when the provider only returns a stub. */
  readonly content: string | null
  /** Residency of the provider that holds the record. */
  readonly residency?: MemoryProviderResidency
  /** Retention hints of the provider that holds the record. */
  readonly retention?: MemoryProviderRetention
  /** Provider-specific provenance data (source, evidence, timestamps). */
  readonly provenance?: Readonly<Record<string, unknown>>
  /** Human-readable one-line explanation. */
  readonly summary: string
}

/** One external memory provider behind the MemoryProvider seam. */
export interface MemoryProvider {
  /** Static description of this provider. */
  readonly descriptor: MemoryProviderDescriptor
  /** Search memories inside the request scope. */
  recall(request: MemoryProviderRecallRequest): Promise<MemoryProviderRecallResult>
  /** Store one memory inside the request scope. */
  remember(request: MemoryProviderRememberRequest): Promise<MemoryProviderRememberResult>
  /** Delete memories inside the request scope. */
  forget(request: MemoryProviderForgetRequest): Promise<MemoryProviderForgetResult>
  /** Explain one stored memory's provenance, or null when it is not visible. */
  explain(request: MemoryProviderExplainRequest): Promise<MemoryProviderExplanation | null>
}

/** One provider record that contributed to a federated memory item. */
export interface FederatedMemorySource {
  /** Contributing provider id. */
  readonly providerId: string
  /** Provider-local record id. */
  readonly id: string
  /** Provider relevance score. */
  readonly score: number
}

/** One memory item after federation: deduplicated, retention-filtered and conflict-resolved. */
export interface FederatedMemoryItem {
  /** Canonical memory text. */
  readonly content: string
  /** Best provider score in `[0, 1]`. */
  readonly score: number
  /** Best confidence in `[0, 1]`. */
  readonly confidence: number
  /** Latest update timestamp among contributing sources. */
  readonly updatedAt?: string
  /** Earliest expiry among contributing sources, or null when none expire. */
  readonly expiresAt?: string | null
  /** Union of contributing tags. */
  readonly tags: readonly string[]
  /** Fact key when any contributing source declared one. */
  readonly factKey?: string
  /** Every provider record merged into this item. */
  readonly sources: readonly FederatedMemorySource[]
}

/** Conflict resolution strategy for items that share a `factKey` but disagree on content. */
export type MemoryConflictStrategy = 'priority' | 'recency' | 'confidence' | 'union'

/** One candidate variant inside a conflict record. */
export interface MemoryFederationConflictCandidate {
  /** Provider that returned the variant. */
  readonly providerId: string
  /** Provider-local record id. */
  readonly id: string
  /** Variant content. */
  readonly content: string
  /** Update timestamp when the provider reported one. */
  readonly updatedAt?: string
  /** Confidence in `[0, 1]`. */
  readonly confidence: number
}

/** One resolved or deliberately retained conflict between provider variants of the same fact. */
export interface MemoryFederationConflict {
  /** Shared fact key. */
  readonly factKey: string
  /** Strategy applied. */
  readonly strategy: MemoryConflictStrategy
  /** True when losing variants were dropped; false when `union` keeps every variant. */
  readonly resolved: boolean
  /** Winning variant. */
  readonly winner: MemoryFederationConflictCandidate
  /** Losing variants, kept for explainability whether or not they remain in the item list. */
  readonly losers: readonly MemoryFederationConflictCandidate[]
}

/** Why a provider was left out of one federated operation. */
export type MemoryFederationSkipReason = 'capability' | 'residency' | 'error' | 'timeout'

/** One provider skipped during a federated operation. */
export interface MemoryFederationSkip {
  /** Skipped provider id. */
  readonly providerId: string
  /** Skip category. */
  readonly reason: MemoryFederationSkipReason
  /** Optional diagnostic detail. */
  readonly detail?: string
}

/** Federated recall request. */
export interface MemoryFederationRecallRequest {
  /** Tenant-scoped request boundary. */
  readonly scope: MemoryProviderScope
  /** Natural-language query. */
  readonly query: string
  /** Optional per-provider result limit. */
  readonly topK?: number
  /** Optional memory kind filter forwarded to providers that understand it. */
  readonly kinds?: readonly string[]
  /** Optional tag filter forwarded to providers. */
  readonly tags?: readonly string[]
  /** Optional minimum score filter. */
  readonly minScore?: number
}

/** Federated recall result with dedupe, conflict and skip diagnostics. */
export interface MemoryFederationRecallResult {
  /** Tenant that served the request. */
  readonly tenantId: string
  /** Federated, deduplicated, retention-filtered items sorted by score. */
  readonly items: readonly FederatedMemoryItem[]
  /** Conflicts detected among fact-keyed variants. */
  readonly conflicts: readonly MemoryFederationConflict[]
  /** Providers skipped with a reason. */
  readonly skipped: readonly MemoryFederationSkip[]
  /** Raw items returned by providers before filtering. */
  readonly considered: number
  /** Raw items dropped by expiry or retention. */
  readonly dropped: number
}

/** Federated remember request. */
export interface MemoryFederationRememberRequest {
  /** Tenant-scoped request boundary. */
  readonly scope: MemoryProviderScope
  /** Memory text to store. */
  readonly content: string
  /** Optional cognitive kind. */
  readonly kind?: MemoryKind
  /** Optional topic tags. */
  readonly tags?: readonly string[]
  /** Optional importance in `[0, 1]`. */
  readonly importance?: number
  /** Optional confidence in `[0, 1]`. */
  readonly confidence?: number
  /** Optional ISO expiry timestamp. */
  readonly expiresAt?: string | null
  /** Optional fact key for later conflict detection. */
  readonly factKey?: string
  /** Optional flat metadata. */
  readonly metadata?: Readonly<Record<string, string | number | boolean | null>>
  /** Target provider id; defaults to the configured default provider. */
  readonly providerId?: string
}

/** Federated remember result. */
export interface MemoryFederationRememberResult {
  /** Provider that accepted the write. */
  readonly providerId: string
  /** Stored record id when the provider returned one. */
  readonly id: string | null
  /** Outcome category. */
  readonly decision: MemoryProviderDecision
  /** Machine-readable reasons. */
  readonly reasons: readonly string[]
}

/** Federated forget request. */
export interface MemoryFederationForgetRequest {
  /** Tenant-scoped request boundary. */
  readonly scope: MemoryProviderScope
  /** Explicit record ids to forget; when omitted and a query is present, each provider resolves ids by query. */
  readonly ids?: readonly string[]
  /** Optional text selector. */
  readonly query?: string
  /** Human-readable reason recorded by providers. */
  readonly reason: string
  /** Optional single provider id; when omitted every eligible provider is asked. */
  readonly providerId?: string
}

/** Federated forget result. */
export interface MemoryFederationForgetResult {
  /** Forgotten record ids per provider. */
  readonly byProvider: Readonly<Record<string, readonly string[]>>
  /** Total forgotten record count. */
  readonly forgottenCount: number
  /** Providers skipped with a reason. */
  readonly skipped: readonly MemoryFederationSkip[]
}

/** Federated explain request. */
export interface MemoryFederationExplainRequest {
  /** Tenant-scoped request boundary. */
  readonly scope: MemoryProviderScope
  /** Record id to explain. */
  readonly id: string
  /** Optional provider id; when omitted eligible providers are searched in registration order. */
  readonly providerId?: string
}

/** Federated explanation of one stored memory. */
export interface MemoryFederationExplanation {
  /** Whether any eligible provider could explain the record. */
  readonly found: boolean
  /** Provider that holds the record. */
  readonly providerId: string | null
  /** Record id. */
  readonly id: string | null
  /** Stored content when available. */
  readonly content: string | null
  /** Residency of the holding provider. */
  readonly residency: MemoryProviderResidency | null
  /** Retention hints of the holding provider. */
  readonly retention: MemoryProviderRetention | null
  /** Provider provenance. */
  readonly provenance: Readonly<Record<string, unknown>> | null
  /** Human-readable one-line explanation. */
  readonly summary: string
}

/** Host policy configuration of the memory federation service. */
export interface MemoryFederationConfig {
  /** Tenant this federation serves; every request scope must carry the same tenant id (default `default`). */
  tenantId?: string
  /** Provider id used by `remember` when the request names none (default `agentos`). */
  defaultProvider?: string
  /** Data directory for the built-in AgentOS memory provider (default `.scaffold/memory-federation/agentos-memory`). */
  builtinDataDir?: string
  /** Set false to skip registering the built-in AgentOS memory provider automatically (default true). */
  builtin?: boolean
  /** Allow private-scope data to reach providers whose residency is not local (default false). */
  allowRemotePrivate?: boolean
  /** Allowed residency regions for remote providers; empty or omitted allows every declared region. */
  allowedRegions?: string[]
  /** Federation-wide retention ceiling in days applied on recall in addition to each provider's limit (0 disables). */
  retentionMaxAgeDays?: number
  /** Conflict resolution strategy for items sharing a `factKey` (default `priority`). */
  conflictResolution?: MemoryConflictStrategy
  /** Provider ids ordered from highest to lowest priority under the priority strategy. */
  providerPriority?: string[]
  /** Per-provider timeout in milliseconds for recall and explain calls (default 5000). */
  providerTimeoutMs?: number
}

/** Machine-readable error codes raised by the memory federation. */
export type MemoryFederationErrorCode =
  | 'INVALID_SCOPE'
  | 'TENANT_MISMATCH'
  | 'PROVIDER_NOT_FOUND'
  | 'PROVIDER_EXISTS'
  | 'CAPABILITY_UNSUPPORTED'
  | 'RESIDENCY_DENIED'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_FAILURE'

/** Error thrown by the memory federation and its adapters. */
export class MemoryFederationError extends HarnessError {
  /** Machine-readable error code. */
  override readonly code: MemoryFederationErrorCode

  constructor(message: string, code: MemoryFederationErrorCode) {
    super(message, code)
    this.name = 'MemoryFederationError'
    this.code = code
  }
}
