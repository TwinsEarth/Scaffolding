/**
 * Memory federation service: the host-side MemoryProvider registry and policy
 * engine. Enforces tenant isolation, data residency, retention and conflict
 * resolution across the built-in AgentOS memory provider and external
 * providers (MCP or native vendor adapters).
 *
 * @module @deepseek-ai/dsh-memory-provider/federation
 */

import { join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { AgentMemorySystem } from '@deepseek-ai/dsh-agentos-memory'
import { AgentOsMemoryProvider } from './agentos-provider.ts'
import {
  MemoryFederationError,
  type FederatedMemoryItem,
  type FederatedMemorySource,
  type MemoryConflictStrategy,
  type MemoryFederationConfig,
  type MemoryFederationConflict,
  type MemoryFederationConflictCandidate,
  type MemoryFederationExplainRequest,
  type MemoryFederationExplanation,
  type MemoryFederationForgetRequest,
  type MemoryFederationForgetResult,
  type MemoryFederationRecallRequest,
  type MemoryFederationRecallResult,
  type MemoryFederationRememberRequest,
  type MemoryFederationRememberResult,
  type MemoryFederationSkip,
  type MemoryProvider,
  type MemoryProviderDescriptor,
  type MemoryProviderItem,
  type MemoryProviderRecallRequest,
  type MemoryProviderScope,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    memoryFederation: MemoryFederationService
  }
}

interface RegisteredProvider {
  readonly provider: MemoryProvider
  readonly seq: number
}

interface RecallCandidate {
  readonly providerId: string
  readonly priority: number
  readonly seq: number
  readonly item: MemoryProviderItem
}

interface MergedVariant {
  readonly content: string
  readonly score: number
  readonly confidence: number
  readonly updatedAt?: string
  readonly updatedMs: number
  readonly expiresAt: string | null
  readonly tags: readonly string[]
  readonly factKey?: string
  readonly sources: readonly FederatedMemorySource[]
  readonly priority: number
  readonly seq: number
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

function normalizeContent(content: string): string {
  return content.trim().toLowerCase().replace(/\s+/gu, ' ')
}

function parseTime(value: string | undefined | null): number | undefined {
  if (value === undefined || value === null) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function skipOf(providerId: string, error: unknown): MemoryFederationSkip {
  if (error instanceof MemoryFederationError && error.code === 'PROVIDER_TIMEOUT') {
    return { providerId, reason: 'timeout', detail: error.message }
  }
  return { providerId, reason: 'error', detail: error instanceof Error ? error.message : String(error) }
}

/**
 * Memory federation service (see package README for the full contract).
 */
export class MemoryFederationService extends Service {
  static Config: z<MemoryFederationConfig> = z.object({
    tenantId: z.string().default('default'),
    defaultProvider: z.string().default('agentos'),
    builtinDataDir: z.string().default(''),
    builtin: z.boolean().default(true),
    allowRemotePrivate: z.boolean().default(false),
    allowedRegions: z.array(z.string()).default([]),
    retentionMaxAgeDays: z.number().default(0),
    conflictResolution: z.union(['priority', 'recency', 'confidence', 'union'] as const).default('priority'),
    providerPriority: z.array(z.string()).default([]),
    providerTimeoutMs: z.number().default(5000),
  })

  /** Tenant this federation serves; every request scope must match it. */
  readonly tenantId: string
  /** Provider id used by `remember` when the request names none. */
  readonly defaultProvider: string
  private readonly allowRemotePrivate: boolean
  private readonly allowedRegions: readonly string[]
  private readonly retentionMaxAgeDays: number
  private readonly conflictStrategy: MemoryConflictStrategy
  private readonly providerPriority: readonly string[]
  private readonly timeoutMs: number
  private readonly registry = new Map<string, RegisteredProvider>()
  private seq = 0

  constructor(ctx: Context, config: MemoryFederationConfig = {}) {
    super(ctx, 'memoryFederation')
    const tenant = (config.tenantId ?? 'default').trim()
    this.tenantId = tenant === '' ? 'default' : tenant
    this.defaultProvider = config.defaultProvider ?? 'agentos'
    this.allowRemotePrivate = config.allowRemotePrivate ?? false
    this.allowedRegions = config.allowedRegions ?? []
    this.retentionMaxAgeDays = config.retentionMaxAgeDays ?? 0
    this.conflictStrategy = config.conflictResolution ?? 'priority'
    this.providerPriority = config.providerPriority ?? []
    this.timeoutMs = Math.max(1, config.providerTimeoutMs ?? 5000)
    if (config.builtin ?? true) {
      const configured = config.builtinDataDir ?? ''
      const dataDir = resolve(configured.trim() !== ''
        ? configured
        : join(process.cwd(), '.scaffold', 'memory-federation', 'agentos-memory'))
      const system = new AgentMemorySystem({ dataDir })
      this.register(new AgentOsMemoryProvider({ system }))
    }
  }

  /**
   * Register one provider behind the MemoryProvider seam.
   * @param provider - provider implementation with a unique descriptor id.
   * @returns A disposer that removes this registration.
   */
  register(provider: MemoryProvider): () => void {
    const id = provider.descriptor.id
    if (this.registry.has(id)) {
      throw new MemoryFederationError(`provider ${id} is already registered`, 'PROVIDER_EXISTS')
    }
    const entry: RegisteredProvider = { provider, seq: this.seq += 1 }
    this.registry.set(id, entry)
    return () => {
      if (this.registry.get(id) === entry) this.registry.delete(id)
    }
  }

  /**
   * Remove one provider registration by id.
   * @param id - provider id.
   * @returns True when a provider was removed.
   */
  unregister(id: string): boolean {
    return this.registry.delete(id)
  }

  /**
   * Describe every registered provider in registration order.
   * @returns Provider descriptors.
   */
  providers(): MemoryProviderDescriptor[] {
    return [...this.registry.values()].map(entry => entry.provider.descriptor)
  }

  /**
   * Federated recall: query every eligible provider, drop expired or over-age items,
   * deduplicate identical content, resolve fact-key conflicts and merge sources.
   * @param request - tenant-scoped recall request.
   * @returns Federated items with conflicts and skip diagnostics.
   */
  async recall(request: MemoryFederationRecallRequest): Promise<MemoryFederationRecallResult> {
    const scope = this.checkScope(request.scope)
    const visibility = scope.visibility ?? 'private'
    const eligible: MemoryProvider[] = []
    const skipped: MemoryFederationSkip[] = []
    for (const entry of this.registry.values()) {
      const descriptor = entry.provider.descriptor
      if (!descriptor.capabilities.recall) {
        skipped.push({ providerId: descriptor.id, reason: 'capability' })
        continue
      }
      const block = this.residencyBlock(descriptor, visibility)
      if (block !== undefined) {
        skipped.push({ providerId: descriptor.id, reason: 'residency', detail: block })
        continue
      }
      eligible.push(entry.provider)
    }
    const providerRequest: MemoryProviderRecallRequest = {
      scope,
      query: request.query,
      ...(request.topK === undefined ? {} : { topK: request.topK }),
      ...(request.kinds === undefined ? {} : { kinds: [...request.kinds] }),
      ...(request.tags === undefined ? {} : { tags: [...request.tags] }),
      ...(request.minScore === undefined ? {} : { minScore: request.minScore }),
    }
    const outcomes = await Promise.all(eligible.map(async (provider) => {
      try {
        const result = await this.withTimeout(provider.recall(providerRequest), provider.descriptor.id)
        return { provider, items: result.items, skip: undefined as MemoryFederationSkip | undefined }
      } catch (error) {
        return { provider, items: [] as readonly MemoryProviderItem[], skip: skipOf(provider.descriptor.id, error) }
      }
    }))
    const now = Date.now()
    const candidates: RecallCandidate[] = []
    let considered = 0
    let dropped = 0
    for (const outcome of outcomes) {
      if (outcome.skip !== undefined) {
        skipped.push(outcome.skip)
        continue
      }
      const descriptor = outcome.provider.descriptor
      const priority = this.priorityOf(descriptor)
      let seq = 0
      for (const item of outcome.items) {
        considered += 1
        if (this.isExpiredOrOverAge(item, descriptor, now)) {
          dropped += 1
          continue
        }
        seq += 1
        candidates.push({ providerId: descriptor.id, priority, seq, item })
      }
    }
    const { items, conflicts } = this.aggregate(candidates)
    return { tenantId: this.tenantId, items, conflicts, skipped, considered, dropped }
  }

  /**
   * Federated remember: route the write to the requested or default provider after
   * capability and residency checks.
   * @param request - tenant-scoped remember request.
   * @returns Write decision reported by the target provider.
   */
  async remember(request: MemoryFederationRememberRequest): Promise<MemoryFederationRememberResult> {
    const scope = this.checkScope(request.scope)
    const providerId = request.providerId ?? this.defaultProvider
    const entry = this.registry.get(providerId)
    if (entry === undefined) {
      throw new MemoryFederationError(`provider ${providerId} is not registered`, 'PROVIDER_NOT_FOUND')
    }
    const descriptor = entry.provider.descriptor
    if (!descriptor.capabilities.remember) {
      throw new MemoryFederationError(`provider ${providerId} does not support remember`, 'CAPABILITY_UNSUPPORTED')
    }
    const block = this.residencyBlock(descriptor, scope.visibility ?? 'private')
    if (block !== undefined) {
      throw new MemoryFederationError(`provider ${providerId} is blocked by residency policy: ${block}`, 'RESIDENCY_DENIED')
    }
    const result = await entry.provider.remember({
      scope,
      content: request.content,
      ...(request.kind === undefined ? {} : { kind: request.kind }),
      ...(request.tags === undefined ? {} : { tags: [...request.tags] }),
      ...(request.importance === undefined ? {} : { importance: request.importance }),
      ...(request.confidence === undefined ? {} : { confidence: request.confidence }),
      ...(request.expiresAt === undefined ? {} : { expiresAt: request.expiresAt }),
      ...(request.factKey === undefined ? {} : { factKey: request.factKey }),
      ...(request.metadata === undefined ? {} : { metadata: { ...request.metadata } }),
    })
    return { providerId, id: result.id, decision: result.decision, reasons: result.reasons ?? [] }
  }

  /**
   * Federated forget: ask one named provider or every eligible provider to forget
   * explicit ids (or ids resolved from a query by each provider).
   * @param request - tenant-scoped forget request.
   * @returns Forgotten ids per provider and skip diagnostics.
   */
  async forget(request: MemoryFederationForgetRequest): Promise<MemoryFederationForgetResult> {
    const scope = this.checkScope(request.scope)
    const visibility = scope.visibility ?? 'private'
    const targets: MemoryProvider[] = []
    const skipped: MemoryFederationSkip[] = []
    if (request.providerId !== undefined) {
      const entry = this.registry.get(request.providerId)
      if (entry === undefined) {
        throw new MemoryFederationError(`provider ${request.providerId} is not registered`, 'PROVIDER_NOT_FOUND')
      }
      const descriptor = entry.provider.descriptor
      if (!descriptor.capabilities.forget) {
        throw new MemoryFederationError(`provider ${request.providerId} does not support forget`, 'CAPABILITY_UNSUPPORTED')
      }
      const block = this.residencyBlock(descriptor, visibility)
      if (block !== undefined) {
        throw new MemoryFederationError(`provider ${request.providerId} is blocked by residency policy: ${block}`, 'RESIDENCY_DENIED')
      }
      targets.push(entry.provider)
    } else {
      for (const entry of this.registry.values()) {
        const descriptor = entry.provider.descriptor
        if (!descriptor.capabilities.forget) {
          skipped.push({ providerId: descriptor.id, reason: 'capability' })
          continue
        }
        const block = this.residencyBlock(descriptor, visibility)
        if (block !== undefined) {
          skipped.push({ providerId: descriptor.id, reason: 'residency', detail: block })
          continue
        }
        targets.push(entry.provider)
      }
    }
    const byProvider: Record<string, readonly string[]> = {}
    let forgottenCount = 0
    const results = await Promise.all(targets.map(async (provider) => {
      try {
        const result = await this.withTimeout(provider.forget({
          scope,
          ...(request.ids === undefined ? {} : { ids: [...request.ids] }),
          ...(request.query === undefined ? {} : { query: request.query }),
          reason: request.reason,
        }), provider.descriptor.id)
        const skip: MemoryFederationSkip | undefined = undefined
        return { providerId: provider.descriptor.id, forgottenIds: result.forgottenIds, skip }
      } catch (error) {
        return { providerId: provider.descriptor.id, forgottenIds: [] as readonly string[], skip: skipOf(provider.descriptor.id, error) }
      }
    }))
    for (const result of results) {
      if (result.skip !== undefined) {
        skipped.push(result.skip)
        continue
      }
      byProvider[result.providerId] = [...result.forgottenIds]
      forgottenCount += result.forgottenIds.length
    }
    return { byProvider, forgottenCount, skipped }
  }

  /**
   * Explain where one memory lives and why: search the named provider or every
   * eligible provider in registration order.
   * @param request - tenant-scoped explain request.
   * @returns Explanation with provider residency, retention and provenance.
   */
  private async explainFromProvider(
    provider: MemoryProvider,
    request: MemoryFederationExplainRequest,
    scope: MemoryProviderScope,
  ): Promise<MemoryFederationExplanation | null> {
    const descriptor = provider.descriptor
    const found = await this.withTimeout(provider.explain({ scope, id: request.id }), descriptor.id)
    if (found === null) return null
    return {
      found: true,
      providerId: descriptor.id,
      id: found.id,
      content: found.content,
      residency: found.residency ?? descriptor.residency,
      retention: found.retention ?? descriptor.retention ?? null,
      provenance: found.provenance ?? null,
      summary: found.summary,
    }
  }

  /**
   * Explain one memory by id through the federation registry, respecting
   * tenant, residency and visibility policy.
   * @param request - tenant-scoped explain request.
   * @returns Explanation with provider residency, retention and provenance.
   */
  async explain(request: MemoryFederationExplainRequest): Promise<MemoryFederationExplanation> {
    const scope = this.checkScope(request.scope)
    const visibility = scope.visibility ?? 'private'
    const providers: MemoryProvider[] = []
    if (request.providerId !== undefined) {
      const entry = this.registry.get(request.providerId)
      if (entry === undefined) {
        throw new MemoryFederationError(`provider ${request.providerId} is not registered`, 'PROVIDER_NOT_FOUND')
      }
      const block = this.residencyBlock(entry.provider.descriptor, visibility)
      if (block !== undefined) {
        throw new MemoryFederationError(`provider ${request.providerId} is blocked by residency policy: ${block}`, 'RESIDENCY_DENIED')
      }
      providers.push(entry.provider)
    } else {
      for (const entry of this.registry.values()) {
        const descriptor = entry.provider.descriptor
        if (!descriptor.capabilities.explain) continue
        if (this.residencyBlock(descriptor, visibility) !== undefined) continue
        providers.push(entry.provider)
      }
    }
    for (const provider of providers) {
      let explanation: MemoryFederationExplanation | null = null
      try {
        explanation = await this.explainFromProvider(provider, request, scope)
      } catch (_providerExplainFailed) {
        // A failing provider must not hide a record held by the next eligible provider.
      }
      if (explanation !== null) return explanation
    }
    return {
      found: false,
      providerId: null,
      id: request.id,
      content: null,
      residency: null,
      retention: null,
      provenance: null,
      summary: `No eligible provider could explain memory ${request.id}.`,
    }
  }

  private checkScope(scope: MemoryProviderScope): MemoryProviderScope {
    const raw: unknown = scope
    if (raw === null || typeof raw !== 'object') {
      throw new MemoryFederationError('scope must be an object', 'INVALID_SCOPE')
    }
    if (typeof scope.tenantId !== 'string' || scope.tenantId.trim() === '') {
      throw new MemoryFederationError('scope.tenantId is required', 'INVALID_SCOPE')
    }
    if (typeof scope.userId !== 'string' || scope.userId.trim() === '') {
      throw new MemoryFederationError('scope.userId is required', 'INVALID_SCOPE')
    }
    if (typeof scope.projectId !== 'string' || scope.projectId.trim() === '') {
      throw new MemoryFederationError('scope.projectId is required', 'INVALID_SCOPE')
    }
    if (scope.tenantId !== this.tenantId) {
      throw new MemoryFederationError(`scope tenant ${scope.tenantId} does not match federation tenant ${this.tenantId}`, 'TENANT_MISMATCH')
    }
    if (scope.visibility === 'shared' && (scope.sharedNamespace === undefined || scope.sharedNamespace.trim() === '')) {
      throw new MemoryFederationError('shared scope requires a sharedNamespace', 'INVALID_SCOPE')
    }
    return scope
  }

  private residencyBlock(descriptor: MemoryProviderDescriptor, visibility: 'private' | 'shared'): string | undefined {
    const residency = descriptor.residency
    if (visibility === 'private' && !residency.local && !this.allowRemotePrivate) {
      return 'private scope may not leave local providers'
    }
    if (this.allowedRegions.length > 0 && !residency.local) {
      if (residency.region === undefined || !this.allowedRegions.includes(residency.region)) {
        return `region ${residency.region ?? '(undeclared)'} is not allowed`
      }
    }
    return undefined
  }

  private priorityOf(descriptor: MemoryProviderDescriptor): number {
    const index = this.providerPriority.indexOf(descriptor.id)
    if (index !== -1) return 1000 - index
    return descriptor.priority ?? 0
  }

  private async withTimeout<T>(promise: Promise<T>, providerId: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new MemoryFederationError(`${providerId} timed out after ${this.timeoutMs}ms`, 'PROVIDER_TIMEOUT'))
          }, this.timeoutMs)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private isExpiredOrOverAge(item: MemoryProviderItem, descriptor: MemoryProviderDescriptor, nowMs: number): boolean {
    const expires = parseTime(item.expiresAt ?? undefined)
    if (expires !== undefined && expires <= nowMs) return true
    const limits: number[] = []
    if (this.retentionMaxAgeDays > 0) limits.push(this.retentionMaxAgeDays)
    const providerLimit = descriptor.retention?.maxAgeDays
    if (providerLimit !== undefined && providerLimit > 0) limits.push(providerLimit)
    if (limits.length === 0) return false
    const updated = parseTime(item.updatedAt)
    if (updated === undefined) return false
    return nowMs - updated > Math.min(...limits) * 86_400_000
  }

  private aggregate(candidates: readonly RecallCandidate[]): { items: FederatedMemoryItem[]; conflicts: MemoryFederationConflict[] } {
    const byContent = new Map<string, RecallCandidate[]>()
    for (const candidate of candidates) {
      const key = normalizeContent(candidate.item.content)
      const existing = byContent.get(key)
      if (existing === undefined) byContent.set(key, [candidate])
      else existing.push(candidate)
    }
    const variants: MergedVariant[] = []
    for (const group of byContent.values()) {
      const merged = this.mergeVariant(group)
      if (merged !== undefined) variants.push(merged)
    }

    const byFact = new Map<string, MergedVariant[]>()
    const plain: MergedVariant[] = []
    for (const variant of variants) {
      if (variant.factKey === undefined) {
        plain.push(variant)
        continue
      }
      const existing = byFact.get(variant.factKey)
      if (existing === undefined) byFact.set(variant.factKey, [variant])
      else existing.push(variant)
    }
    const kept: MergedVariant[] = [...plain]
    const conflicts: MemoryFederationConflict[] = []
    for (const [factKey, group] of byFact) {
      const ranked = [...group].sort((left, right) => this.compareVariants(left, right, this.conflictStrategy))
      const winner = ranked[0]
      if (winner === undefined) continue
      if (ranked.length === 1) {
        kept.push(winner)
        continue
      }
      const losers = ranked.slice(1)
      const resolved = this.conflictStrategy !== 'union'
      conflicts.push({
        factKey,
        strategy: this.conflictStrategy,
        resolved,
        winner: toConflictCandidate(winner),
        losers: losers.map(toConflictCandidate),
      })
      if (resolved) kept.push(winner)
      else kept.push(...ranked)
    }
    kept.sort((left, right) => right.score - left.score
      || right.confidence - left.confidence
      || left.content.localeCompare(right.content))
    return { items: kept.map(toFederatedItem), conflicts }
  }

  private mergeVariant(group: readonly RecallCandidate[]): MergedVariant | undefined {
    const ranked = [...group].sort((left, right) => right.priority - left.priority
      || right.item.score - left.item.score
      || left.seq - right.seq)
    const primary = ranked[0]
    if (primary === undefined) return undefined
    let score = 0
    let confidence = 0
    let updatedMs = 0
    let updatedAt: string | undefined
    let expiresAt: string | null = null
    const tags = new Set<string>()
    let factKey: string | undefined
    for (const candidate of group) {
      score = Math.max(score, clamp01(candidate.item.score))
      confidence = Math.max(confidence, candidate.item.confidence === undefined ? 0.5 : clamp01(candidate.item.confidence))
      const updated = parseTime(candidate.item.updatedAt)
      if (updated !== undefined && updated > updatedMs) {
        updatedMs = updated
        updatedAt = candidate.item.updatedAt
      }
      const expires = candidate.item.expiresAt ?? null
      if (expires !== null) {
        const parsed = parseTime(expires)
        if (parsed !== undefined && (expiresAt === null || parsed < (parseTime(expiresAt) ?? Number.POSITIVE_INFINITY))) expiresAt = expires
      }
      for (const tag of candidate.item.tags ?? []) tags.add(tag)
      if (factKey === undefined && candidate.item.factKey !== undefined) factKey = candidate.item.factKey
    }
    return {
      content: primary.item.content,
      score,
      confidence,
      ...(updatedAt === undefined ? {} : { updatedAt }),
      updatedMs,
      expiresAt,
      tags: [...tags],
      ...(factKey === undefined ? {} : { factKey }),
      sources: group.map(candidate => ({ providerId: candidate.providerId, id: candidate.item.id, score: clamp01(candidate.item.score) })),
      priority: primary.priority,
      seq: primary.seq,
    }
  }

  private compareVariants(left: MergedVariant, right: MergedVariant, strategy: MemoryConflictStrategy): number {
    const recency = right.updatedMs - left.updatedMs
    const confidence = right.confidence - left.confidence
    const priority = right.priority - left.priority
    const seq = left.seq - right.seq
    if (strategy === 'recency') return recency || priority || confidence || seq
    if (strategy === 'confidence') return confidence || recency || priority || seq
    return priority || recency || confidence || seq
  }
}

function toConflictCandidate(variant: MergedVariant): MemoryFederationConflictCandidate {
  const source = variant.sources[0]
  return {
    providerId: source?.providerId ?? 'unknown',
    id: source?.id ?? 'unknown',
    content: variant.content,
    ...(variant.updatedAt === undefined ? {} : { updatedAt: variant.updatedAt }),
    confidence: variant.confidence,
  }
}

function toFederatedItem(variant: MergedVariant): FederatedMemoryItem {
  return {
    content: variant.content,
    score: variant.score,
    confidence: variant.confidence,
    ...(variant.updatedAt === undefined ? {} : { updatedAt: variant.updatedAt }),
    expiresAt: variant.expiresAt,
    tags: variant.tags,
    ...(variant.factKey === undefined ? {} : { factKey: variant.factKey }),
    sources: variant.sources,
  }
}
