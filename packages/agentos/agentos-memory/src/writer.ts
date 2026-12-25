/**
 * Memory write pipeline: extract candidates, screen them through security
 * checks, deduplicate, merge, detect conflicts and supersede old versions, then
 * persist and update indexes.
 *
 * @module @deepseek-ai/dsh-agentos-memory/writer
 */

import { toIso, type AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import type { MemoryRetrievalCache } from './cache.ts'
import { extractCandidates, extractEntities, extractRelations } from './extract.ts'
import type { MemoryIndexes } from './indexing.ts'
import { createMemoryRecord, resolveExpiry, reviseMemoryRecord } from './record.ts'
import type { MemorySecurityGuard } from './security.ts'
import type { MemoryStore } from './storage.ts'
import { normalizeWhitespace, textSimilarity, uniqueStrings } from './text.ts'
import type {
  MemoryAccessContext,
  MemoryCandidate,
  MemoryEvidence,
  MemoryInput,
  MemoryPolicy,
  MemoryRecord,
  MemoryRelation,
  MemoryWriteBatchResult,
  MemoryWriteResult,
} from './types.ts'

/** Options for `MemoryWriter`. */
export interface MemoryWriterOptions {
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
  /** Retrieval cache invalidated on writes. */
  readonly cache: MemoryRetrievalCache
}

function hasNegation(text: string): boolean {
  return /\b(?:not|no|never|don't|doesn't|isn't|aren't|cannot|can't)\b|[不没别禁勿]/u.test(text)
}

function numbersIn(text: string): string[] {
  return (text.match(/\d+(?:\.\d+)?/gu) ?? []).sort()
}

function hasExplicitUpdateCue(text: string): boolean {
  return /\b(?:instead|change(?:d)? to|update(?:d)? to|now use|switch(?:ed)? to|replace(?:d)? with)\b|改为|改成|更新为|换成|不再/u.test(text)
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
    const key = `${item.type}|${item.ref ?? ''}|${item.digest ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

/**
 * Test whether a new statement conflicts with an old statement by update cue,
 * polarity flip, changed numeric value or changed relation object.
 * @param oldText - stored text.
 * @param newText - incoming text.
 * @returns true when the new statement should supersede the old record.
 */
export function hasMemoryConflict(oldText: string, newText: string): boolean {
  if (hasExplicitUpdateCue(newText)) return true
  if (hasNegation(oldText) !== hasNegation(newText)) return true
  const oldNumbers = numbersIn(oldText)
  const newNumbers = numbersIn(newText)
  if (oldNumbers.length > 0 && newNumbers.length > 0 && oldNumbers.join(',') !== newNumbers.join(',')) return true
  return false
}

function candidateWithNormalizedScope(
  candidate: MemoryCandidate,
  policy: MemoryPolicy,
  nowIso: string,
  namespace: string,
  reason: string,
): MemoryRecord {
  const base = createMemoryRecord({
    candidate: {
      ...candidate,
      representation: 'explicit',
      summary: candidate.summary ?? null,
      tags: candidate.tags.map(tag => tag.toLowerCase()),
      entities: candidate.entities ?? [],
      relations: candidate.relations ?? [],
      expiresAt: null,
    },
    namespace,
    policy,
    now: () => Date.parse(nowIso),
    tier: 'cold',
  })
  return reviseMemoryRecord(base, {
    status: 'quarantined',
    quarantineReason: reason,
    verified: false,
  }, nowIso)
}

/**
 * Write pipeline facade used by `AgentMemorySystem` and `MemoryEvolution`.
 */
export class MemoryWriter {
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
  constructor(options: MemoryWriterOptions) {
    this.store = options.store
    this.indexes = options.indexes
    this.security = options.security
    this.audit = options.audit
    this.policy = options.policy
    this.now = options.now
    this.cache = options.cache
  }

  private recordAudit(decision: string, record: MemoryRecord | null, reasons: readonly string[]): void {
    this.audit?.append('memory.write', {
      decision,
      recordId: record?.id ?? null,
      namespace: record?.namespace ?? null,
      kind: record?.kind ?? null,
      retention: record?.retention ?? null,
      reasons,
    }, 'host', this.now())
  }

  private quarantine(candidate: MemoryCandidate, scope: MemoryCandidate['scope'], namespace: string, reasons: readonly string[]): MemoryWriteResult {
    const nowIso = toIso(this.now())
    const content = this.security.sanitizeText(candidate.content, this.policy.maxContentChars)
    const sanitized: MemoryCandidate = {
      scope,
      content: content.length > 0 ? content : '[redacted]',
      summary: null,
      kind: candidate.kind,
      retention: candidate.retention,
      representation: 'explicit',
      source: {
        type: candidate.source.type,
        ...(candidate.source.ref !== undefined ? { ref: normalizeWhitespace(candidate.source.ref) } : {}),
        trust: candidate.source.trust,
        verified: false,
      },
      importance: candidate.importance,
      confidence: candidate.confidence,
      tags: uniqueStrings(candidate.tags).map(tag => tag.toLowerCase()),
      entities: candidate.entities ?? [],
      relations: candidate.relations ?? [],
      evidence: candidate.evidence.map(item => this.security.sanitizeEvidence(item)),
      expiresAt: null,
      metadata: candidate.metadata ?? {},
    }
    const record = candidateWithNormalizedScope(sanitized, this.policy, nowIso, namespace, reasons.join(','))
    this.store.save(record, 'quarantine')
    this.cache.clear()
    this.recordAudit('quarantined', record, reasons)
    return { decision: 'quarantined', record, reasons }
  }

  private writeSanitized(candidate: MemoryCandidate, namespace: string): MemoryWriteResult {
    const nowMs = this.now()
    const nowIso = toIso(nowMs)
    const siblings = this.store.listByNamespace(namespace).filter(record => record.status === 'active' || record.status === 'archived')
    const normalizedContent = normalizeWhitespace(candidate.content).toLowerCase()

    let best: { readonly record: MemoryRecord; readonly similarity: number } | null = null
    for (const record of siblings) {
      if (normalizeWhitespace(record.content).toLowerCase() === normalizedContent && record.kind === candidate.kind) {
        this.recordAudit('duplicate', record, ['exact_duplicate'])
        return { decision: 'duplicate', record, reasons: ['exact_duplicate'] }
      }
      const similarity = textSimilarity(record.content, candidate.content)
      if (best === null || similarity > best.similarity) best = { record, similarity }
    }

    if (best !== null && best.similarity >= this.policy.dedupeThreshold && best.record.kind === candidate.kind) {
      if (!hasMemoryConflict(best.record.content, candidate.content)) {
        this.recordAudit('duplicate', best.record, ['near_duplicate'])
        return {
          decision: 'duplicate',
          record: best.record,
          reasons: [`near_duplicate:${best.similarity.toFixed(3)}`],
        }
      }
    }

    if (best !== null && best.similarity >= this.policy.conflictMinSimilarity && best.record.kind === candidate.kind) {
      const relationConflict = (candidate.relations ?? []).some(next => best.record.relations.some(old =>
        old.subject === next.subject && old.predicate === next.predicate && old.object !== next.object))
      if (hasMemoryConflict(best.record.content, candidate.content) || relationConflict) {
        const newRecord = createMemoryRecord({
          candidate,
          namespace,
          policy: this.policy,
          now: this.now,
        })
        const updated = reviseMemoryRecord(newRecord, {
          version: best.record.version + 1,
          supersedes: [best.record.id],
          evidence: mergeEvidence(best.record.evidence, candidate.evidence),
          tags: uniqueStrings([...best.record.tags, ...candidate.tags]),
          entities: uniqueStrings([...best.record.entities, ...(candidate.entities ?? [])]),
          relations: mergeRelations(best.record.relations, candidate.relations ?? []),
          effectiveAt: nowIso,
          importance: Math.max(best.record.importance, candidate.importance),
        }, nowIso)
        const superseded = reviseMemoryRecord(best.record, {
          status: 'superseded',
          supersededBy: updated.id,
        }, nowIso)
        this.store.saveMany([superseded, updated], 'supersede')
        this.indexes.remove(superseded.id)
        this.indexes.upsert(updated)
        this.cache.clear()
        this.recordAudit('updated', updated, ['conflict_superseded', `similarity:${best.similarity.toFixed(3)}`])
        return {
          decision: 'updated',
          record: updated,
          reasons: ['conflict_superseded', `supersedes:${best.record.id}`],
        }
      }
    }

    if (best !== null && best.similarity >= this.policy.mergeThreshold && best.record.kind === candidate.kind) {
      const existing = best.record
      const longerContent = candidate.content.length > existing.content.length ? candidate.content : existing.content
      const retention = existing.retention === 'long_term' || candidate.retention === 'long_term' ? 'long_term' : 'short_term'
      const verified = existing.verified || candidate.source.verified
      const merged = reviseMemoryRecord(existing, {
        content: longerContent,
        summary: existing.summary ?? candidate.summary ?? null,
        retention,
        expiresAt: resolveExpiry(retention, nowMs, this.policy, candidate.expiresAt),
        tags: uniqueStrings([...existing.tags, ...candidate.tags]),
        entities: uniqueStrings([...existing.entities, ...(candidate.entities ?? [])]),
        relations: mergeRelations(existing.relations, candidate.relations ?? []),
        evidence: mergeEvidence(existing.evidence, candidate.evidence),
        importance: Math.max(existing.importance, candidate.importance),
        confidence: Math.max(existing.confidence, candidate.confidence),
        verified,
        version: existing.version + 1,
      }, nowIso)
      this.store.save(merged, 'merge')
      this.indexes.upsert(merged)
      this.cache.clear()
      this.recordAudit('merged', merged, [`similarity:${best.similarity.toFixed(3)}`])
      return {
        decision: 'merged',
        record: merged,
        reasons: [`similarity:${best.similarity.toFixed(3)}`, `merged_into:${existing.id}`],
      }
    }

    const record = createMemoryRecord({
      candidate,
      namespace,
      policy: this.policy,
      now: this.now,
    })
    this.store.save(record, 'create')
    this.indexes.upsert(record)
    this.cache.clear()
    this.recordAudit('created', record, [])
    return { decision: 'created', record, reasons: [] }
  }

  private writeInternal(candidate: MemoryCandidate, normalizedScope: MemoryCandidate['scope'], namespace: string): MemoryWriteResult {
    const inspection = this.security.inspectCandidate({ ...candidate, scope: normalizedScope })
    if (inspection.status === 'reject') {
      this.recordAudit('rejected', null, inspection.reasons)
      return { decision: 'rejected', record: null, reasons: inspection.reasons }
    }
    if (inspection.status === 'quarantine' || inspection.candidate === null) {
      return this.quarantine(candidate, normalizedScope, namespace, inspection.reasons)
    }
    const sanitized = inspection.candidate
    const existingRelations = sanitized.relations ?? []
    const existingEntities = sanitized.entities ?? []
    const relations = existingRelations.length > 0 ? existingRelations : extractRelations(sanitized.content)
    const entities = existingEntities.length > 0 ? existingEntities : extractEntities(sanitized.content, relations)
    const enriched: MemoryCandidate = { ...sanitized, relations, entities }
    const result = this.writeSanitized(enriched, namespace)
    if (inspection.reasons.length > 0) {
      return { ...result, reasons: [...inspection.reasons, ...result.reasons] }
    }
    return result
  }

  /**
   * Write one candidate after scope, security and dedupe/conflict checks.
   * @param candidate - candidate to write.
   * @param access - caller identity.
   * @returns write decision and stored record.
   */
  writeCandidate(candidate: MemoryCandidate, access: MemoryAccessContext): MemoryWriteResult {
    const authorized = this.security.authorizeScope(candidate.scope, access)
    this.security.assertSharedGrant(authorized.scope, authorized.access)
    const namespace = this.security.namespaceOf(authorized.scope)
    return this.writeInternal(candidate, authorized.scope, namespace)
  }

  /**
   * Extract and write all candidates from task input.
   * @param input - task memory input.
   * @param access - caller identity.
   * @returns aggregated write result.
   */
  writeInput(input: MemoryInput, access: MemoryAccessContext): MemoryWriteBatchResult {
    const authorized = this.security.authorizeScope(input.scope, access)
    this.security.assertSharedGrant(authorized.scope, authorized.access)
    const normalizedInput: MemoryInput = { ...input, scope: authorized.scope }
    const namespace = this.security.namespaceOf(authorized.scope)
    const candidates = extractCandidates(normalizedInput, this.policy, this.now())
    const results: MemoryWriteResult[] = []
    for (const candidate of candidates) {
      results.push(this.writeInternal(candidate, authorized.scope, namespace))
    }
    const count = (decision: MemoryWriteResult['decision']): number => results.filter(result => result.decision === decision).length
    return {
      results,
      created: count('created'),
      merged: count('merged'),
      updated: count('updated'),
      duplicates: count('duplicate'),
      rejected: count('rejected'),
      quarantined: count('quarantined'),
    }
  }
}
