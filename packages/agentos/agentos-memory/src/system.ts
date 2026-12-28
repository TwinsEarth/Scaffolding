/**
 * Agent Memory facade composing working memory, durable storage, rebuildable
 * indexes, security isolation, write pipeline, lifecycle management,
 * retrieval, context assembly and evolution behind one API.
 *
 * @module @deepseek-ai/dsh-agentos-memory/system
 */

import { join } from 'node:path'
import { AgentOsError, type AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import { MemoryRetrievalCache } from './cache.ts'
import { ContextAssembler } from './context.ts'
import { MemoryEvolution } from './evolution.ts'
import { HashConceptEmbedder, MemoryIndexes, type MemoryEmbedder } from './indexing.ts'
import {
  MemoryManager,
  type MemoryCompressOptions,
  type MemoryConsolidateOptions,
  type MemoryMutateOptions,
} from './management.ts'
import { MemoryRetriever } from './retrieval.ts'
import { MemorySecurityGuard } from './security.ts'
import { MemoryStore } from './storage.ts'
import { MemoryWriter } from './writer.ts'
import { WorkingMemory } from './working.ts'
import {
  resolveMemoryPolicy,
  type MemoryAccessContext,
  type MemoryArchitectureMode,
  type MemoryCandidate,
  type MemoryConsolidationResult,
  type MemoryContextRequest,
  type MemoryContextResult,
  type MemoryEvolutionResult,
  type MemoryForgetRequest,
  type MemoryForgetResult,
  type MemoryIndexStatus,
  type MemoryInput,
  type MemoryOutcome,
  type MemoryPolicy,
  type MemoryQuery,
  type MemoryRecord,
  type MemoryRetrievalResult,
  type MemoryScope,
  type MemoryStats,
  type MemoryUpdateInput,
  type MemoryVerificationReport,
  type MemoryWriteBatchResult,
  type MemoryWriteResult,
  type WorkingMemoryRole,
  type WorkingMemorySnapshot,
} from './types.ts'

/** Options for constructing an `AgentMemorySystem`. */
export interface AgentMemoryOptions {
  /** Root data directory holding records, raw archive, indexes and working memory. */
  readonly dataDir: string
  /** Optional shared AgentOS audit ledger. */
  readonly audit?: AuditLedger
  /** Clock function returning epoch milliseconds. */
  readonly now?: () => number
  /** Partial policy overrides validated against defaults. */
  readonly policy?: Partial<MemoryPolicy>
  /** Architecture preset label; defaults to `hybrid`. */
  readonly architecture?: MemoryArchitectureMode
  /** Optional embedder overriding the local deterministic hash embedder. */
  readonly embedder?: MemoryEmbedder
}

const MEMORY_ARCHITECTURES: readonly MemoryArchitectureMode[] = ['window_summary', 'hierarchical', 'shared', 'hybrid']

function validateArchitecture(value: MemoryArchitectureMode | undefined): MemoryArchitectureMode {
  if (value === undefined) return 'hybrid'
  if (MEMORY_ARCHITECTURES.includes(value)) return value
  throw new AgentOsError('AGENTOS_MEMORY_INVALID', `未知记忆架构模式：${value}`)
}

function emptyStats(): {
  total: number
  active: number
  archived: number
  superseded: number
  deleted: number
  quarantined: number
  byKind: Record<MemoryRecord['kind'], number>
  byRetention: Record<MemoryRecord['retention'], number>
  byTier: Record<MemoryRecord['tier'], number>
} {
  return {
    total: 0,
    active: 0,
    archived: 0,
    superseded: 0,
    deleted: 0,
    quarantined: 0,
    byKind: { working: 0, semantic: 0, episodic: 0, procedural: 0 },
    byRetention: { short_term: 0, long_term: 0 },
    byTier: { hot: 0, warm: 0, cold: 0 },
  }
}

/**
 * Integrated Agent Memory system: facade over layered memory components.
 */
export class AgentMemorySystem {
  /** Validated memory policy. */
  readonly policy: MemoryPolicy
  /** Architecture preset label. */
  readonly architecture: MemoryArchitectureMode
  /** Security guard enforcing tenant/session isolation and content screening. */
  readonly security: MemorySecurityGuard
  /** Durable record store with raw archive. */
  readonly store: MemoryStore
  /** Rebuildable keyword/vector/graph indexes. */
  readonly indexes: MemoryIndexes
  /** Retrieval result cache. */
  readonly cache: MemoryRetrievalCache
  /** Session working-memory store. */
  readonly working: WorkingMemory
  /** Write pipeline. */
  readonly writer: MemoryWriter
  /** Lifecycle manager. */
  readonly manager: MemoryManager
  /** Retrieval service. */
  readonly retriever: MemoryRetriever
  /** Context assembler. */
  readonly context: ContextAssembler
  /** Evolution loop. */
  readonly evolution: MemoryEvolution
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number

  /**
   * Open or create a memory system rooted at `options.dataDir`.
   * @param options - data directory, policy, architecture, audit and clock.
   */
  constructor(options: AgentMemoryOptions) {
    this.policy = resolveMemoryPolicy(options.policy)
    this.architecture = validateArchitecture(options.architecture)
    this.now = options.now ?? Date.now
    this.audit = options.audit
    this.security = new MemorySecurityGuard(this.policy)
    this.store = new MemoryStore({ dataDir: options.dataDir, now: this.now })
    const embedder = options.embedder ?? new HashConceptEmbedder(this.policy.vectorDimensions)
    if (!Number.isInteger(embedder.dimensions) || embedder.dimensions < 1) {
      throw new AgentOsError('AGENTOS_MEMORY_INVALID', 'embedder 维度必须为正整数', { dimensions: embedder.dimensions })
    }
    this.indexes = new MemoryIndexes({
      embedder,
      indexDir: join(options.dataDir, 'indexes'),
      now: this.now,
    })
    this.indexes.loadOrRebuild(this.store.listAll())
    this.cache = new MemoryRetrievalCache(this.policy.cacheMaxEntries)
    this.working = new WorkingMemory({
      dataDir: options.dataDir,
      security: this.security,
      policy: this.policy,
      now: this.now,
    })
    this.writer = new MemoryWriter({
      store: this.store,
      indexes: this.indexes,
      security: this.security,
      audit: this.audit,
      policy: this.policy,
      now: this.now,
      cache: this.cache,
    })
    this.manager = new MemoryManager({
      store: this.store,
      indexes: this.indexes,
      security: this.security,
      audit: this.audit,
      policy: this.policy,
      now: this.now,
      cache: this.cache,
    })
    this.retriever = new MemoryRetriever({
      store: this.store,
      indexes: this.indexes,
      security: this.security,
      policy: this.policy,
      now: this.now,
      cache: this.cache,
    })
    this.context = new ContextAssembler({
      retriever: this.retriever,
      working: this.working,
      policy: this.policy,
    })
    this.evolution = new MemoryEvolution({
      writer: this.writer,
      security: this.security,
      audit: this.audit,
      policy: this.policy,
      now: this.now,
    })
  }

  private accessForScope(scope: MemoryScope, access?: MemoryAccessContext): MemoryAccessContext {
    if (access !== undefined) return access
    return {
      userId: scope.userId,
      projectId: scope.projectId,
      ...(scope.sessionId !== undefined ? { sessionId: scope.sessionId } : {}),
      ...(scope.agentId !== undefined ? { agentId: scope.agentId } : {}),
    }
  }

  /**
   * Extract and write memories from task input, and append inputs to working memory.
   * @param input - user interaction, task info and tool results.
   * @param access - optional caller identity; defaults to the scope's private user identity.
   * @returns aggregated write result.
   */
  writeInput(input: MemoryInput, access?: MemoryAccessContext): MemoryWriteBatchResult {
    const resolvedAccess = this.accessForScope(input.scope, access)
    const authorized = this.security.authorizeScope(input.scope, resolvedAccess)
    this.security.assertSharedGrant(authorized.scope, authorized.access)
    if (input.userText !== undefined) this.working.append(authorized.scope, 'user', input.userText)
    if (input.taskInfo !== undefined) this.working.append(authorized.scope, 'task', input.taskInfo)
    for (const toolResult of input.toolResults ?? []) {
      this.working.append(authorized.scope, 'tool', toolResult.content, toolResult.ref ?? null)
    }
    const batch = this.writer.writeInput({ ...input, scope: authorized.scope }, resolvedAccess)
    if (batch.created + batch.merged + batch.updated > 0) {
      this.manager.enforceCapacity(authorized.scope, resolvedAccess)
    }
    return batch
  }

  /**
   * Write one explicit candidate and enforce tenant capacity.
   * @param candidate - memory candidate.
   * @param access - caller identity.
   * @returns write result.
   */
  writeCandidate(candidate: MemoryCandidate, access?: MemoryAccessContext): MemoryWriteResult {
    const resolvedAccess = this.accessForScope(candidate.scope, access)
    const result = this.writer.writeCandidate(candidate, resolvedAccess)
    if (result.decision === 'created' || result.decision === 'merged' || result.decision === 'updated') {
      this.manager.enforceCapacity(candidate.scope, resolvedAccess)
    }
    return result
  }

  /**
   * Retrieve ranked memories for a query.
   * @param query - retrieval request.
   * @param access - optional caller identity.
   * @returns ranked hits.
   */
  retrieve(query: MemoryQuery, access?: MemoryAccessContext): MemoryRetrievalResult {
    return this.retriever.retrieve(query, this.accessForScope(query.scope, access))
  }

  /**
   * Assemble a token-bounded model context from task, working memory, long-term memories and tool output.
   * @param request - context assembly request.
   * @param access - optional caller identity.
   * @returns assembled blocks and prompt.
   */
  assembleContext(request: MemoryContextRequest, access?: MemoryAccessContext): MemoryContextResult {
    return this.context.assemble(request, this.accessForScope(request.scope, access))
  }

  /**
   * Supersede a record with a new version.
   * @param id - record id.
   * @param input - fields to replace.
   * @param access - caller identity.
   * @param options - optional revision guard.
   * @returns the new active record.
   */
  update(id: string, input: MemoryUpdateInput, access: MemoryAccessContext, options: MemoryMutateOptions = {}): MemoryRecord {
    return this.manager.update(id, input, access, options)
  }

  /**
   * Compress a record while preserving evidence.
   * @param id - record id.
   * @param access - caller identity.
   * @param options - target length and revision guard.
   * @returns compressed record.
   */
  compress(id: string, access: MemoryAccessContext, options: MemoryCompressOptions = {}): MemoryRecord {
    return this.manager.compress(id, access, options)
  }

  /**
   * Consolidate similar verified long-term records.
   * @param scope - tenant scope.
   * @param access - optional caller identity.
   * @param options - kind filter, similarity threshold and namespace override.
   * @returns consolidated records and superseded ids.
   */
  consolidate(scope: MemoryScope, access?: MemoryAccessContext, options: MemoryConsolidateOptions = {}): MemoryConsolidationResult {
    return this.manager.consolidate(scope, this.accessForScope(scope, access), options)
  }

  /**
   * Forget memories by ids, TTL, age or capacity.
   * @param request - forget request.
   * @param access - optional caller identity.
   * @returns forgotten id lists.
   */
  forget(request: MemoryForgetRequest, access?: MemoryAccessContext): MemoryForgetResult {
    return this.manager.forget(request, this.accessForScope(request.scope, access))
  }

  /**
   * Restore a logically deleted memory.
   * @param id - record id.
   * @param access - caller identity.
   * @returns restored record.
   */
  restore(id: string, access: MemoryAccessContext): MemoryRecord {
    return this.manager.restore(id, access)
  }

  /**
   * Promote a record to hot tier and active status.
   * @param id - record id.
   * @param access - caller identity.
   * @returns promoted record.
   */
  promote(id: string, access: MemoryAccessContext): MemoryRecord {
    return this.manager.promote(id, access)
  }

  /**
   * Rebalance hot/warm/cold tiers and archive stale cold records.
   * @param scope - tenant scope.
   * @param access - optional caller identity.
   * @returns changed records.
   */
  rebalance(scope: MemoryScope, access?: MemoryAccessContext): MemoryRecord[] {
    return this.manager.rebalance(scope, this.accessForScope(scope, access))
  }

  /**
   * Run one memory evolution cycle on a task outcome.
   * @param outcome - task outcome, evaluation, lesson or preference.
   * @param access - optional caller identity.
   * @returns feedback, reflection and writes.
   */
  evolve(outcome: MemoryOutcome, access?: MemoryAccessContext): MemoryEvolutionResult {
    return this.evolution.evolve(outcome, this.accessForScope(outcome.scope, access))
  }

  /**
   * Read a record after access checks.
   * @param id - record id.
   * @param access - caller identity.
   * @returns stored record.
   */
  getRecord(id: string, access: MemoryAccessContext): MemoryRecord {
    const record = this.store.get(id)
    if (record === undefined) throw new AgentOsError('AGENTOS_MEMORY_NOT_FOUND', '记忆不存在', { recordId: id })
    const authorized = this.security.authorizeScope(record.scope, access)
    this.security.assertSharedGrant(authorized.scope, authorized.access)
    this.security.assertReadable(record, authorized.access)
    return record
  }

  /**
   * Read a session's working-memory snapshot after access checks.
   * @param scope - session scope.
   * @param access - optional caller identity.
   * @returns working-memory snapshot.
   */
  getWorking(scope: MemoryScope, access?: MemoryAccessContext): WorkingMemorySnapshot {
    const resolvedAccess = this.accessForScope(scope, access)
    const authorized = this.security.authorizeScope(scope, resolvedAccess)
    this.security.assertSharedGrant(authorized.scope, authorized.access)
    return this.working.get(authorized.scope)
  }

  /**
   * Append an item to working memory after access checks.
   * @param scope - session scope.
   * @param role - item role.
   * @param content - item text.
   * @param access - optional caller identity.
   * @returns updated snapshot.
   */
  appendWorking(scope: MemoryScope, role: WorkingMemoryRole, content: string, access?: MemoryAccessContext): WorkingMemorySnapshot {
    const resolvedAccess = this.accessForScope(scope, access)
    const authorized = this.security.authorizeScope(scope, resolvedAccess)
    this.security.assertSharedGrant(authorized.scope, authorized.access)
    return this.working.append(authorized.scope, role, content)
  }

  /**
   * Clear a session's working memory after access checks.
   * @param scope - session scope.
   * @param access - optional caller identity.
   * @returns true when a stored session was removed.
   */
  clearWorking(scope: MemoryScope, access?: MemoryAccessContext): boolean {
    const resolvedAccess = this.accessForScope(scope, access)
    const authorized = this.security.authorizeScope(scope, resolvedAccess)
    this.security.assertSharedGrant(authorized.scope, authorized.access)
    return this.working.clear(authorized.scope)
  }

  /**
   * Compute record counters visible to the caller.
   * @param access - caller identity.
   * @param scope - optional scope restricting to one namespace.
   * @returns record counters.
   */
  stats(access: MemoryAccessContext, scope?: MemoryScope): MemoryStats {
    const normalizedAccess = this.security.assertAccess(access)
    let records = this.store.listAll().filter(record => this.security.canRead(record, normalizedAccess))
    if (scope !== undefined) {
      const authorized = this.security.authorizeScope(scope, normalizedAccess)
      this.security.assertSharedGrant(authorized.scope, authorized.access)
      const namespace = this.security.namespaceOf(authorized.scope)
      records = records.filter(record => record.namespace === namespace)
    }
    const stats = emptyStats()
    for (const record of records) {
      stats.total += 1
      stats[record.status] += 1
      stats.byKind[record.kind] += 1
      stats.byRetention[record.retention] += 1
      stats.byTier[record.tier] += 1
    }
    return stats
  }

  /**
   * Verify structured records, raw archive chain and index consistency.
   * @returns verification report.
   */
  verify(): MemoryVerificationReport {
    const stored = this.store.verify()
    const indexesOk = this.indexes.matches(this.store.listAll())
    const issues = [...stored.issues]
    if (!indexesOk) issues.push('indexes do not match stored records')
    return {
      ok: stored.recordsOk === stored.recordsChecked && stored.archiveOk && indexesOk && issues.length === 0,
      recordsChecked: stored.recordsChecked,
      recordsOk: stored.recordsOk,
      archiveOk: stored.archiveOk,
      indexesOk,
      issues,
    }
  }

  /**
   * Rebuild every derived index from structured records and clear the retrieval cache.
   * @returns index status after rebuild.
   */
  rebuildIndexes(): MemoryIndexStatus {
    this.indexes.rebuild(this.store.listAll(), 'rebuilt')
    this.cache.clear()
    this.audit?.append('memory.indexes.rebuild', { indexed: this.indexes.size }, 'host', this.now())
    return this.indexes.status
  }

  /**
   * Return retrieval cache statistics.
   * @returns cache entry/hit/miss counters.
   */
  cacheStats(): ReturnType<MemoryRetrievalCache['stats']> {
    return this.cache.stats()
  }

  /**
   * Return current index load/rebuild status.
   * @returns index status.
   */
  indexStatus(): MemoryIndexStatus {
    return this.indexes.status
  }
}
