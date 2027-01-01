/**
 * Native HTTP memory provider adapters for Mem0, RetainDB and Supermemory.
 *
 * Each adapter maps the MemoryProvider seam onto the vendor's public REST
 * surface through an injectable transport (default: global `fetch`), derives
 * tenant-scoped vendor identifiers from the request scope, and normalizes the
 * vendor response into provider items. Request paths follow each vendor's
 * published API reference at implementation time; a host pointing at a private
 * deployment or a newer API version can override `baseUrl`.
 *
 * @module @deepseek-ai/dsh-memory-provider/http-providers
 */

import { asRecord, metadataFactKey, numberField, recordArray, stringField } from './json.ts'
import {
  MemoryFederationError,
  type MemoryProvider,
  type MemoryProviderDescriptor,
  type MemoryProviderExplainRequest,
  type MemoryProviderExplanation,
  type MemoryProviderForgetRequest,
  type MemoryProviderForgetResult,
  type MemoryProviderItem,
  type MemoryProviderRecallRequest,
  type MemoryProviderRecallResult,
  type MemoryProviderRememberRequest,
  type MemoryProviderRememberResult,
  type MemoryProviderResidency,
  type MemoryProviderRetention,
  type MemoryProviderScope,
} from './types.ts'

/** One transport-level HTTP request issued by a native provider adapter. */
export interface MemoryHttpRequest {
  /** Absolute request URL. */
  readonly url: string
  /** HTTP method. */
  readonly method: 'GET' | 'POST' | 'DELETE' | 'PUT'
  /** Request headers, including vendor authorization. */
  readonly headers: Readonly<Record<string, string>>
  /** JSON request body when present. */
  readonly body?: string
}

/** One transport-level HTTP response returned to a native provider adapter. */
export interface MemoryHttpResponse {
  /** HTTP status code. */
  readonly status: number
  /** Raw response body text. */
  readonly body: string
}

/** Injectable HTTP transport so tests and embedded hosts can replace global fetch. */
export type MemoryHttpTransport = (request: MemoryHttpRequest) => Promise<MemoryHttpResponse>

/**
 * Default transport backed by global `fetch`.
 * @param request - Transport-level request.
 * @returns Status code and raw body text.
 */
export const defaultMemoryHttpTransport: MemoryHttpTransport = async (request) => {
  const response = await fetch(request.url, {
    method: request.method,
    headers: { ...request.headers },
    ...(request.body === undefined ? {} : { body: request.body }),
  })
  return { status: response.status, body: await response.text() }
}

function tenantUserKey(scope: MemoryProviderScope): string {
  return `${scope.tenantId}:${scope.userId}`
}

function tenantProjectKey(scope: MemoryProviderScope): string {
  return `${scope.tenantId}:${scope.projectId}`
}

async function send(
  transport: MemoryHttpTransport,
  providerId: string,
  request: MemoryHttpRequest,
  options: { allowNotFound?: boolean } = {},
): Promise<unknown> {
  let response: MemoryHttpResponse
  try {
    response = await transport(request)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new MemoryFederationError(`${providerId} transport error: ${message}`, 'PROVIDER_FAILURE')
  }
  if (response.status === 404 && options.allowNotFound === true) return undefined
  if (response.status < 200 || response.status >= 300) {
    throw new MemoryFederationError(`${providerId} HTTP ${response.status}`, 'PROVIDER_FAILURE')
  }
  const text = response.body.trim()
  if (text === '') return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    return parsed
  } catch {
    return text
  }
}

function jsonHeaders(authorization: string): Record<string, string> {
  return { Authorization: authorization, 'Content-Type': 'application/json' }
}

async function resolveForgetIds(provider: MemoryProvider, request: MemoryProviderForgetRequest): Promise<string[]> {
  if (request.ids !== undefined && request.ids.length > 0) return [...request.ids]
  if (request.query === undefined || request.query.trim() === '') return []
  const found = await provider.recall({ scope: request.scope, query: request.query, topK: 50 })
  return found.items.map(item => item.id)
}

/** Configuration of the native Mem0 platform adapter. */
export interface Mem0MemoryProviderConfig {
  /** Mem0 API key sent as `Authorization: Token <key>`. */
  readonly apiKey: string
  /** Provider id; defaults to `mem0`. */
  readonly id?: string
  /** API base URL; defaults to `https://api.mem0.ai`. */
  readonly baseUrl?: string
  /** Conflict priority (default 0). */
  readonly priority?: number
  /** Declared residency; defaults to `{ local: false }` (remote SaaS). */
  readonly residency?: MemoryProviderResidency
  /** Optional retention hints. */
  readonly retention?: MemoryProviderRetention
  /** Injectable transport; defaults to global fetch. */
  readonly transport?: MemoryHttpTransport
}

/**
 * Native Mem0 adapter over the Mem0 platform REST API
 * (`POST /v1/memories/`, `POST /v2/memories/search/`, `GET|DELETE /v1/memories/{id}/`).
 */
export class Mem0MemoryProvider implements MemoryProvider {
  /** Static descriptor advertising remote residency and every operation. */
  readonly descriptor: MemoryProviderDescriptor
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly transport: MemoryHttpTransport

  constructor(config: Mem0MemoryProviderConfig) {
    this.apiKey = config.apiKey
    this.baseUrl = (config.baseUrl ?? 'https://api.mem0.ai').replace(/\/+$/u, '')
    this.transport = config.transport ?? defaultMemoryHttpTransport
    this.descriptor = {
      id: config.id ?? 'mem0',
      kind: 'native',
      vendor: 'mem0',
      capabilities: { recall: true, remember: true, forget: true, explain: true },
      residency: config.residency ?? { local: false },
      ...(config.retention === undefined ? {} : { retention: config.retention }),
      priority: config.priority ?? 0,
    }
  }

  /**
   * Search Mem0 memories scoped to the tenant-prefixed user id.
   * @param request - tenant-scoped recall request.
   * @returns normalized provider items.
   */
  async recall(request: MemoryProviderRecallRequest): Promise<MemoryProviderRecallResult> {
    const payload = await send(this.transport, this.descriptor.id, {
      url: `${this.baseUrl}/v2/memories/search/`,
      method: 'POST',
      headers: jsonHeaders(`Token ${this.apiKey}`),
      body: JSON.stringify({
        query: request.query,
        user_id: tenantUserKey(request.scope),
        ...(request.topK === undefined ? {} : { limit: request.topK }),
      }),
    })
    const envelope = asRecord(payload)
    const list = Array.isArray(payload) ? payload : envelope?.['results'] ?? envelope?.['memories'] ?? []
    return { items: recordArray(list).map((entry, index) => mem0Item(entry, index)) }
  }

  /**
   * Add one memory to Mem0 for the tenant-prefixed user id.
   * @param request - tenant-scoped remember request.
   * @returns created memory id when Mem0 returned one.
   */
  async remember(request: MemoryProviderRememberRequest): Promise<MemoryProviderRememberResult> {
    const metadata: Record<string, string | number | boolean | null> = { ...(request.metadata ?? {}) }
    if (request.factKey !== undefined) metadata['factKey'] = request.factKey
    const payload = await send(this.transport, this.descriptor.id, {
      url: `${this.baseUrl}/v1/memories/`,
      method: 'POST',
      headers: jsonHeaders(`Token ${this.apiKey}`),
      body: JSON.stringify({
        messages: [{ role: 'user', content: request.content }],
        user_id: tenantUserKey(request.scope),
        ...(Object.keys(metadata).length === 0 ? {} : { metadata }),
      }),
    })
    const envelope = asRecord(payload)
    let id: string | null = stringField(envelope, 'id', 'memory_id') ?? null
    const results = recordArray(envelope?.['results'])
    if (id === null && results[0] !== undefined) id = stringField(results[0], 'id', 'memory_id') ?? null
    return { id, decision: envelope?.['success'] === false ? 'rejected' : 'created' }
  }

  /**
   * Delete Mem0 memories by id or by a recall query.
   * @param request - tenant-scoped forget request.
   * @returns ids deleted.
   */
  async forget(request: MemoryProviderForgetRequest): Promise<MemoryProviderForgetResult> {
    const ids = await resolveForgetIds(this, request)
    const forgottenIds: string[] = []
    for (const id of ids) {
      await send(this.transport, this.descriptor.id, {
        url: `${this.baseUrl}/v1/memories/${encodeURIComponent(id)}/`,
        method: 'DELETE',
        headers: jsonHeaders(`Token ${this.apiKey}`),
      })
      forgottenIds.push(id)
    }
    return { forgottenIds }
  }

  /**
   * Explain one Mem0 memory, returning null on HTTP 404.
   * @param request - tenant-scoped explain request.
   * @returns explanation or null.
   */
  async explain(request: MemoryProviderExplainRequest): Promise<MemoryProviderExplanation | null> {
    const payload = await send(this.transport, this.descriptor.id, {
      url: `${this.baseUrl}/v1/memories/${encodeURIComponent(request.id)}/`,
      method: 'GET',
      headers: jsonHeaders(`Token ${this.apiKey}`),
    }, { allowNotFound: true })
    const entry = asRecord(payload)
    if (entry === undefined) return null
    const metadata = entry['metadata']
    return {
      id: stringField(entry, 'id', 'memory_id') ?? request.id,
      content: stringField(entry, 'memory', 'content', 'text') ?? null,
      residency: this.descriptor.residency,
      ...(this.descriptor.retention === undefined ? {} : { retention: this.descriptor.retention }),
      ...(metadata === undefined ? {} : { provenance: { metadata } }),
      summary: `Stored in Mem0 as memory ${request.id}.`,
    }
  }

}

function mem0Item(entry: Record<string, unknown>, index: number): MemoryProviderItem {
  const metadata = entry['metadata']
  const factKey = metadataFactKey(metadata)
  const confidence = numberField(entry, 'confidence')
  const importance = numberField(entry, 'importance')
  const updatedAt = stringField(entry, 'updated_at', 'updatedAt')
  return {
    id: stringField(entry, 'id', 'memory_id') ?? `mem0-${index}`,
    content: stringField(entry, 'memory', 'content', 'text') ?? '',
    score: numberField(entry, 'score') ?? 0,
    ...(confidence === undefined ? {} : { confidence }),
    ...(importance === undefined ? {} : { importance }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(factKey === undefined ? {} : { factKey }),
    ...(metadata === undefined ? {} : { provenance: { metadata } }),
  }
}

/** Configuration of the native RetainDB adapter. */
export interface RetainDbMemoryProviderConfig {
  /** RetainDB API key sent as `Authorization: Bearer <key>`. */
  readonly apiKey: string
  /** Provider id; defaults to `retaindb`. */
  readonly id?: string
  /** API base URL; defaults to `https://api.retaindb.com`. */
  readonly baseUrl?: string
  /** Fixed project scope; defaults to `<tenantId>:<projectId>` from the request scope. */
  readonly project?: string
  /** Conflict priority (default 0). */
  readonly priority?: number
  /** Declared residency; defaults to `{ local: false }` (remote SaaS). */
  readonly residency?: MemoryProviderResidency
  /** Optional retention hints. */
  readonly retention?: MemoryProviderRetention
  /** Injectable transport; defaults to global fetch. */
  readonly transport?: MemoryHttpTransport
}

/**
 * Native RetainDB adapter over the RetainDB memory API
 * (`POST /v1/memory`, `POST /v1/memory/search`, `GET|DELETE /v1/memory/{id}`).
 */
export class RetainDbMemoryProvider implements MemoryProvider {
  /** Static descriptor advertising remote residency and every operation. */
  readonly descriptor: MemoryProviderDescriptor
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly project: string | undefined
  private readonly transport: MemoryHttpTransport

  constructor(config: RetainDbMemoryProviderConfig) {
    this.apiKey = config.apiKey
    this.baseUrl = (config.baseUrl ?? 'https://api.retaindb.com').replace(/\/+$/u, '')
    this.project = config.project
    this.transport = config.transport ?? defaultMemoryHttpTransport
    this.descriptor = {
      id: config.id ?? 'retaindb',
      kind: 'native',
      vendor: 'retaindb',
      capabilities: { recall: true, remember: true, forget: true, explain: true },
      residency: config.residency ?? { local: false },
      ...(config.retention === undefined ? {} : { retention: config.retention }),
      priority: config.priority ?? 0,
    }
  }

  /**
   * Search RetainDB memories.
   * @param request - tenant-scoped recall request.
   * @returns normalized provider items.
   */
  async recall(request: MemoryProviderRecallRequest): Promise<MemoryProviderRecallResult> {
    const payload = await send(this.transport, this.descriptor.id, {
      url: `${this.baseUrl}/v1/memory/search`,
      method: 'POST',
      headers: jsonHeaders(`Bearer ${this.apiKey}`),
      body: JSON.stringify({
        project: this.projectFor(request.scope),
        user_id: tenantUserKey(request.scope),
        query: request.query,
        include_pending: true,
        ...(request.topK === undefined ? {} : { top_k: request.topK }),
      }),
    })
    const envelope = asRecord(payload)
    return { items: recordArray(envelope?.['results']).map((entry, index) => retainDbItem(entry, index)) }
  }

  /**
   * Store one memory in RetainDB.
   * @param request - tenant-scoped remember request.
   * @returns created decision (RetainDB writes asynchronously and returns a trace id, not a memory id).
   */
  async remember(request: MemoryProviderRememberRequest): Promise<MemoryProviderRememberResult> {
    const payload = await send(this.transport, this.descriptor.id, {
      url: `${this.baseUrl}/v1/memory`,
      method: 'POST',
      headers: jsonHeaders(`Bearer ${this.apiKey}`),
      body: JSON.stringify({
        project: this.projectFor(request.scope),
        user_id: tenantUserKey(request.scope),
        content: request.content,
        ...(request.kind === undefined ? {} : { memory_type: request.kind }),
        ...(request.factKey === undefined ? {} : { metadata: { factKey: request.factKey } }),
      }),
    })
    const envelope = asRecord(payload)
    return { id: null, decision: envelope?.['success'] === false ? 'rejected' : 'created' }
  }

  /**
   * Delete RetainDB memories by id or by a recall query.
   * @param request - tenant-scoped forget request.
   * @returns ids deleted.
   */
  async forget(request: MemoryProviderForgetRequest): Promise<MemoryProviderForgetResult> {
    const ids = await resolveForgetIds(this, request)
    const forgottenIds: string[] = []
    for (const id of ids) {
      await send(this.transport, this.descriptor.id, {
        url: `${this.baseUrl}/v1/memory/${encodeURIComponent(id)}`,
        method: 'DELETE',
        headers: jsonHeaders(`Bearer ${this.apiKey}`),
      })
      forgottenIds.push(id)
    }
    return { forgottenIds }
  }

  /**
   * Explain one RetainDB memory, returning null on HTTP 404.
   * @param request - tenant-scoped explain request.
   * @returns explanation or null.
   */
  async explain(request: MemoryProviderExplainRequest): Promise<MemoryProviderExplanation | null> {
    const payload = await send(this.transport, this.descriptor.id, {
      url: `${this.baseUrl}/v1/memory/${encodeURIComponent(request.id)}`,
      method: 'GET',
      headers: jsonHeaders(`Bearer ${this.apiKey}`),
    }, { allowNotFound: true })
    const entry = asRecord(payload)
    if (entry === undefined) return null
    const memory = asRecord(entry['memory']) ?? entry
    return {
      id: stringField(memory, 'id') ?? request.id,
      content: stringField(memory, 'content', 'memory', 'text') ?? null,
      residency: this.descriptor.residency,
      ...(this.descriptor.retention === undefined ? {} : { retention: this.descriptor.retention }),
      ...(stringField(memory, 'memory_type') === undefined ? {} : { provenance: { memoryType: stringField(memory, 'memory_type') } }),
      summary: `Stored in RetainDB as memory ${request.id}.`,
    }
  }

  private projectFor(scope: MemoryProviderScope): string {
    return this.project ?? tenantProjectKey(scope)
  }

}

function retainDbItem(entry: Record<string, unknown>, index: number): MemoryProviderItem {
  const memory = asRecord(entry['memory']) ?? entry
  const score = numberField(entry, 'score') ?? numberField(memory, 'score') ?? 0
  const updatedAt = stringField(memory, 'updated_at', 'updatedAt')
  const factKey = metadataFactKey(memory['metadata'])
  return {
    id: stringField(memory, 'id', 'memoryId', 'memory_id') ?? `retaindb-${index}`,
    content: stringField(memory, 'content', 'memory', 'text') ?? '',
    score,
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(factKey === undefined ? {} : { factKey }),
  }
}

/** Configuration of the native Supermemory adapter. */
export interface SupermemoryMemoryProviderConfig {
  /** Supermemory API key sent as `Authorization: Bearer <key>`. */
  readonly apiKey: string
  /** Provider id; defaults to `supermemory`. */
  readonly id?: string
  /** API base URL; defaults to `https://api.supermemory.ai`. */
  readonly baseUrl?: string
  /** Conflict priority (default 0). */
  readonly priority?: number
  /** Declared residency; defaults to `{ local: false }` (remote SaaS). */
  readonly residency?: MemoryProviderResidency
  /** Optional retention hints. */
  readonly retention?: MemoryProviderRetention
  /** Injectable transport; defaults to global fetch. */
  readonly transport?: MemoryHttpTransport
}

/**
 * Native Supermemory adapter over the Supermemory v3 API
 * (`POST /v3/memories`, `POST /v3/search`, `GET|DELETE /v3/memories/{id}`).
 */
export class SupermemoryMemoryProvider implements MemoryProvider {
  /** Static descriptor advertising remote residency and every operation. */
  readonly descriptor: MemoryProviderDescriptor
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly transport: MemoryHttpTransport

  constructor(config: SupermemoryMemoryProviderConfig) {
    this.apiKey = config.apiKey
    this.baseUrl = (config.baseUrl ?? 'https://api.supermemory.ai').replace(/\/+$/u, '')
    this.transport = config.transport ?? defaultMemoryHttpTransport
    this.descriptor = {
      id: config.id ?? 'supermemory',
      kind: 'native',
      vendor: 'supermemory',
      capabilities: { recall: true, remember: true, forget: true, explain: true },
      residency: config.residency ?? { local: false },
      ...(config.retention === undefined ? {} : { retention: config.retention }),
      priority: config.priority ?? 0,
    }
  }

  /**
   * Search Supermemory memories filtered by tenant-scoped container tags.
   * @param request - tenant-scoped recall request.
   * @returns normalized provider items.
   */
  async recall(request: MemoryProviderRecallRequest): Promise<MemoryProviderRecallResult> {
    const payload = await send(this.transport, this.descriptor.id, {
      url: `${this.baseUrl}/v3/search`,
      method: 'POST',
      headers: jsonHeaders(`Bearer ${this.apiKey}`),
      body: JSON.stringify({
        q: request.query,
        containerTags: this.containerTags(request.scope),
        ...(request.topK === undefined ? {} : { limit: request.topK }),
      }),
    })
    const envelope = asRecord(payload)
    return { items: recordArray(envelope?.['results']).map((entry, index) => supermemoryItem(entry, index)) }
  }

  /**
   * Add one memory to Supermemory with tenant-scoped container tags.
   * @param request - tenant-scoped remember request.
   * @returns created memory id when Supermemory returned one.
   */
  async remember(request: MemoryProviderRememberRequest): Promise<MemoryProviderRememberResult> {
    const metadata: Record<string, string | number | boolean | null> = { ...(request.metadata ?? {}) }
    if (request.factKey !== undefined) metadata['factKey'] = request.factKey
    const payload = await send(this.transport, this.descriptor.id, {
      url: `${this.baseUrl}/v3/memories`,
      method: 'POST',
      headers: jsonHeaders(`Bearer ${this.apiKey}`),
      body: JSON.stringify({
        content: request.content,
        containerTags: this.containerTags(request.scope),
        ...(Object.keys(metadata).length === 0 ? {} : { metadata }),
      }),
    })
    const envelope = asRecord(payload)
    const id = stringField(envelope, 'id', 'memoryId') ?? null
    return { id, decision: envelope?.['success'] === false ? 'rejected' : 'created' }
  }

  /**
   * Delete Supermemory memories by id or by a search query.
   * @param request - tenant-scoped forget request.
   * @returns ids deleted.
   */
  async forget(request: MemoryProviderForgetRequest): Promise<MemoryProviderForgetResult> {
    const ids = await resolveForgetIds(this, request)
    const forgottenIds: string[] = []
    for (const id of ids) {
      await send(this.transport, this.descriptor.id, {
        url: `${this.baseUrl}/v3/memories/${encodeURIComponent(id)}`,
        method: 'DELETE',
        headers: jsonHeaders(`Bearer ${this.apiKey}`),
      })
      forgottenIds.push(id)
    }
    return { forgottenIds }
  }

  /**
   * Explain one Supermemory memory, returning null on HTTP 404.
   * @param request - tenant-scoped explain request.
   * @returns explanation or null.
   */
  async explain(request: MemoryProviderExplainRequest): Promise<MemoryProviderExplanation | null> {
    const payload = await send(this.transport, this.descriptor.id, {
      url: `${this.baseUrl}/v3/memories/${encodeURIComponent(request.id)}`,
      method: 'GET',
      headers: jsonHeaders(`Bearer ${this.apiKey}`),
    }, { allowNotFound: true })
    const entry = asRecord(payload)
    if (entry === undefined) return null
    const memory = asRecord(entry['memory']) ?? entry
    return {
      id: stringField(memory, 'id', 'memoryId') ?? request.id,
      content: stringField(memory, 'content', 'memory', 'text') ?? null,
      residency: this.descriptor.residency,
      ...(this.descriptor.retention === undefined ? {} : { retention: this.descriptor.retention }),
      summary: `Stored in Supermemory as memory ${request.id}.`,
    }
  }

  private containerTags(scope: MemoryProviderScope): string[] {
    return [tenantUserKey(scope), tenantProjectKey(scope)]
  }

}

function supermemoryItem(entry: Record<string, unknown>, index: number): MemoryProviderItem {
  const chunks = recordArray(entry['chunks'])
  const relevant = chunks.find(chunk => chunk['isRelevant'] === true) ?? chunks[0]
  const content = stringField(entry, 'content', 'memory', 'text')
    ?? (relevant === undefined ? undefined : stringField(relevant, 'content', 'text'))
    ?? stringField(entry, 'title')
    ?? ''
  const score = (relevant === undefined ? undefined : numberField(relevant, 'score')) ?? numberField(entry, 'score') ?? 0
  const updatedAt = stringField(entry, 'updatedAt', 'updated_at')
  return {
    id: stringField(entry, 'id', 'memoryId') ?? stringField(entry, 'documentId') ?? `supermemory-${index}`,
    content,
    score,
    ...(updatedAt === undefined ? {} : { updatedAt }),
  }
}
