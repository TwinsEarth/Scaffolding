/**
 * Generic MCP memory provider adapter: maps the four federated operations onto
 * tools exposed by one MCP server, so any MCP-accessible memory service (for
 * example a Mem0, RetainDB or Supermemory MCP bridge) joins the federation
 * without a native vendor client.
 *
 * @module @deepseek-ai/dsh-memory-provider/mcp-provider
 */

import { asRecord, numberField, recordArray, scopeToJson, stringField } from './json.ts'
import type {
  MemoryProvider,
  MemoryProviderCapabilities,
  MemoryProviderDecision,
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
  MemoryProviderResidency,
  MemoryProviderRetention,
} from './types.ts'

/** Structural MCP client: one `callTool(name, args)` method, e.g. an MCP tool invoker from the host's MCP manager. */
export interface McpToolCallClient {
  /**
   * Invoke one MCP tool with JSON arguments.
   * @param name - Tool name advertised by the MCP server.
   * @param args - JSON arguments object.
   * @returns Raw tool result payload.
   */
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>
}

/** Tool names an MCP memory server exposes for the four federated operations. */
export interface McpMemoryProviderTools {
  /** Required recall tool, e.g. `memory_search`. */
  readonly recall: string
  /** Optional remember tool, e.g. `memory_add`. */
  readonly remember?: string
  /** Optional forget tool, e.g. `memory_delete`. */
  readonly forget?: string
  /** Optional explain tool, e.g. `memory_get`. */
  readonly explain?: string
}

/** Configuration of one MCP-backed memory provider. */
export interface McpMemoryProviderConfig {
  /** Stable provider id; unique inside one federation. */
  readonly id: string
  /** Vendor label; defaults to the provider id. */
  readonly vendor?: string
  /** Optional adapter version. */
  readonly version?: string
  /** Conflict priority (default 0). */
  readonly priority?: number
  /** Declared data residency; MCP servers reached over the network should set `local: false`. */
  readonly residency: MemoryProviderResidency
  /** Optional retention hints. */
  readonly retention?: MemoryProviderRetention
  /** MCP client used to call the memory server's tools. */
  readonly client: McpToolCallClient
  /** Tool names for the federated operations. */
  readonly tools: McpMemoryProviderTools
}

const DECISIONS: ReadonlySet<string> = new Set(['created', 'merged', 'updated', 'duplicate', 'rejected', 'quarantined'])

/**
 * MCP adapter implementing the MemoryProvider seam over a tool-calling MCP client.
 * Result parsing accepts bare arrays and `items` / `results` / `memories` envelopes.
 */
export class McpMemoryProvider implements MemoryProvider {
  /** Static descriptor derived from the configured tool set and residency. */
  readonly descriptor: MemoryProviderDescriptor
  private readonly config: McpMemoryProviderConfig

  constructor(config: McpMemoryProviderConfig) {
    this.config = config
    const capabilities: MemoryProviderCapabilities = {
      recall: true,
      remember: config.tools.remember !== undefined,
      forget: config.tools.forget !== undefined,
      explain: config.tools.explain !== undefined,
    }
    this.descriptor = {
      id: config.id,
      kind: 'mcp',
      vendor: config.vendor ?? config.id,
      ...(config.version === undefined ? {} : { version: config.version }),
      capabilities,
      residency: config.residency,
      ...(config.retention === undefined ? {} : { retention: config.retention }),
      priority: config.priority ?? 0,
    }
  }

  /**
   * Call the recall tool and normalize its payload into provider items.
   * @param request - tenant-scoped recall request.
   * @returns normalized items.
   */
  async recall(request: MemoryProviderRecallRequest): Promise<MemoryProviderRecallResult> {
    const raw = await this.config.client.callTool(this.config.tools.recall, {
      scope: scopeToJson(request.scope),
      query: request.query,
      ...(request.topK === undefined ? {} : { topK: request.topK }),
      ...(request.kinds === undefined ? {} : { kinds: [...request.kinds] }),
      ...(request.tags === undefined ? {} : { tags: [...request.tags] }),
      ...(request.minScore === undefined ? {} : { minScore: request.minScore }),
    })
    const envelope = asRecord(raw)
    const list = Array.isArray(raw)
      ? raw
      : envelope?.['items'] ?? envelope?.['results'] ?? envelope?.['memories'] ?? []
    return { items: recordArray(list).map((entry, index) => this.itemFromRaw(entry, index)) }
  }

  /**
   * Call the remember tool and normalize its decision.
   * @param request - tenant-scoped remember request.
   * @returns provider decision and id.
   */
  async remember(request: MemoryProviderRememberRequest): Promise<MemoryProviderRememberResult> {
    const tool = this.config.tools.remember
    if (tool === undefined) return { id: null, decision: 'rejected', reasons: ['remember tool is not configured'] }
    const raw = await this.config.client.callTool(tool, {
      scope: scopeToJson(request.scope),
      content: request.content,
      ...(request.kind === undefined ? {} : { kind: request.kind }),
      ...(request.tags === undefined ? {} : { tags: [...request.tags] }),
      ...(request.importance === undefined ? {} : { importance: request.importance }),
      ...(request.confidence === undefined ? {} : { confidence: request.confidence }),
      ...(request.expiresAt === undefined ? {} : { expiresAt: request.expiresAt }),
      ...(request.factKey === undefined ? {} : { factKey: request.factKey }),
      ...(request.metadata === undefined ? {} : { metadata: { ...request.metadata } }),
    })
    const envelope = asRecord(raw)
    const id = stringField(envelope, 'id', 'memoryId', 'memory_id') ?? null
    const rawDecision = stringField(envelope, 'decision', 'status')
    let decision: MemoryProviderDecision = 'created'
    if (rawDecision !== undefined && DECISIONS.has(rawDecision)) decision = rawDecision as MemoryProviderDecision
    else if (envelope?.['success'] === false) decision = 'rejected'
    return { id, decision }
  }

  /**
   * Call the forget tool and normalize the forgotten id list.
   * @param request - tenant-scoped forget request.
   * @returns forgotten record ids.
   */
  async forget(request: MemoryProviderForgetRequest): Promise<MemoryProviderForgetResult> {
    const tool = this.config.tools.forget
    if (tool === undefined) return { forgottenIds: [] }
    const raw = await this.config.client.callTool(tool, {
      scope: scopeToJson(request.scope),
      ...(request.ids === undefined ? {} : { ids: [...request.ids] }),
      ...(request.query === undefined ? {} : { query: request.query }),
      reason: request.reason,
    })
    const envelope = asRecord(raw)
    const list = Array.isArray(raw)
      ? raw
      : envelope?.['forgottenIds'] ?? envelope?.['deletedIds'] ?? envelope?.['ids'] ?? []
    if (Array.isArray(list)) return { forgottenIds: list.filter((entry): entry is string => typeof entry === 'string') }
    return { forgottenIds: [] }
  }

  /**
   * Call the explain tool and normalize the provenance answer.
   * @param request - tenant-scoped explain request.
   * @returns explanation, or null when the tool reports no record.
   */
  async explain(request: MemoryProviderExplainRequest): Promise<MemoryProviderExplanation | null> {
    const tool = this.config.tools.explain
    if (tool === undefined) return null
    const raw = await this.config.client.callTool(tool, { scope: scopeToJson(request.scope), id: request.id })
    const envelope = asRecord(raw)
    if (envelope === undefined || envelope['found'] === false) return null
    const content = stringField(envelope, 'content', 'memory', 'text') ?? null
    const provenance = asRecord(envelope['provenance'])
    return {
      id: stringField(envelope, 'id', 'memoryId', 'memory_id') ?? request.id,
      content,
      residency: this.descriptor.residency,
      ...(this.descriptor.retention === undefined ? {} : { retention: this.descriptor.retention }),
      ...(provenance === undefined ? {} : { provenance }),
      summary: stringField(envelope, 'summary') ?? `Explanation returned by MCP provider ${this.descriptor.id}.`,
    }
  }

  private itemFromRaw(entry: Record<string, unknown>, index: number): MemoryProviderItem {
    const confidence = numberField(entry, 'confidence')
    const importance = numberField(entry, 'importance')
    const updatedAt = stringField(entry, 'updatedAt', 'updated_at')
    const expiresAtRaw = entry['expiresAt'] ?? entry['expires_at']
    const expiresAt = typeof expiresAtRaw === 'string' ? expiresAtRaw : null
    const tagsRaw = Array.isArray(entry['tags']) ? entry['tags'].filter((tag): tag is string => typeof tag === 'string') : undefined
    const factKey = stringField(entry, 'factKey', 'fact_key')
    const provenance = asRecord(entry['provenance'])
    return {
      id: stringField(entry, 'id', 'memoryId', 'memory_id') ?? `mcp-${index}`,
      content: stringField(entry, 'content', 'memory', 'text') ?? '',
      score: numberField(entry, 'score', 'relevance') ?? 0,
      ...(confidence === undefined ? {} : { confidence }),
      ...(importance === undefined ? {} : { importance }),
      ...(updatedAt === undefined ? {} : { updatedAt }),
      ...(expiresAt === null ? {} : { expiresAt }),
      ...(tagsRaw === undefined ? {} : { tags: tagsRaw }),
      ...(factKey === undefined ? {} : { factKey }),
      ...(provenance === undefined ? {} : { provenance }),
    }
  }
}
