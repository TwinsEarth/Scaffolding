/**
 * Memory lifecycle management: versioned updates, evidence-preserving
 * compression, consolidation into stable knowledge/skills, TTL/capacity/LRU
 * forgetting with logical delete/restore and physical purge, promotion and
 * hot/warm/cold tier rebalancing.
 *
 * @module @deepseek-ai/dsh-agentos-memory/management
 */

import { AgentOsError, toIso, type AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import type { MemoryRetrievalCache } from './cache.ts'
import { extractEntities, extractRelations } from './extract.ts'
import type { MemoryIndexes } from './indexing.ts'
import { createMemoryRecord, isRecordExpired, resolveExpiry, reviseMemoryRecord } from './record.ts'
import type { MemorySecurityGuard } from './security.ts'
import type { MemoryStore } from './storage.ts'
import { clamp01, normalizeWhitespace, splitSentences, textSimilarity, truncateToChars, uniqueStrings } from './text.ts'
import type {
  MemoryAccessContext,
  MemoryCandidate,
  MemoryConsolidationResult,
  MemoryEvidence,
  MemoryForgetRequest,
  MemoryForgetResult,
  MemoryKind,
  MemoryPolicy,
  MemoryRecord,
  MemoryRelation,
  MemoryStatus,
  MemoryUpdateInput,
} from './types.ts'

/** Options for `MemoryManager`. */
export interface MemoryManagerOptions {
  /** Durable record store. */
  readonly store: MemoryStore
  /** Rebuildable retrieval indexes. */
  readonly indexes: MemoryIndexes
  /** Security guard. */
  readonly security: MemorySecurityGuard
  /** Optional shared audit ledger. */
  readonly audit: AuditLedger | undefined
  /** Memory policy. */
  readonly policy: MemoryPolicy
  /** Clock function. */
  readonly now: () => number
  /** Retrieval cache invalidated by mutations. */
  readonly cache: MemoryRetrievalCache
}

/** Optional concurrency guard for an update or compression. */
export interface MemoryMutateOptions {
  /** Require the stored record to carry this exact revision. */
  readonly expectedRevision?: number
}

/** Options for compressing one memory record. */
export interface MemoryCompressOptions extends MemoryMutateOptions {
  /** Target character count; defaults to policy `compressTargetChars`. */
  readonly targetChars?: number
}

/** Options for consolidating similar long-term memories. */
export interface MemoryConsolidateOptions {
  /** Restrict consolidation to one cognitive kind. */
  readonly kind?: MemoryKind
  /** Similarity threshold in `[0, 1]`; defaults to policy `consolidateThreshold`. */
  readonly similarityThreshold?: number
  /** Explicit namespace key; defaults to the namespace derived from scope. */
  readonly namespace?: string
}

function mergeRelations(left: readonly MemoryRelation[], right: readonly MemoryRelation[]): MemoryRelation[] {
  const seen = new Set<string>()
  const out: MemoryRelation[] = []
  for (const relation of [...left, ...right]) {
    const key = `${relation.subject}|${relation.predicate}|${relation.object}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(relation)
  }
  return out
}

function mergeEvidence(left: readonly MemoryEvidence[], right: readonly MemoryEvidence[]): MemoryEvidence[] {
  const seen = new Set<string>()
  const out: MemoryEvidence[] = []
  for (const item of [...left, ...right]) {
    const key = `${item.type}|${item.ref ?? ''}|${item.digest ?? ''}|${item.id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

function scoreSentence(sentence: string): number {
  let score = Math.min(sentence.length, 120) / 120
  if (/\d/u.test(sentence)) score += 0.35
  if (/[A-Za-z]{3,}/u.test(sentence)) score += 0.2
  if (/\b(?:must|never|always|prefer|default|rule|workflow|step)\b|必须|禁止|偏好|默认|规则|流程|步骤/u.test(sentence)) score += 0.4
  return score
}

/**
 * Deterministically compress text to a target character count while keeping the
 * opening sentence and highest-signal sentences in original order.
 * @param text - source text.
 * @param targetChars - positive target length.
 * @returns compressed text no longer than the target when possible.
 */
export function compressMemoryText(text: string, targetChars: number): string {
  const normalized = normalizeWhitespace(text)
  if (normalized.length <= targetChars) return normalized
  const sentences = splitSentences(text)
  if (sentences.length <= 1) return truncateToChars(normalized, targetChars)
  const ranked = sentences.map((sentence, index) => ({
    sentence: normalizeWhitespace(sentence),
    index,
    score: scoreSentence(sentence) + (index === 0 ? 1 : 0),
  })).sort((left, right) => right.score - left.score || left.index - right.index)
  const chosen: typeof ranked = []
  let used = 0
  for (const item of ranked) {
    const extra = item.sentence.length + (chosen.length > 0 ? 1 : 0)
    if (used + extra > targetChars && chosen.length > 0) continue
    chosen.push(item)
    used += extra
    if (used >= targetChars) break
  }
  chosen.sort((left, right) => left.index - right.index)
  const joined = chosen.map(item => item.sentence).join('；')
  if (joined.length <= targetChars) return joined
  return truncateToChars(joined, targetChars)
}

function lastAccessMs(record: MemoryRecord): number {
  if (record.lastAccessedAt === null) return 0
  const parsed = Date.parse(record.lastAccessedAt)
  return Number.isFinite(parsed) ? parsed : 0
}

function evictionOrder(records: readonly MemoryRecord[], strategy: 'importance' | 'lru' | 'ttl'): MemoryRecord[] {
  const sorted = [...records]
  sorted.sort((left, right) => {
    if (strategy === 'importance' && left.importance !== right.importance) return left.importance - right.importance
    if (strategy === 'ttl') {
      const leftExpiry = left.expiresAt === null ? Number.POSITIVE_INFINITY : Date.parse(left.expiresAt)
      const rightExpiry = right.expiresAt === null ? Number.POSITIVE_INFINITY : Date.parse(right.expiresAt)
      if (leftExpiry !== rightExpiry) return leftExpiry - rightExpiry
    }
    const leftAccess = lastAccessMs(left)
    const rightAccess = lastAccessMs(right)
    if (leftAccess !== rightAccess) return leftAccess - rightAccess
    if (left.importance !== right.importance) return left.importance - right.importance
    if (left.updatedAt !== right.updatedAt) return left.updatedAt.localeCompare(right.updatedAt)
    return left.id.localeCompare(right.id)
  })
  return sorted
}

/**
 * Lifecycle manager operating on stored records, indexes and cache.
 */
export class MemoryManager {
  private readonly store: MemoryStore
  private readonly indexes: MemoryIndexes
  private readonly security: MemorySecurityGuard
  private readonly audit: AuditLedger | undefined
  private readonly policy: MemoryPolicy
  private readonly now: () => number
  private readonly cache: MemoryRetrievalCache

  /**
   * @param options - store, indexes, security, audit, policy, clock and cache.
   */
  constructor(options: MemoryManagerOptions) {
    this.store = options.store
    this.indexes = options.indexes
    this.security = options.security
    this.audit = options.audit
    this.policy = options.policy
    this.now = options.now
    this.cache = options.cache
  }

  private recordAudit(kind: string, payload: Record<string, unknown>): void {
    this.audit?.append(kind, payload, 'host', this.now())
  }

  private authorizeScope(scope: MemoryRecord['scope'], access: MemoryAccessContext): MemoryAccessContext {
    const authorized = this.security.authorizeScope(scope, access)
    this.security.assertSharedGrant(authorized.scope, authorized.access)
    return authorized.access
  }

  private loadRecord(id: string, access: MemoryAccessContext): { record: MemoryRecord; access: MemoryAccessContext } {
    const record = this.store.get(id)
    if (record === undefined) {
      throw new AgentOsError('AGENTOS_MEMORY_NOT_FOUND', '记忆不存在', { recordId: id })
    }
    const normalizedAccess = this.authorizeScope(record.scope, access)
    this.security.assertWritable(record, normalizedAccess)
    return { record, access: normalizedAccess }
  }

  private assertExpectedRevision(record: MemoryRecord, options: MemoryMutateOptions): void {
    if (options.expectedRevision !== undefined && record.revision !== options.expectedRevision) {
      throw new AgentOsError('AGENTOS_MEMORY_VERSION_CONFLICT', '记忆 revision 冲突', {
        recordId: record.id,
        expectedRevision: options.expectedRevision,
        actualRevision: record.revision,
      })
    }
  }

  /**
   * Supersede a record with a new version while preserving source, evidence and effective time.
   * @param id - record id.
   * @param input - fields to replace.
   * @param access - caller identity.
   * @param options - optional revision guard.
   * @returns the new active record.
   */
  update(id: string, input: MemoryUpdateInput, access: MemoryAccessContext, options: MemoryMutateOptions = {}): MemoryRecord {
    const loaded = this.loadRecord(id, access)
    const record = loaded.record
    this.assertExpectedRevision(record, options)
    if (record.status !== 'active' && record.status !== 'archived') {
      throw new AgentOsError('AGENTOS_MEMORY_INVALID', '仅活动或归档记忆可更新', { recordId: id, status: record.status })
    }
    const nowMs = this.now()
    const nowIso = toIso(nowMs)
    const content = input.content === undefined ? record.content : this.security.sanitizeText(input.content, this.policy.maxContentChars)
    if (content.length === 0) throw new AgentOsError('AGENTOS_MEMORY_CONTENT_REJECTED', '更新内容不能为空', { recordId: id })
    const contamination = this.security.detectContamination(content)
    if (contamination.length > 0) {
      throw new AgentOsError('AGENTOS_MEMORY_CONTENT_REJECTED', '更新内容被安全策略拒绝', { recordId: id, reasons: contamination })
    }
    const kind = input.kind ?? record.kind
    const retention = input.retention ?? record.retention
    let summary = record.summary
    if (input.summary !== undefined) {
      if (input.summary === null) summary = null
      else {
        const sanitizedSummary = this.security.sanitizeText(input.summary, this.policy.maxContentChars)
        summary = sanitizedSummary.length > 0 ? sanitizedSummary : null
      }
    }
    let expiresAt = record.expiresAt
    if (input.expiresAt !== undefined) {
      expiresAt = input.expiresAt === null
        ? resolveExpiry(retention, nowMs, this.policy, null)
        : resolveExpiry(retention, nowMs, this.policy, input.expiresAt)
    }
    const relations = input.content === undefined ? record.relations : extractRelations(content)
    const entities = input.content === undefined ? record.entities : extractEntities(content, relations)
    const extraEvidence = (input.evidence ?? []).map(item => this.security.sanitizeEvidence(item))
    const evidence = mergeEvidence(record.evidence, extraEvidence)
    const candidate: MemoryCandidate = {
      scope: record.scope,
      content,
      summary,
      kind,
      retention,
      representation: 'explicit',
      source: { ...record.source, verified: record.verified },
      importance: input.importance ?? record.importance,
      confidence: input.confidence ?? record.confidence,
      tags: input.tags ?? record.tags,
      entities,
      relations,
      evidence,
      expiresAt,
      metadata: {
        ...record.metadata,
        updatedFrom: record.id,
        updateReason: input.reason ?? 'update',
      },
    }
    const created = createMemoryRecord({
      candidate,
      namespace: record.namespace,
      policy: this.policy,
      now: this.now,
      tier: record.tier,
      version: record.version + 1,
      supersedes: [record.id],
      effectiveAt: nowIso,
    })
    const superseded = reviseMemoryRecord(record, {
      status: 'superseded',
      supersededBy: created.id,
    }, nowIso)
    this.store.saveMany([superseded, created], 'update')
    this.indexes.remove(superseded.id)
    this.indexes.upsert(created)
    this.cache.clear()
    this.recordAudit('memory.update', {
      previousId: record.id,
      newId: created.id,
      version: created.version,
      reason: input.reason ?? 'update',
    })
    return created
  }

  /**
   * Compress a record's content and summary while preserving evidence references
   * and the archived raw version.
   * @param id - record id.
   * @param access - caller identity.
   * @param options - target length and revision guard.
   * @returns compressed record revision.
   */
  compress(id: string, access: MemoryAccessContext, options: MemoryCompressOptions = {}): MemoryRecord {
    const loaded = this.loadRecord(id, access)
    const record = loaded.record
    this.assertExpectedRevision(record, options)
    if (record.status !== 'active' && record.status !== 'archived') {
      throw new AgentOsError('AGENTOS_MEMORY_INVALID', '仅活动或归档记忆可压缩', { recordId: id, status: record.status })
    }
    if (record.content.length < this.policy.compressMinChars) {
      throw new AgentOsError('AGENTOS_MEMORY_INVALID', '记忆内容过短，无需压缩', {
        recordId: id,
        length: record.content.length,
        minimum: this.policy.compressMinChars,
      })
    }
    const targetChars = options.targetChars ?? this.policy.compressTargetChars
    if (!Number.isInteger(targetChars) || targetChars < 20 || targetChars >= record.content.length) {
      throw new AgentOsError('AGENTOS_MEMORY_INVALID', '压缩目标长度非法', { targetChars, contentLength: record.content.length })
    }
    const nowIso = toIso(this.now())
    const compressed = compressMemoryText(record.content, targetChars)
    const memoryEvidence: MemoryEvidence = {
      id: `ev_compress_${record.id}`,
      type: 'memory',
      ref: record.id,
      excerpt: truncateToChars(this.security.sanitizeText(record.content), this.policy.maxEvidenceExcerptChars),
      digest: record.contentDigest,
      observedAt: nowIso,
    }
    const revised = reviseMemoryRecord(record, {
      content: compressed,
      summary: compressed,
      version: record.version + 1,
      evidence: mergeEvidence(record.evidence, [memoryEvidence]),
      metadata: {
        ...record.metadata,
        compressed: true,
        originalLength: record.content.length,
        originalDigest: record.contentDigest,
      },
    }, nowIso)
    this.store.save(revised, 'compress')
    this.indexes.upsert(revised)
    this.cache.clear()
    this.recordAudit('memory.compress', {
      recordId: id,
      originalLength: record.content.length,
      compressedLength: compressed.length,
      evidenceCount: revised.evidence.length,
    })
    return revised
  }

  /**
   * Consolidate similar verified long-term records into stable knowledge or workflow records.
   * @param scope - tenant scope.
   * @param access - caller identity.
   * @param options - optional kind filter, threshold and namespace override.
   * @returns consolidated records and superseded ids.
   */
  consolidate(scope: MemoryRecord['scope'], access: MemoryAccessContext, options: MemoryConsolidateOptions = {}): MemoryConsolidationResult {
    const authorized = this.security.authorizeScope(scope, access)
    this.security.assertSharedGrant(authorized.scope, authorized.access)
    const namespace = options.namespace ?? this.security.namespaceOf(authorized.scope)
    const authorizedAccess = authorized.access
    const threshold = options.similarityThreshold ?? this.policy.consolidateThreshold
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      throw new AgentOsError('AGENTOS_MEMORY_INVALID', 'consolidate 相似度阈值非法', { threshold })
    }
    const records = this.store.listByNamespace(namespace)
      .filter(record => (record.status === 'active' || record.status === 'archived')
        && record.verified
        && record.retention === 'long_term'
        && this.security.canWrite(record, authorizedAccess)
        && (options.kind === undefined || record.kind === options.kind))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))
    const used = new Set<string>()
    const consolidated: MemoryRecord[] = []
    const supersededIds: string[] = []
    const nowIso = toIso(this.now())
    for (const representative of records) {
      if (used.has(representative.id)) continue
      const cluster: MemoryRecord[] = [representative]
      used.add(representative.id)
      for (const candidate of records) {
        if (used.has(candidate.id) || candidate.kind !== representative.kind) continue
        if (textSimilarity(representative.content, candidate.content) >= threshold) {
          cluster.push(candidate)
          used.add(candidate.id)
        }
      }
      if (cluster.length < 2) continue
      const contents = uniqueStrings(cluster.map(record => record.content)).sort()
      const prefix = representative.kind === 'procedural' ? 'Workflow summary: ' : 'Knowledge summary: '
      const content = this.security.sanitizeText(`${prefix}${contents.join('；')}`, this.policy.maxContentChars)
      let tags: string[] = []
      let entities: string[] = []
      let relations: MemoryRelation[] = []
      let evidence: MemoryEvidence[] = []
      let importance = 0
      let confidenceTotal = 0
      let version = 1
      for (const record of cluster) {
        tags = uniqueStrings([...tags, ...record.tags])
        entities = uniqueStrings([...entities, ...record.entities])
        relations = mergeRelations(relations, record.relations)
        evidence = mergeEvidence(evidence, record.evidence)
        importance = Math.max(importance, record.importance)
        confidenceTotal += record.confidence
        version = Math.max(version, record.version + 1)
      }
      const candidate: MemoryCandidate = {
        scope: authorized.scope,
        content,
        summary: null,
        kind: representative.kind,
        retention: 'long_term',
        representation: 'explicit',
        source: { type: 'reflection', trust: 'trusted', verified: true },
        importance,
        confidence: clamp01(confidenceTotal / cluster.length),
        tags,
        entities,
        relations,
        evidence,
        expiresAt: null,
        metadata: {
          consolidatedCount: cluster.length,
          consolidatedFrom: cluster.map(record => record.id).join(','),
        },
      }
      const created = createMemoryRecord({
        candidate,
        namespace,
        policy: this.policy,
        now: this.now,
        tier: 'warm',
        version,
        supersedes: cluster.map(record => record.id),
        effectiveAt: nowIso,
      })
      const supersededRecords = cluster.map(record => reviseMemoryRecord(record, {
        status: 'superseded',
        supersededBy: created.id,
      }, nowIso))
      this.store.saveMany([...supersededRecords, created], 'consolidate')
      for (const oldRecord of supersededRecords) {
        this.indexes.remove(oldRecord.id)
        supersededIds.push(oldRecord.id)
      }
      this.indexes.upsert(created)
      consolidated.push(created)
      this.recordAudit('memory.consolidate', {
        newId: created.id,
        supersededIds: cluster.map(record => record.id),
        kind: created.kind,
        count: cluster.length,
      })
    }
    if (consolidated.length > 0) this.cache.clear()
    return { consolidated, supersededIds }
  }

  /**
   * Forget memories by explicit id, TTL expiry, age cutoff or capacity limit.
   * @param request - scope, selection criteria, mode and reason.
   * @param access - caller identity.
   * @returns logical, physical and archived id lists.
   */
  forget(request: MemoryForgetRequest, access: MemoryAccessContext): MemoryForgetResult {
    if (typeof request.reason !== 'string' || request.reason.trim().length === 0) {
      throw new AgentOsError('AGENTOS_MEMORY_INVALID', '遗忘操作必须提供 reason')
    }
    const authorized = this.security.authorizeScope(request.scope, access)
    this.security.assertSharedGrant(authorized.scope, authorized.access)
    const authorizedAccess = authorized.access
    const namespace = this.security.namespaceOf(authorized.scope)
    const nowMs = this.now()
    const nowIso = toIso(nowMs)
    const mode = request.mode ?? 'logical'
    let targets: MemoryRecord[] = []
    if (request.ids !== undefined) {
      if (request.ids.length === 0) throw new AgentOsError('AGENTOS_MEMORY_INVALID', '遗忘 ids 不能为空数组')
      for (const id of request.ids) {
        const record = this.store.get(id)
        if (record === undefined) throw new AgentOsError('AGENTOS_MEMORY_NOT_FOUND', '记忆不存在', { recordId: id })
        this.security.assertWritable(record, authorizedAccess)
        if (record.namespace !== namespace) {
          throw new AgentOsError('AGENTOS_MEMORY_SCOPE_DENIED', '记忆不属于当前命名空间', { recordId: id })
        }
        if (record.status !== 'deleted') targets.push(record)
      }
    } else {
      const hasSelector = request.expiredAtMs !== undefined
        || request.updatedBeforeMs !== undefined
        || request.maxRecords !== undefined
        || request.strategy !== undefined
      if (!hasSelector) {
        throw new AgentOsError('AGENTOS_MEMORY_INVALID', '遗忘操作需要 ids 或明确的筛选条件')
      }
      const base = this.store.listByNamespace(namespace)
        .filter(record => (record.status === 'active' || record.status === 'archived')
          && this.security.canWrite(record, authorizedAccess)
          && (request.kind === undefined || record.kind === request.kind)
          && (request.tags === undefined || request.tags.every(tag => record.tags.includes(tag.toLowerCase()))))
      const selected = new Map<string, MemoryRecord>()
      if (request.expiredAtMs !== undefined || request.strategy === 'ttl') {
        const cutoff = request.expiredAtMs ?? nowMs
        for (const record of base) {
          if (isRecordExpired(record, cutoff)) selected.set(record.id, record)
        }
      }
      if (request.updatedBeforeMs !== undefined) {
        for (const record of base) {
          const updatedMs = Date.parse(record.updatedAt)
          if (Number.isFinite(updatedMs) && updatedMs <= request.updatedBeforeMs) selected.set(record.id, record)
        }
      }
      if (request.maxRecords !== undefined) {
        if (!Number.isInteger(request.maxRecords) || request.maxRecords < 0) {
          throw new AgentOsError('AGENTOS_MEMORY_INVALID', 'maxRecords 必须为非负整数', { maxRecords: request.maxRecords })
        }
        let strategy: 'ttl' | 'importance' | 'lru' = 'lru'
        if (request.strategy === 'ttl') strategy = 'ttl'
        else if (request.strategy === 'importance') strategy = 'importance'
        const excess = base.length - request.maxRecords
        if (excess > 0) {
          for (const record of evictionOrder(base, strategy).slice(0, excess)) selected.set(record.id, record)
        }
      }
      targets = Array.from(selected.values())
    }
    if (targets.length === 0) return { logicalIds: [], physicalIds: [], archivedIds: [] }
    const ids = targets.map(record => record.id)
    if (mode === 'physical') {
      this.store.deletePhysical(ids)
      for (const id of ids) this.indexes.remove(id)
      this.cache.clear()
      this.recordAudit('memory.forget', { mode, reason: request.reason, ids, count: ids.length })
      return { logicalIds: [], physicalIds: ids, archivedIds: [] }
    }
    const deleted = targets.map(record => reviseMemoryRecord(record, {
      status: 'deleted',
      deletion: {
        mode: 'logical',
        at: nowIso,
        reason: request.reason,
        previousStatus: record.status,
      },
    }, nowIso))
    this.store.saveMany(deleted, 'forget:logical')
    for (const record of deleted) this.indexes.remove(record.id)
    this.cache.clear()
    this.recordAudit('memory.forget', { mode, reason: request.reason, ids, count: ids.length })
    return { logicalIds: ids, physicalIds: [], archivedIds: [] }
  }

  /**
   * Restore a logically deleted record using the status saved in its deletion metadata.
   * @param id - record id.
   * @param access - caller identity.
   * @returns restored record.
   */
  restore(id: string, access: MemoryAccessContext): MemoryRecord {
    const loaded = this.loadRecord(id, access)
    const record = loaded.record
    if (record.status !== 'deleted' || record.deletion === null || record.deletion.mode !== 'logical') {
      throw new AgentOsError('AGENTOS_MEMORY_INVALID', '仅逻辑删除的记忆可恢复', { recordId: id, status: record.status })
    }
    const previous: MemoryStatus = record.deletion.previousStatus === 'deleted' ? 'active' : record.deletion.previousStatus
    const restored = reviseMemoryRecord(record, {
      status: previous,
      deletion: null,
    }, toIso(this.now()))
    this.store.save(restored, 'restore')
    this.indexes.upsert(restored)
    this.cache.clear()
    this.recordAudit('memory.restore', { recordId: id, status: restored.status })
    return restored
  }

  /**
   * Promote a memory into the hot tier and make it active.
   * @param id - record id.
   * @param access - caller identity.
   * @returns promoted record.
   */
  promote(id: string, access: MemoryAccessContext): MemoryRecord {
    const loaded = this.loadRecord(id, access)
    const record = loaded.record
    if (record.status !== 'active' && record.status !== 'archived') {
      throw new AgentOsError('AGENTOS_MEMORY_INVALID', '仅活动或归档记忆可提升', { recordId: id, status: record.status })
    }
    const promoted = reviseMemoryRecord(record, {
      tier: 'hot',
      status: 'active',
    }, toIso(this.now()))
    this.store.save(promoted, 'promote')
    this.indexes.upsert(promoted)
    this.cache.clear()
    this.recordAudit('memory.promote', { recordId: id })
    return promoted
  }

  /**
   * Recompute hot/warm/cold tiers and archive cold stale records for a scope.
   * @param scope - tenant scope.
   * @param access - caller identity.
   * @returns records whose tier or status changed.
   */
  rebalance(scope: MemoryRecord['scope'], access: MemoryAccessContext): MemoryRecord[] {
    const authorized = this.security.authorizeScope(scope, access)
    this.security.assertSharedGrant(authorized.scope, authorized.access)
    const namespace = this.security.namespaceOf(authorized.scope)
    const nowMs = this.now()
    const nowIso = toIso(nowMs)
    const changed: MemoryRecord[] = []
    for (const record of this.store.listByNamespace(namespace)) {
      if (record.status !== 'active' && record.status !== 'archived') continue
      if (!this.security.canWrite(record, authorized.access)) continue
      const updatedMs = Date.parse(record.updatedAt)
      const ageMs = Number.isFinite(updatedMs) ? Math.max(0, nowMs - updatedMs) : 0
      const lastActivityMs = lastAccessMs(record) > 0 ? lastAccessMs(record) : updatedMs
      const activityAgeMs = Number.isFinite(lastActivityMs) ? Math.max(0, nowMs - lastActivityMs) : ageMs
      let tier: MemoryRecord['tier'] = 'warm'
      if (activityAgeMs <= this.policy.hotWindowMs) tier = 'hot'
      else if (ageMs >= this.policy.coldAfterMs) tier = 'cold'
      let status = record.status
      if (record.status === 'active' && tier === 'cold' && ageMs >= this.policy.archiveAfterMs) status = 'archived'
      if (tier === record.tier && status === record.status) continue
      changed.push(reviseMemoryRecord(record, { tier, status }, nowIso))
    }
    if (changed.length === 0) return []
    this.store.saveMany(changed, 'rebalance')
    this.cache.clear()
    this.recordAudit('memory.rebalance', { scope: namespace, changedIds: changed.map(record => record.id) })
    return changed
  }

  /**
   * Logically delete the lowest-value excess records when a tenant exceeds its capacity.
   * @param scope - tenant scope.
   * @param access - caller identity.
   * @returns ids evicted in this call.
   */
  enforceCapacity(scope: MemoryRecord['scope'], access: MemoryAccessContext): string[] {
    const authorized = this.security.authorizeScope(scope, access)
    const namespace = this.security.namespaceOf(authorized.scope)
    const current = this.store.listByNamespace(namespace).filter(record =>
      (record.status === 'active' || record.status === 'archived')
      && this.security.canWrite(record, authorized.access))
    const excess = current.length - this.policy.maxRecordsPerTenant
    if (excess <= 0) return []
    const evicted = evictionOrder(current, 'importance').slice(0, excess)
    const nowIso = toIso(this.now())
    const deleted = evicted.map(record => reviseMemoryRecord(record, {
      status: 'deleted',
      deletion: {
        mode: 'logical',
        at: nowIso,
        reason: 'capacity',
        previousStatus: record.status,
      },
    }, nowIso))
    this.store.saveMany(deleted, 'forget:capacity')
    for (const record of deleted) this.indexes.remove(record.id)
    this.cache.clear()
    this.recordAudit('memory.capacity', { scope: namespace, evictedIds: deleted.map(record => record.id) })
    return deleted.map(record => record.id)
  }
}
