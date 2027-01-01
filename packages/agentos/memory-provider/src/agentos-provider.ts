/**
 * Built-in default provider: adapts the AgentOS memory kernel (`AgentMemorySystem`)
 * to the MemoryProvider seam so federated recall/remember/forget/explain work
 * against the existing layered long-term memory without a separate store.
 *
 * @module @deepseek-ai/dsh-memory-provider/agentos-provider
 */

import { createHash, randomUUID } from 'node:crypto'
import type {
  AgentMemorySystem,
  MemoryAccessContext,
  MemoryCandidate,
  MemoryForgetRequest,
  MemoryKind,
  MemoryQuery,
  MemoryRecord,
  MemoryScope,
} from '@deepseek-ai/dsh-agentos-memory'
import type {
  MemoryProvider,
  MemoryProviderDescriptor,
  MemoryProviderExplainRequest,
  MemoryProviderExplanation,
  MemoryProviderForgetRequest,
  MemoryProviderForgetResult,
  MemoryProviderItem,
  MemoryProviderRecallRequest,
  MemoryProviderRecallResult,
  MemoryProviderRememberRequest,
  MemoryProviderRememberResult,
  MemoryProviderScope,
} from './types.ts'

const MEMORY_KINDS: ReadonlySet<string> = new Set(['working', 'semantic', 'episodic', 'procedural'])

function isMemoryKind(value: string): value is MemoryKind {
  return MEMORY_KINDS.has(value)
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** Options for constructing the built-in AgentOS memory provider. */
export interface AgentOsMemoryProviderOptions {
  /** The AgentOS memory kernel instance this provider adapts. */
  readonly system: AgentMemorySystem
  /** Provider id; defaults to `agentos`. */
  readonly id?: string
  /** Conflict priority override; defaults to 100 so the built-in provider wins priority ties. */
  readonly priority?: number
  /** Clock used for evidence timestamps; defaults to `Date.now`. */
  readonly now?: () => number
}

/**
 * Built-in AgentOS memory provider: the default provider of the federation.
 * Tenant isolation is the host's data-directory boundary plus the federation
 * service scope check; records written here share the exact scope layout the
 * AgentOS runtime uses, so memories written by either side stay visible.
 */
export class AgentOsMemoryProvider implements MemoryProvider {
  /** Static descriptor advertising every federated operation and local residency. */
  readonly descriptor: MemoryProviderDescriptor
  private readonly system: AgentMemorySystem
  private readonly now: () => number

  constructor(options: AgentOsMemoryProviderOptions) {
    this.system = options.system
    this.now = options.now ?? Date.now
    this.descriptor = {
      id: options.id ?? 'agentos',
      kind: 'builtin',
      vendor: 'agentos',
      capabilities: { recall: true, remember: true, forget: true, explain: true },
      residency: { local: true },
      retention: { purgeOnForget: false },
      priority: options.priority ?? 100,
    }
  }

  /**
   * Search the AgentOS memory kernel through its hybrid retriever.
   * @param request - tenant-scoped recall request.
   * @returns ranked hits mapped to provider items.
   */
  recall(request: MemoryProviderRecallRequest): Promise<MemoryProviderRecallResult> {
    const scope = this.toMemoryScope(request.scope)
    const access = this.accessFor(request.scope)
    const kinds = request.kinds?.filter(isMemoryKind)
    const query: MemoryQuery = {
      scope,
      text: request.query,
      ...(kinds !== undefined && kinds.length > 0 ? { kinds } : {}),
      ...(request.tags !== undefined && request.tags.length > 0 ? { tags: [...request.tags] } : {}),
      ...(request.topK === undefined ? {} : { topK: request.topK }),
      ...(request.minScore === undefined ? {} : { minScore: request.minScore }),
      includeArchived: false,
      includeExpired: false,
      recordAccess: false,
    }
    const result = this.system.retrieve(query, access)
    return Promise.resolve({ items: result.hits.map(hit => this.itemFromRecord(hit.memory, hit.score)) })
  }

  /**
   * Write one memory candidate through the AgentOS write pipeline (dedupe, conflict, security).
   * @param request - tenant-scoped remember request.
   * @returns provider write decision and stored record id when available.
   */
  remember(request: MemoryProviderRememberRequest): Promise<MemoryProviderRememberResult> {
    const scope = this.toMemoryScope(request.scope)
    const access = this.accessFor(request.scope)
    const observedAt = new Date(this.now()).toISOString()
    const metadata: Record<string, string | number | boolean | null> = { ...(request.metadata ?? {}) }
    if (request.factKey !== undefined) metadata['factKey'] = request.factKey
    const candidate: MemoryCandidate = {
      scope,
      content: request.content,
      kind: request.kind ?? 'semantic',
      retention: 'long_term',
      representation: 'explicit',
      source: { type: 'user_interaction', trust: 'trusted', verified: true },
      importance: request.importance ?? 0.5,
      confidence: request.confidence ?? 0.7,
      tags: request.tags ?? [],
      evidence: [{
        id: `federation:${randomUUID()}`,
        type: 'user_interaction',
        ref: 'memory-federation:remember',
        excerpt: request.content.slice(0, 200),
        digest: sha256(request.content),
        observedAt,
      }],
      ...(request.expiresAt === undefined ? {} : { expiresAt: request.expiresAt }),
      ...(Object.keys(metadata).length === 0 ? {} : { metadata }),
    }
    const result = this.system.writeCandidate(candidate, access)
    return Promise.resolve({
      id: result.record?.id ?? null,
      decision: result.decision,
      reasons: result.reasons,
    })
  }

  /**
   * Forget records by explicit ids, or resolve ids through one retrieval pass when only a query is given.
   * @param request - tenant-scoped forget request.
   * @returns ids that were logically deleted.
   */
  forget(request: MemoryProviderForgetRequest): Promise<MemoryProviderForgetResult> {
    const scope = this.toMemoryScope(request.scope)
    const access = this.accessFor(request.scope)
    let ids = request.ids
    if ((ids === undefined || ids.length === 0) && request.query !== undefined && request.query.trim() !== '') {
      const found = this.system.retrieve({ scope, text: request.query, topK: 50, recordAccess: false }, access)
      ids = found.hits.map(hit => hit.memory.id)
    }
    if (ids === undefined || ids.length === 0) return Promise.resolve({ forgottenIds: [] })
    const forgetRequest: MemoryForgetRequest = { scope, ids: [...ids], mode: 'logical', reason: request.reason }
    const result = this.system.forget(forgetRequest, access)
    return Promise.resolve({ forgottenIds: [...result.logicalIds, ...result.physicalIds] })
  }

  /**
   * Explain one stored record from the AgentOS memory kernel's provenance fields.
   * @param request - tenant-scoped explain request.
   * @returns the explanation, or null when the record is missing or not accessible.
   */
  explain(request: MemoryProviderExplainRequest): Promise<MemoryProviderExplanation | null> {
    let record: MemoryRecord
    try {
      record = this.system.getRecord(request.id, this.accessFor(request.scope))
    } catch {
      return Promise.resolve(null)
    }
    const factKey = record.metadata['factKey']
    return Promise.resolve({
      id: record.id,
      content: record.content,
      residency: this.descriptor.residency,
      ...(this.descriptor.retention === undefined ? {} : { retention: this.descriptor.retention }),
      provenance: {
        namespace: record.namespace,
        kind: record.kind,
        status: record.status,
        tier: record.tier,
        source: record.source,
        evidence: record.evidence.map(item => ({
          id: item.id,
          type: item.type,
          ref: item.ref,
          digest: item.digest,
          observedAt: item.observedAt,
        })),
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        version: record.version,
        ...(typeof factKey === 'string' ? { factKey } : {}),
      },
      summary: `Stored in the built-in AgentOS memory kernel as ${record.kind} memory (${record.status}, updated ${record.updatedAt}).`,
    })
  }

  private toMemoryScope(scope: MemoryProviderScope): MemoryScope {
    const visibility = scope.visibility ?? 'private'
    return {
      userId: scope.userId,
      projectId: scope.projectId,
      ...(scope.sessionId === undefined ? {} : { sessionId: scope.sessionId }),
      ...(scope.agentId === undefined ? {} : { agentId: scope.agentId }),
      visibility,
      ...(visibility === 'shared' && scope.sharedNamespace !== undefined ? { sharedNamespace: scope.sharedNamespace } : {}),
    }
  }

  private accessFor(scope: MemoryProviderScope): MemoryAccessContext {
    const visibility = scope.visibility ?? 'private'
    return {
      userId: scope.userId,
      projectId: scope.projectId,
      ...(scope.sessionId === undefined ? {} : { sessionId: scope.sessionId }),
      ...(scope.agentId === undefined ? {} : { agentId: scope.agentId }),
      ...(visibility === 'shared' && scope.sharedNamespace !== undefined ? { sharedNamespaces: [scope.sharedNamespace] } : {}),
    }
  }

  private itemFromRecord(record: MemoryRecord, score: number): MemoryProviderItem {
    const factKey = record.metadata['factKey']
    return {
      id: record.id,
      content: record.content,
      score,
      confidence: record.confidence,
      importance: record.importance,
      updatedAt: record.updatedAt,
      expiresAt: record.expiresAt,
      tags: [...record.tags],
      ...(typeof factKey === 'string' ? { factKey } : {}),
      provenance: {
        namespace: record.namespace,
        kind: record.kind,
        sourceType: record.source.type,
        createdAt: record.createdAt,
        version: record.version,
      },
    }
  }
}
