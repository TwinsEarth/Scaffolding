/**
 * Unified trace specification and store covering turn, step, tool, model,
 * memory, approval and delivery with W3C Trace Context and secret redaction.
 *
 * @module @deepseek-ai/dsh-control-plane/trace
 */

import { randomBytes, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { canonicalJson, sha256Hex } from '@deepseek-ai/dsh-extension-trust'
import {
  ControlPlaneError,
  type StartSpanOptions,
  type TraceAttributeValue,
  type TraceContext,
  type TraceCoverage,
  type TraceDomain,
  type TraceEvent,
  type TraceEventInput,
  type TraceFilter,
  type TraceStatus,
  type TraceStoreStats,
} from './types.ts'

/** All seven domains required by the unified trace specification. */
export const REQUIRED_TRACE_DOMAINS: readonly TraceDomain[] = [
  'turn',
  'step',
  'tool',
  'model',
  'memory',
  'approval',
  'delivery',
]

const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/u
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/u
const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u
const SENSITIVE_KEY_PATTERN = new RegExp(
  'token|secret|password|passwd|api[-_]?key|authorization|cookie|' + 'credential|private[-_]?key|session[-_]?id|signing',
  'i',
)
const SCRUB_PATTERNS: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{6,}/gu,
  /gh[pousr]_[A-Za-z0-9]{10,}/gu,
  /xox[baprs]-[A-Za-z0-9-]{10,}/gu,
  /\b(?:Basic|Bearer)\s+[0-9A-Z._~/+=-]{4,}/giu,
  /\b(?:password|passwd|api_key|apikey|token|secret)=[^\s&;]{2,}/giu,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu,
]

/**
 * Generate a 32-hex W3C trace id (non-zero).
 * @returns Lowercase hex trace id.
 */
export function createTraceId(): string {
  return randomBytes(16).toString('hex')
}

/**
 * Generate a 16-hex W3C span id (non-zero).
 * @returns Lowercase hex span id.
 */
export function createSpanId(): string {
  return randomBytes(8).toString('hex')
}

/**
 * Format a W3C `traceparent` header value.
 * @param context - trace context carrying traceId and spanId.
 * @returns `00-<traceId>-<spanId>-<flags>` string.
 */
export function formatTraceparent(context: { readonly traceId: string; readonly spanId: string; readonly traceFlags?: string }): string {
  const traceId = context.traceId.toLowerCase()
  const spanId = context.spanId.toLowerCase()
  const flags = (context.traceFlags ?? '01').toLowerCase()
  if (!TRACE_ID_PATTERN.test(traceId) || traceId === '0'.repeat(32)
    || !SPAN_ID_PATTERN.test(spanId) || spanId === '0'.repeat(16)
    || !/^[0-9a-f]{2}$/u.test(flags)) {
    throw new ControlPlaneError('Cannot format invalid W3C trace context', 'STATE_CORRUPT')
  }
  return `00-${traceId}-${spanId}-${flags}`
}

/**
 * Parse a W3C `traceparent` header, returning undefined on malformed input.
 * @param header - raw header value.
 * @returns Parsed trace context or undefined.
 */
export function parseTraceparent(header: string): TraceContext | undefined {
  const trimmed = header.trim()
  const match = TRACEPARENT_PATTERN.exec(trimmed)
  if (match === null) return undefined
  const version = match[1] ?? ''
  const traceId = match[2] ?? ''
  const spanId = match[3] ?? ''
  const flags = match[4] ?? ''
  if (version === 'ff' || traceId === '0'.repeat(32) || spanId === '0'.repeat(16)) return undefined
  return { traceId, spanId, traceFlags: flags }
}

function scrubText(text: string): string {
  let out = text
  for (const pattern of SCRUB_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]')
  }
  return out
}

function safeJsonStringify(value: unknown): string {
  try {
    return canonicalJson(value)
  } catch {
    return String(value)
  }
}

/**
 * Redact trace attributes: sensitive keys become `[REDACTED]`, known secret
 * patterns inside strings are masked, strings are length-capped, and nested
 * objects are replaced by digest fingerprints (never serialized verbatim).
 * @param input - raw attributes.
 * @param options - redaction switch and maximum string length.
 * @returns Scalar attribute map safe for persistence and telemetry export.
 */
export function redactTraceAttributes(
  input: Record<string, unknown> | undefined,
  options: { readonly enabled: boolean; readonly maxLength: number },
): Record<string, TraceAttributeValue> {
  const out: Record<string, TraceAttributeValue> = {}
  if (input === undefined) return out
  const maxLength = Math.max(16, options.maxLength)
  for (const [key, value] of Object.entries(input)) {
    if (options.enabled && SENSITIVE_KEY_PATTERN.test(key)) {
      out[key] = '[REDACTED]'
      continue
    }
    if (value === null || value === undefined) continue
    if (typeof value === 'boolean') {
      out[key] = value
      continue
    }
    if (typeof value === 'number') {
      out[key] = Number.isFinite(value) ? value : String(value)
      continue
    }
    if (typeof value === 'string') {
      const cleaned = options.enabled ? scrubText(value) : value
      out[key] = cleaned.length > maxLength ? `${cleaned.slice(0, maxLength)}...[truncated]` : cleaned
      continue
    }
    const digest = sha256Hex(safeJsonStringify(value)).slice(0, 16)
    out[key] = `[complex sha256:${digest}]`
  }
  return out
}

function isTraceDomain(value: unknown): value is TraceDomain {
  return typeof value === 'string' && (REQUIRED_TRACE_DOMAINS as readonly string[]).includes(value)
}

function isTraceStatus(value: unknown): value is TraceStatus {
  return value === 'ok' || value === 'error' || value === 'denied' || value === 'timeout' || value === 'cancelled'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseStoredTrace(raw: unknown): TraceEvent | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw['id'] !== 'string' || typeof raw['traceId'] !== 'string' || typeof raw['spanId'] !== 'string') return undefined
  if (!isTraceDomain(raw['domain']) || (raw['phase'] !== 'span' && raw['phase'] !== 'event')) return undefined
  if (typeof raw['name'] !== 'string' || !isTraceStatus(raw['status']) || typeof raw['at'] !== 'string') return undefined
  const attrs: Record<string, TraceAttributeValue> = {}
  if (isRecord(raw['attributes'])) {
    for (const [k, v] of Object.entries(raw['attributes'])) {
      if (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) attrs[k] = v
    }
  }
  return {
    id: raw['id'],
    traceId: raw['traceId'],
    spanId: raw['spanId'],
    parentSpanId: typeof raw['parentSpanId'] === 'string' ? raw['parentSpanId'] : null,
    domain: raw['domain'],
    phase: raw['phase'],
    name: raw['name'],
    status: raw['status'],
    at: raw['at'],
    durationMs: typeof raw['durationMs'] === 'number' && Number.isFinite(raw['durationMs']) ? raw['durationMs'] : null,
    sessionId: typeof raw['sessionId'] === 'string' ? raw['sessionId'] : null,
    turnId: typeof raw['turnId'] === 'string' ? raw['turnId'] : null,
    attributes: attrs,
  }
}

/** Handle for one active trace span. */
export class TraceSpan {
  /** W3C trace id shared by all child spans. */
  readonly traceId: string
  /** Span id of this span. */
  readonly spanId: string
  /** Parent span id or null for root spans. */
  readonly parentSpanId: string | null
  /** Trace domain of this span. */
  readonly domain: TraceDomain
  /** Span operation name. */
  readonly name: string

  private readonly store: UnifiedTraceStore
  private readonly startedAtMs: number
  private readonly sessionId: string | null
  private readonly turnId: string | null
  private extraAttributes: Record<string, unknown>
  private ended: TraceEvent | undefined

  /**
   * Construct a span handle (prefer `UnifiedTraceStore.startSpan`).
   * @param store - owning trace store.
   * @param init - span identity and attributes.
   */
  constructor(
    store: UnifiedTraceStore,
    init: {
      traceId: string
      spanId: string
      parentSpanId: string | null
      domain: TraceDomain
      name: string
      sessionId: string | null
      turnId: string | null
      attributes?: Record<string, unknown>
    },
  ) {
    this.store = store
    this.traceId = init.traceId
    this.spanId = init.spanId
    this.parentSpanId = init.parentSpanId
    this.domain = init.domain
    this.name = init.name
    this.sessionId = init.sessionId
    this.turnId = init.turnId
    this.extraAttributes = { ...(init.attributes ?? {}) }
    this.startedAtMs = Date.now()
  }

  /**
   * Return W3C `traceparent` header string for propagating this span to child calls.
   * @returns `00-...` traceparent string.
   */
  traceparent(): string {
    return formatTraceparent({ traceId: this.traceId, spanId: this.spanId, traceFlags: '01' })
  }

  /**
   * Merge additional attributes into the span (redacted on `end`).
   * @param attributes - attributes to merge.
   */
  addAttributes(attributes: Record<string, unknown>): void {
    if (this.ended !== undefined) return
    Object.assign(this.extraAttributes, attributes)
  }

  /**
   * Start a child span inheriting `traceId` and using this span as `parentSpanId`.
   * @param domain - child span trace domain.
   * @param name - child span operation name.
   * @param attributes - initial child attributes.
   * @returns Child span handle.
   */
  child(domain: TraceDomain, name: string, attributes?: Record<string, unknown>): TraceSpan {
    const merged: Record<string, unknown> = { ...this.extraAttributes, ...(attributes ?? {}) }
    return this.store.startSpan(domain, name, {
      traceId: this.traceId,
      parentSpanId: this.spanId,
      ...(this.sessionId === null ? {} : { sessionId: this.sessionId }),
      ...(this.turnId === null ? {} : { turnId: this.turnId }),
      attributes: merged,
    })
  }

  /**
   * End the span and record one span event (idempotent: repeated calls return the first event).
   * @param status - terminal span status, defaults to `ok`.
   * @param attributes - final attributes merged over previous attributes.
   * @returns Recorded span trace event.
   */
  end(status: TraceStatus = 'ok', attributes?: Record<string, unknown>): TraceEvent {
    if (this.ended !== undefined) return this.ended
    const durationMs = Math.max(0, Date.now() - this.startedAtMs)
    const event = this.store.recordInternal({
      domain: this.domain,
      phase: 'span',
      name: this.name,
      status,
      traceId: this.traceId,
      spanId: this.spanId,
      parentSpanId: this.parentSpanId,
      sessionId: this.sessionId,
      turnId: this.turnId,
      durationMs,
      attributes: { ...this.extraAttributes, ...(attributes ?? {}) },
    })
    this.ended = event
    return event
  }
}

/** Persistent unified trace store with in-memory ring buffer. */
export class UnifiedTraceStore {
  private readonly filePath: string
  private readonly persist: boolean
  private readonly redact: boolean
  private readonly maxAttributeLength: number
  private readonly maxInMemory: number
  private readonly events: TraceEvent[] = []
  private droppedLines = 0

  /**
   * Construct store and load persisted tail from `<dataDir>/trace.jsonl` if enabled.
   * @param options - persistence and redaction options.
   */
  constructor(options: {
    readonly dataDir: string
    readonly persistTraces: boolean
    readonly redactAttributes: boolean
    readonly maxAttributeLength: number
    readonly maxInMemoryTraces: number
  }) {
    mkdirSync(options.dataDir, { recursive: true })
    this.filePath = join(options.dataDir, 'trace.jsonl')
    this.persist = options.persistTraces
    this.redact = options.redactAttributes
    this.maxAttributeLength = options.maxAttributeLength
    this.maxInMemory = Math.max(16, Math.floor(options.maxInMemoryTraces))
    this.loadPersisted()
  }

  private loadPersisted(): void {
    if (!this.persist || !existsSync(this.filePath)) return
    const content = readFileSync(this.filePath, 'utf8')
    const lines = content.split('\n')
    for (const line of lines) {
      if (line.trim() === '') continue
      try {
        const rawEvent: unknown = JSON.parse(line)
        const event = parseStoredTrace(rawEvent)
        if (event === undefined) {
          this.droppedLines += 1
          continue
        }
        this.events.push(event)
      } catch {
        this.droppedLines += 1
      }
    }
    if (this.events.length > this.maxInMemory) {
      this.events.splice(0, this.events.length - this.maxInMemory)
    }
  }

  /**
   * Internal recording used by span handles and point events.
   * @param entry - normalized entry fields before redaction.
   * @returns Recorded trace event.
   */
  recordInternal(entry: {
    domain: TraceDomain
    phase: 'span' | 'event'
    name: string
    status: TraceStatus
    traceId: string
    spanId: string
    parentSpanId: string | null
    sessionId: string | null
    turnId: string | null
    durationMs: number | null
    attributes: Record<string, unknown>
  }): TraceEvent {
    const event: TraceEvent = {
      id: randomUUID(),
      traceId: entry.traceId,
      spanId: entry.spanId,
      parentSpanId: entry.parentSpanId,
      domain: entry.domain,
      phase: entry.phase,
      name: entry.name,
      status: entry.status,
      at: new Date().toISOString(),
      durationMs: entry.durationMs,
      sessionId: entry.sessionId,
      turnId: entry.turnId,
      attributes: redactTraceAttributes(entry.attributes, { enabled: this.redact, maxLength: this.maxAttributeLength }),
    }
    this.events.push(event)
    if (this.events.length > this.maxInMemory) {
      this.events.splice(0, this.events.length - this.maxInMemory)
    }
    if (this.persist) {
      appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, 'utf8')
    }
    return event
  }

  /**
   * Record a point-in-time trace event.
   * @param input - event domain, name and optional correlation ids.
   * @returns Recorded trace event.
   */
  recordEvent(input: TraceEventInput): TraceEvent {
    if (!isTraceDomain(input.domain)) {
      throw new ControlPlaneError(`Invalid trace domain: ${String(input.domain)}`, 'INVALID_TRACE_DOMAIN')
    }
    if (typeof input.name !== 'string' || input.name.trim() === '') {
      throw new ControlPlaneError('Trace event name must be non-empty', 'INVALID_TRACE_DOMAIN')
    }
    const traceId = input.traceId ?? createTraceId()
    const spanId = input.spanId ?? createSpanId()
    if (!TRACE_ID_PATTERN.test(traceId) || !SPAN_ID_PATTERN.test(spanId)) {
      throw new ControlPlaneError('Trace/span ids must be lowercase 32-hex and 16-hex W3C identifiers', 'INVALID_TRACE_DOMAIN')
    }
    return this.recordInternal({
      domain: input.domain,
      phase: 'event',
      name: input.name,
      status: input.status ?? 'ok',
      traceId,
      spanId,
      parentSpanId: input.parentSpanId ?? null,
      sessionId: input.sessionId ?? null,
      turnId: input.turnId ?? null,
      durationMs: null,
      attributes: input.attributes ?? {},
    })
  }

  /**
   * Start a span; call `.end(status)` on the returned handle to persist it.
   * @param domain - trace domain.
   * @param name - span name.
   * @param options - parent context, correlation ids and attributes.
   * @returns Span handle.
   */
  startSpan(domain: TraceDomain, name: string, options?: StartSpanOptions): TraceSpan {
    if (!isTraceDomain(domain)) {
      throw new ControlPlaneError(`Invalid trace domain: ${String(domain)}`, 'INVALID_TRACE_DOMAIN')
    }
    const traceId = options?.traceId ?? createTraceId()
    const spanId = options?.spanId ?? createSpanId()
    if (!TRACE_ID_PATTERN.test(traceId) || !SPAN_ID_PATTERN.test(spanId)) {
      throw new ControlPlaneError('Trace/span ids must be lowercase 32-hex and 16-hex W3C identifiers', 'INVALID_TRACE_DOMAIN')
    }
    return new TraceSpan(this, {
      traceId,
      spanId,
      parentSpanId: options?.parentSpanId ?? null,
      domain,
      name,
      sessionId: options?.sessionId ?? null,
      turnId: options?.turnId ?? null,
      ...(options?.attributes === undefined ? {} : { attributes: options.attributes }),
    })
  }

  /**
   * Query recorded trace entries in chronological order.
   * @param filter - optional traceId, sessionId, domain, since ISO timestamp and limit.
   * @returns Matching trace events (last `limit` entries when limit set).
   */
  query(filter?: TraceFilter): TraceEvent[] {
    const matched = this.events.filter((event) => {
      if (filter?.traceId !== undefined && event.traceId !== filter.traceId) return false
      if (filter?.sessionId !== undefined && event.sessionId !== filter.sessionId) return false
      if (filter?.domain !== undefined && event.domain !== filter.domain) return false
      if (filter?.since !== undefined && event.at < filter.since) return false
      return true
    })
    if (filter?.limit !== undefined && filter.limit > 0 && matched.length > filter.limit) {
      return matched.slice(matched.length - filter.limit)
    }
    return matched
  }

  /**
   * Compute domain coverage across the seven required trace domains.
   * @param sessionId - optional session scope.
   * @returns Coverage report listing observed and missing domains.
   */
  coverage(sessionId?: string): TraceCoverage {
    const observedSet = new Set<TraceDomain>()
    for (const event of this.query(sessionId === undefined ? undefined : { sessionId })) {
      observedSet.add(event.domain)
    }
    const observed = REQUIRED_TRACE_DOMAINS.filter(domain => observedSet.has(domain))
    const missing = REQUIRED_TRACE_DOMAINS.filter(domain => !observedSet.has(domain))
    return {
      required: [...REQUIRED_TRACE_DOMAINS],
      observed: [...observed],
      missing: [...missing],
      complete: missing.length === 0,
    }
  }

  /**
   * Return store statistics including corrupt persisted lines skipped at load.
   * @returns Store statistics.
   */
  stats(): TraceStoreStats {
    const byDomain: Record<TraceDomain, number> = {
      turn: 0,
      step: 0,
      tool: 0,
      model: 0,
      memory: 0,
      approval: 0,
      delivery: 0,
    }
    for (const event of this.events) byDomain[event.domain] += 1
    return { count: this.events.length, droppedCorruptLines: this.droppedLines, byDomain }
  }
}
