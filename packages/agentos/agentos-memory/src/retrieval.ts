/**
 * Memory retrieval: access-filtered candidate scan, keyword/semantic/hybrid
 * scoring, recency/importance/trust reranking, topK and token-budget trimming,
 * access-statistics updates and LRU result caching.
 *
 * @module @deepseek-ai/dsh-agentos-memory/retrieval
 */

import { AgentOsError, canonicalJson, sha256Hex, toIso } from '@deepseek-ai/dsh-agentos-core'
import type { MemoryRetrievalCache } from './cache.ts'
import { MemoryIndexes, type MemoryIndexScore } from './indexing.ts'
import { isRecordExpired, reviseMemoryRecord } from './record.ts'
import type { MemorySecurityGuard } from './security.ts'
import type { MemoryStore } from './storage.ts'
import { estimateTokens } from './text.ts'
import type {
  MemoryAccessContext,
  MemoryPolicy,
  MemoryQuery,
  MemoryRecord,
  MemoryRetrievalHit,
  MemoryRetrievalResult,
  MemoryRetrievalSignals,
  MemoryRetrievalStrategy,
} from './types.ts'

/** Options for `MemoryRetriever`. */
export interface MemoryRetrieverOptions {
  /** Durable record store. */
  readonly store: MemoryStore
  /** Rebuildable retrieval indexes. */
  readonly indexes: MemoryIndexes
  /** Security guard. */
  readonly security: MemorySecurityGuard
  /** Memory policy. */
  readonly policy: MemoryPolicy
  /** Clock function. */
  readonly now: () => number
  /** Retrieval result cache. */
  readonly cache: MemoryRetrievalCache
}

function recencyScore(updatedAt: string, nowMs: number, halfLifeMs: number): number {
  const parsed = Date.parse(updatedAt)
  if (!Number.isFinite(parsed)) return 0
  const ageMs = Math.max(0, nowMs - parsed)
  return Math.pow(0.5, ageMs / halfLifeMs)
}

const RETRIEVAL_STRATEGIES: readonly MemoryRetrievalStrategy[] = ['keyword', 'semantic', 'hybrid']

function validateStrategy(value: MemoryRetrievalStrategy | undefined): MemoryRetrievalStrategy {
  if (value === undefined) return 'hybrid'
  if (RETRIEVAL_STRATEGIES.includes(value)) return value
  throw new AgentOsError('AGENTOS_MEMORY_INVALID', `未知记忆检索策略：${value}`)
}

function normalizeCacheQuery(
  query: MemoryQuery,
  topK: number,
  tokenBudget: number,
  minScore: number,
  strategy: MemoryRetrievalStrategy,
): Record<string, unknown> {
  return {
    scope: {
      userId: query.scope.userId,
      projectId: query.scope.projectId,
      sessionId: query.scope.sessionId ?? null,
      visibility: query.scope.visibility,
      sharedNamespace: query.scope.sharedNamespace ?? null,
    },
    text: query.text,
    kinds: query.kinds ?? null,
    retentions: query.retentions ?? null,
    tags: query.tags ?? null,
    tiers: query.tiers ?? null,
    visibility: query.visibility ?? 'all',
    sharedNamespace: query.sharedNamespace ?? null,
    strategy,
    topK,
    tokenBudget,
    minScore,
    includeArchived: query.includeArchived ?? false,
    includeExpired: query.includeExpired ?? false,
    includeUnverified: query.includeUnverified ?? true,
  }
}

/**
 * Layered retrieval service over stored records and rebuildable indexes.
 */
export class MemoryRetriever {
  private readonly store: MemoryStore
  private readonly indexes: MemoryIndexes
  private readonly security: MemorySecurityGuard
  private readonly policy: MemoryPolicy
  private readonly now: () => number
  private readonly cache: MemoryRetrievalCache

  /**
   * @param options - store, indexes, security, audit, policy, clock and cache.
   */
  constructor(options: MemoryRetrieverOptions) {
    this.store = options.store
    this.indexes = options.indexes
    this.security = options.security
    this.policy = options.policy
    this.now = options.now
    this.cache = options.cache
  }

  private matchesFilters(
    record: MemoryRecord,
    query: MemoryQuery,
    nowMs: number,
    access: MemoryAccessContext,
  ): 'keep' | 'filtered' | 'skip' {
    if (record.status !== 'active' && record.status !== 'archived') return 'filtered'
    if (record.status === 'archived' && query.includeArchived !== true) return 'filtered'
    if (!this.security.canRead(record, access)) return 'filtered'
    const visibility = query.visibility ?? 'all'
    if (visibility === 'private' && record.visibility !== 'private') return 'filtered'
    if (visibility === 'shared' && record.visibility !== 'shared') return 'filtered'
    if (query.sharedNamespace !== undefined && record.scope.sharedNamespace !== query.sharedNamespace) return 'filtered'
    if (query.includeExpired !== true && isRecordExpired(record, nowMs)) return 'filtered'
    if (query.includeUnverified === false && !record.verified) return 'filtered'
    if (query.kinds !== undefined && !query.kinds.includes(record.kind)) return 'skip'
    if (query.retentions !== undefined && !query.retentions.includes(record.retention)) return 'skip'
    if (query.tiers !== undefined && !query.tiers.includes(record.tier)) return 'skip'
    if (query.tags !== undefined) {
      const wanted = query.tags.map(tag => tag.toLowerCase())
      if (!wanted.every(tag => record.tags.includes(tag))) return 'skip'
    }
    return 'keep'
  }

  private touch(record: MemoryRecord, nowIso: string): MemoryRecord {
    const touched = reviseMemoryRecord(record, {
      lastAccessedAt: nowIso,
      accessCount: record.accessCount + 1,
    }, nowIso)
    this.store.save(touched, 'access', { archive: false })
    return touched
  }

  private applyAccess(hits: readonly MemoryRetrievalHit[], nowIso: string): MemoryRetrievalHit[] {
    return hits.map((hit) => {
      const current = this.store.get(hit.memory.id)
      if (current === undefined || current.status !== 'active') return hit
      return { ...hit, memory: this.touch(current, nowIso) }
    })
  }

  /**
   * Retrieve ranked memories within topK and token budget for an authorized caller.
   * @param query - retrieval request.
   * @param access - caller identity.
   * @returns ranked hits with score breakdown and cache flag.
   */
  retrieve(query: MemoryQuery, access: MemoryAccessContext): MemoryRetrievalResult {
    const authorized = this.security.authorizeScope(query.scope, access)
    this.security.assertSharedGrant(authorized.scope, authorized.access)
    if (typeof query.text !== 'string') {
      throw new AgentOsError('AGENTOS_MEMORY_INVALID', '检索文本必须为字符串')
    }
    if (query.sharedNamespace !== undefined && !(authorized.access.sharedNamespaces ?? []).includes(query.sharedNamespace)) {
      throw new AgentOsError('AGENTOS_MEMORY_SCOPE_DENIED', '缺少共享记忆命名空间读取授权', { namespace: query.sharedNamespace })
    }
    const strategy = validateStrategy(query.strategy)
    const topK = query.topK ?? this.policy.defaultTopK
    if (!Number.isInteger(topK) || topK < 1 || topK > this.policy.maxTopK) {
      throw new AgentOsError('AGENTOS_MEMORY_INVALID', 'topK 超出允许范围', { topK, maxTopK: this.policy.maxTopK })
    }
    const tokenBudget = query.tokenBudget ?? this.policy.defaultRetrievalTokenBudget
    if (!Number.isInteger(tokenBudget) || tokenBudget < 1) {
      throw new AgentOsError('AGENTOS_MEMORY_INVALID', '检索 tokenBudget 必须为正整数', { tokenBudget })
    }
    const minScore = query.minScore ?? this.policy.minRetrievalScore
    if (!Number.isFinite(minScore) || minScore < 0 || minScore > 1) {
      throw new AgentOsError('AGENTOS_MEMORY_INVALID', 'minScore 超出范围 [0, 1]', { minScore })
    }
    const accessKey = {
      userId: authorized.access.userId,
      projectId: authorized.access.projectId,
      sessionId: authorized.access.sessionId ?? null,
      sharedNamespaces: [...(authorized.access.sharedNamespaces ?? [])].sort(),
    }
    const cacheKey = sha256Hex(canonicalJson({
      query: normalizeCacheQuery({ ...query, scope: authorized.scope }, topK, tokenBudget, minScore, strategy),
      access: accessKey,
      generation: this.indexes.status.generation,
    }))
    const cached = this.cache.get(cacheKey)
    if (cached !== null) {
      const refreshedHits: MemoryRetrievalHit[] = []
      for (const hit of cached.hits) {
        const current = this.store.get(hit.memory.id)
        if (current === undefined) continue
        if (current.status !== 'active' && current.status !== 'archived') continue
        refreshedHits.push({ ...hit, memory: current })
      }
      const refreshed: MemoryRetrievalResult = { ...cached, hits: refreshedHits, cacheHit: true }
      if (query.recordAccess !== false) {
        return { ...refreshed, hits: this.applyAccess(refreshedHits, toIso(this.now())) }
      }
      return refreshed
    }

    const nowMs = this.now()
    const nowIso = toIso(nowMs)
    const allRecords = this.store.listAll()
    const scanned = allRecords.length
    let filtered = 0
    const candidates: MemoryRecord[] = []
    for (const record of allRecords) {
      const verdict = this.matchesFilters(record, query, nowMs, authorized.access)
      if (verdict === 'filtered') filtered += 1
      else if (verdict === 'keep') candidates.push(record)
    }
    const indexScores: Map<string, MemoryIndexScore> = query.text.trim().length > 0
      ? this.indexes.search(query.text, strategy)
      : new Map<string, MemoryIndexScore>()
    const queryHasText = query.text.trim().length > 0
    const scored: MemoryRetrievalHit[] = []
    for (const record of candidates) {
      const component = indexScores.get(record.id)
      const keyword = component?.keyword ?? 0
      const semantic = component?.semantic ?? 0
      const graph = component?.graph ?? 0
      const relevance = component === undefined
        ? 0
        : MemoryIndexes.combine(component, strategy, this.policy.retrievalWeights)
      if (queryHasText && relevance <= 0) continue
      const signals: MemoryRetrievalSignals = {
        keyword,
        semantic,
        graph,
        recency: recencyScore(record.updatedAt, nowMs, this.policy.recencyHalfLifeMs),
        importance: record.importance,
        trust: record.verified ? 1 : 0.35,
      }
      const score = Math.min(1,
        relevance * 0.68
        + signals.recency * 0.09
        + signals.importance * 0.14
        + signals.trust * 0.09)
      if (score < minScore) continue
      scored.push({
        memory: record,
        score,
        signals,
        matchedTerms: component?.matchedTerms ?? [],
      })
    }
    scored.sort((left, right) => right.score - left.score
      || right.memory.updatedAt.localeCompare(left.memory.updatedAt)
      || left.memory.id.localeCompare(right.memory.id))
    const hits: MemoryRetrievalHit[] = []
    let tokenEstimate = 0
    for (const hit of scored) {
      if (hits.length >= topK) break
      const hitTokens = estimateTokens(`${hit.memory.content} ${hit.memory.summary ?? ''}`.trim())
      if (tokenEstimate + hitTokens > tokenBudget) continue
      hits.push(hit)
      tokenEstimate += hitTokens
      if (tokenEstimate >= tokenBudget) break
    }
    const result: MemoryRetrievalResult = {
      strategy,
      hits,
      scanned,
      filtered,
      tokenEstimate,
      cacheHit: false,
    }
    this.cache.set(cacheKey, result)
    if (query.recordAccess !== false) {
      return { ...result, hits: this.applyAccess(hits, nowIso) }
    }
    return result
  }
}
