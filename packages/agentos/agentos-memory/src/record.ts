/**
 * Memory record construction, content digests and revision helpers shared by
 * the write pipeline, management operations and storage verification.
 *
 * @module @deepseek-ai/dsh-agentos-memory/record
 */

import { canonicalJson, randomId, sha256Hex, toIso } from '@deepseek-ai/dsh-agentos-core'
import { clamp01, uniqueStrings } from './text.ts'
import type {
  MemoryCandidate,
  MemoryEvidence,
  MemoryPolicy,
  MemoryRecord,
  MemoryRelation,
  MemoryScope,
  MemorySource,
  MemoryStatus,
  MemoryTier,
} from './types.ts'

/**
 * Fields that mutate a stored record while preserving its identity and creation time.
 */
export type MemoryRecordPatch = Partial<Omit<MemoryRecord, 'id' | 'namespace' | 'createdAt' | 'contentDigest'>>

/**
 * Compute the integrity digest over content and source-attribution fields.
 *
 * Access statistics, tier, status, deletion and supersession links are excluded
 * so read/touch operations do not invalidate content verification.
 * @param record - record or record fields carrying an id.
 * @returns lowercase hex SHA-256 digest.
 */
export function computeContentDigest(record: Omit<MemoryRecord, 'contentDigest'>): string {
  return sha256Hex(canonicalJson({
    id: record.id,
    content: record.content,
    summary: record.summary,
    retention: record.retention,
    kind: record.kind,
    representation: record.representation,
    visibility: record.visibility,
    scope: {
      userId: record.scope.userId,
      projectId: record.scope.projectId,
      sessionId: record.scope.sessionId ?? null,
      visibility: record.scope.visibility,
      sharedNamespace: record.scope.sharedNamespace ?? null,
    },
    source: record.source,
    tags: record.tags,
    entities: record.entities,
    relations: record.relations,
    evidence: record.evidence,
    importance: record.importance,
    confidence: record.confidence,
    verified: record.verified,
    expiresAt: record.expiresAt,
    supersedes: record.supersedes,
    metadata: record.metadata,
  }))
}

/**
 * Resolve the default expiry timestamp for a retention class.
 * @param retention - memory retention class.
 * @param nowMs - current epoch milliseconds.
 * @param policy - memory policy.
 * @param explicit - optional caller-specified expiry (`null` uses the policy default).
 * @returns ISO expiry timestamp or null when the memory does not expire.
 */
export function resolveExpiry(
  retention: 'short_term' | 'long_term',
  nowMs: number,
  policy: MemoryPolicy,
  explicit: string | null | undefined,
): string | null {
  if (explicit !== undefined && explicit !== null) {
    const parsed = Date.parse(explicit)
    if (!Number.isFinite(parsed)) return null
    return toIso(parsed)
  }
  if (retention === 'short_term') return toIso(nowMs + policy.shortTermTtlMs)
  if (policy.longTermTtlMs === null) return null
  return toIso(nowMs + policy.longTermTtlMs)
}

/**
 * Input for creating a new record from a sanitized candidate.
 */
export interface CreateRecordInput {
  /** Sanitized candidate fields. */
  readonly candidate: MemoryCandidate
  /** Precomputed namespace key. */
  readonly namespace: string
  /** Effective policy. */
  readonly policy: MemoryPolicy
  /** Clock function returning epoch milliseconds. */
  readonly now: () => number
  /** Explicit tier override. */
  readonly tier?: MemoryTier
  /** Explicit logical version for superseding updates; defaults to 1. */
  readonly version?: number
  /** Explicit superseded record ids; defaults to empty. */
  readonly supersedes?: readonly string[]
  /** Explicit effective timestamp; defaults to `now`. */
  readonly effectiveAt?: string
}

/**
 * Build a fresh active memory record.
 * @param input - sanitized candidate and clock.
 * @returns frozen record with computed content digest and default expiry/tier.
 */
export function createMemoryRecord(input: CreateRecordInput): MemoryRecord {
  const nowMs = input.now()
  const nowIso = toIso(nowMs)
  const candidate = input.candidate
  const scope: MemoryScope = {
    userId: candidate.scope.userId,
    projectId: candidate.scope.projectId,
    ...(candidate.scope.sessionId !== undefined ? { sessionId: candidate.scope.sessionId } : {}),
    ...(candidate.scope.agentId !== undefined ? { agentId: candidate.scope.agentId } : {}),
    visibility: candidate.scope.visibility,
    ...(candidate.scope.sharedNamespace !== undefined ? { sharedNamespace: candidate.scope.sharedNamespace } : {}),
  }
  const source: MemorySource = {
    type: candidate.source.type,
    ...(candidate.source.ref !== undefined ? { ref: candidate.source.ref } : {}),
    trust: candidate.source.trust,
    verified: candidate.source.verified,
  }
  const evidence: MemoryEvidence[] = candidate.evidence.map(item => ({ ...item }))
  const relations: MemoryRelation[] = (candidate.relations ?? []).map(item => ({ ...item }))
  const base: Omit<MemoryRecord, 'contentDigest'> = {
    id: randomId('mem'),
    namespace: input.namespace,
    scope,
    content: candidate.content,
    summary: candidate.summary ?? null,
    retention: candidate.retention,
    kind: candidate.kind,
    representation: candidate.representation ?? 'explicit',
    tier: input.tier ?? 'hot',
    status: 'active',
    visibility: scope.visibility,
    source,
    tags: uniqueStrings(candidate.tags),
    entities: uniqueStrings(candidate.entities ?? []),
    relations,
    evidence,
    importance: clamp01(candidate.importance),
    confidence: clamp01(candidate.confidence),
    verified: candidate.source.trust === 'trusted' && candidate.source.verified,
    version: input.version ?? 1,
    revision: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
    effectiveAt: input.effectiveAt ?? nowIso,
    expiresAt: resolveExpiry(candidate.retention, nowMs, input.policy, candidate.expiresAt),
    lastAccessedAt: null,
    accessCount: 0,
    supersedes: input.supersedes ?? [],
    supersededBy: null,
    quarantineReason: null,
    deletion: null,
    metadata: { ...(candidate.metadata ?? {}) },
  }
  return Object.freeze({ ...base, contentDigest: computeContentDigest(base) })
}

/**
 * Apply a patch to a record, bumping revision and updating `updatedAt`.
 * @param existing - current record.
 * @param patch - fields to replace.
 * @param nowIso - ISO timestamp of the revision.
 * @returns new frozen record revision.
 */
export function reviseMemoryRecord(existing: MemoryRecord, patch: MemoryRecordPatch, nowIso: string): MemoryRecord {
  const merged: Omit<MemoryRecord, 'contentDigest'> = {
    id: existing.id,
    namespace: existing.namespace,
    scope: patch.scope ?? existing.scope,
    content: patch.content ?? existing.content,
    summary: patch.summary === undefined ? existing.summary : patch.summary,
    retention: patch.retention ?? existing.retention,
    kind: patch.kind ?? existing.kind,
    representation: patch.representation ?? existing.representation,
    tier: patch.tier ?? existing.tier,
    status: patch.status ?? existing.status,
    visibility: patch.visibility ?? existing.visibility,
    source: patch.source ?? existing.source,
    tags: patch.tags === undefined ? existing.tags : uniqueStrings(patch.tags),
    entities: patch.entities === undefined ? existing.entities : uniqueStrings(patch.entities),
    relations: patch.relations ?? existing.relations,
    evidence: patch.evidence === undefined ? existing.evidence : patch.evidence.map(item => ({ ...item })),
    importance: patch.importance === undefined ? existing.importance : clamp01(patch.importance),
    confidence: patch.confidence === undefined ? existing.confidence : clamp01(patch.confidence),
    verified: patch.verified ?? existing.verified,
    version: patch.version ?? existing.version,
    revision: patch.revision ?? existing.revision + 1,
    createdAt: existing.createdAt,
    updatedAt: patch.updatedAt ?? nowIso,
    effectiveAt: patch.effectiveAt ?? existing.effectiveAt,
    expiresAt: patch.expiresAt === undefined ? existing.expiresAt : patch.expiresAt,
    lastAccessedAt: patch.lastAccessedAt === undefined ? existing.lastAccessedAt : patch.lastAccessedAt,
    accessCount: patch.accessCount ?? existing.accessCount,
    supersedes: patch.supersedes === undefined ? existing.supersedes : uniqueStrings(patch.supersedes),
    supersededBy: patch.supersededBy === undefined ? existing.supersededBy : patch.supersededBy,
    quarantineReason: patch.quarantineReason === undefined ? existing.quarantineReason : patch.quarantineReason,
    deletion: patch.deletion === undefined ? existing.deletion : patch.deletion,
    metadata: patch.metadata === undefined ? existing.metadata : { ...patch.metadata },
  }
  return Object.freeze({ ...merged, contentDigest: computeContentDigest(merged) })
}

/**
 * Test whether a record has reached its expiry timestamp.
 * @param record - stored record.
 * @param nowMs - current epoch milliseconds.
 * @returns true when the record is expired.
 */
export function isRecordExpired(record: MemoryRecord, nowMs: number): boolean {
  if (record.expiresAt === null) return false
  const expiresAtMs = Date.parse(record.expiresAt)
  if (!Number.isFinite(expiresAtMs)) return true
  return expiresAtMs <= nowMs
}

/**
 * Test whether a record status participates in retrieval/indexing.
 * @param status - record status.
 * @returns true for active and archived records.
 */
export function isIndexableStatus(status: MemoryStatus): boolean {
  return status === 'active' || status === 'archived'
}
