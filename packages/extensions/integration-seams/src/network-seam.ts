/**
 * Network seam contract plus W2M and IM2A implementations. Every implementation
 * enforces a fail-closed target allowlist (empty allowlist = deny all sends),
 * closes cleanly and never leaks tokens into error details.
 *
 * @module @deepseek-ai/dsh-integration-seams/network-seam
 */

import { randomUUID } from 'node:crypto'
import { IntegrationSeamsError } from './types.ts'

/**
 * Check whether a target matches an explicit target allowlist. Supports exact
 * matches and `*` wildcard segments (`team:*`, `p2p:dev-*`). An empty allowlist
 * matches nothing (fail closed by default).
 * @param target - concrete target identifier.
 * @param allowedTargets - operator-configured allowlist patterns.
 * @returns true when the target is explicitly allowed.
 */
export function isTargetAllowed(target: string, allowedTargets: readonly string[]): boolean {
  if (target.trim() === '' || allowedTargets.length === 0) return false
  for (const pattern of allowedTargets) {
    if (pattern === target) return true
    if (pattern.includes('*')) {
      const escaped = pattern.split('*').map(escapeRegExp).join('.*')
      const regex = new RegExp(`^${escaped}$`, 'u')
      if (regex.test(target)) return true
    }
  }
  return false
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** Health report for one network seam provider. */
export interface NetworkHealthResult {
  readonly ok: boolean
  readonly detail: string
  readonly checkedAt: string
}

/** Unified send input across network seams. */
export interface NetworkSendInput {
  readonly target: string
  readonly text: string
  readonly channel?: string | undefined
  readonly idempotencyKey?: string | undefined
  readonly metadata?: Record<string, unknown> | undefined
}

/** Unified send result (policy rejections and transport errors return `ok: false`). */
export interface NetworkSendResult {
  readonly ok: boolean
  readonly code: string
  readonly detail: string
  readonly provider: 'w2m' | 'im2a'
  readonly externalId: string | null
}

/** Common contract implemented by all network seam providers. */
export interface NetworkSeam {
  readonly id: string
  readonly family: 'w2m' | 'im2a'
  readonly closed: boolean
  readonly allowedTargetCount: number
  /** Whether this target is permitted by this seam's allowlist. */
  allowsTarget(target: string): boolean
  /** Probe connectivity/readiness of the underlying provider. */
  health(): Promise<NetworkHealthResult>
  /** Send a message to an allowlisted target. */
  send(input: NetworkSendInput): Promise<NetworkSendResult>
  /** Mark seam closed so subsequent send/poll calls fail closed. */
  close(): void
}

/** Structural port matching `W2mBridge` (`packages/agentos/agentos-universe/src/w2m.ts`). */
export interface W2mBridgePort {
  readonly call: (toolName: string, args: Record<string, unknown>) => Promise<unknown>
  readonly isReady?: () => boolean | Promise<boolean>
}

/** Chat input accepted by `W2mAdapter.chat`. */
export interface W2mChatPortInput {
  readonly targetType: 'p2p' | 'team'
  readonly text: string
  readonly peerDeviceId?: string
  readonly teamId?: string
  readonly teamPeerDeviceIds?: readonly string[]
}

/** Structural port matching `W2mAdapter` (method shorthand for bivariant assignment). */
export interface W2mAdapterPort {
  chat(input: W2mChatPortInput): Promise<Record<string, unknown>>
  status(): Promise<Record<string, unknown>>
}

/** Options for `W2mNetworkSeam` (requires `bridge` or `adapter`). */
export interface W2mSeamOptions {
  readonly id?: string
  readonly bridge?: W2mBridgePort | undefined
  readonly adapter?: W2mAdapterPort | undefined
  readonly allowedTargets: readonly string[]
  readonly teamMembers?: Readonly<Record<string, readonly string[]>>
}

function parseW2mTarget(target: string): { targetType: 'p2p' | 'team'; peerDeviceId: string | undefined; teamId: string | undefined } {
  if (target.startsWith('p2p:')) return { targetType: 'p2p', peerDeviceId: target.slice(4), teamId: undefined }
  if (target.startsWith('team:')) return { targetType: 'team', peerDeviceId: undefined, teamId: target.slice(5) }
  return { targetType: 'p2p', peerDeviceId: target, teamId: undefined }
}

function extractRecordId(value: unknown): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const rec = value as Record<string, unknown>
  for (const key of ['message_id', 'messageId', 'id', 'task_id']) {
    const v = rec[key]
    if (typeof v === 'string' && v !== '') return v
  }
  const nested = rec['result']
  if (nested !== null && typeof nested === 'object' && !Array.isArray(nested) && nested !== value) {
    return extractRecordId(nested)
  }
  return null
}

/**
 * W2M network seam: routes `p2p:<deviceId>` and `team:<teamId>` targets through
 * an injected `W2mAdapter` or raw `W2mBridge` (`w2m_chat` tool), with allowlist checks.
 */
export class W2mNetworkSeam implements NetworkSeam {
  /** Seam identifier. */
  readonly id: string

  private readonly options: W2mSeamOptions
  private readonly allowedTargets: readonly string[]
  private closedFlag = false

  /** Provider family tag. */
  get family(): 'w2m' {
    return 'w2m'
  }

  /**
   * Whether this seam has been closed.
   */
  get closed(): boolean {
    return this.closedFlag
  }

  /**
   * Number of configured allowlist patterns.
   */
  get allowedTargetCount(): number {
    return this.allowedTargets.length
  }

  /**
   * Construct a W2M network seam.
   * @param options - bridge or adapter port plus explicit allowed targets.
   */
  constructor(options: W2mSeamOptions) {
    if (options.bridge === undefined && options.adapter === undefined) {
      throw new IntegrationSeamsError('W2mNetworkSeam requires either bridge or adapter', 'INVALID_SEAM_CONFIG')
    }
    this.options = options
    this.allowedTargets = [...options.allowedTargets]
    this.id = options.id ?? 'w2m'
  }

  /**
   * Check whether target is allowlisted and seam is not closed.
   * @param target - target identifier (`p2p:...` or `team:...`).
   * @returns true when allowed.
   */
  allowsTarget(target: string): boolean {
    return !this.closedFlag && isTargetAllowed(target, this.allowedTargets)
  }

  /**
   * Probe W2M bridge readiness or adapter status.
   * @returns Health report.
   */
  async health(): Promise<NetworkHealthResult> {
    const checkedAt = new Date().toISOString()
    if (this.closedFlag) return { ok: false, detail: 'w2m seam closed', checkedAt }
    try {
      if (this.options.adapter !== undefined) {
        const status = await this.options.adapter.status()
        const ok = status['ok'] !== false && status['available'] !== false
        return { ok, detail: ok ? 'w2m adapter status ok' : 'w2m adapter reports unavailable', checkedAt }
      }
      const bridge = this.options.bridge
      if (bridge === undefined) return { ok: false, detail: 'no bridge configured', checkedAt }
      const ready = bridge.isReady === undefined ? true : await bridge.isReady()
      return { ok: ready, detail: ready ? 'w2m bridge ready' : 'w2m bridge not ready', checkedAt }
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : 'w2m health probe failed', checkedAt }
    }
  }

  /**
   * Send a chat message through W2M to an allowlisted peer or team.
   * @param input - target, text and optional metadata/idempotency fields.
   * @returns Send result; target policy denials never call the provider.
   */
  async send(input: NetworkSendInput): Promise<NetworkSendResult> {
    if (this.closedFlag) {
      return { ok: false, code: 'SEAM_CLOSED', detail: 'w2m seam is closed', provider: 'w2m', externalId: null }
    }
    if (!this.allowsTarget(input.target)) {
      return { ok: false, code: 'TARGET_NOT_ALLOWED', detail: 'target is not in W2M seam allowlist', provider: 'w2m', externalId: null }
    }
    if (input.text.trim() === '') {
      return { ok: false, code: 'EMPTY_TEXT', detail: 'message text must be non-empty', provider: 'w2m', externalId: null }
    }
    const parsed = parseW2mTarget(input.target)
    try {
      if (this.options.adapter !== undefined) {
        const members = parsed.teamId === undefined ? undefined : this.options.teamMembers?.[parsed.teamId]
        const result = await this.options.adapter.chat({
          targetType: parsed.targetType,
          text: input.text,
          ...(parsed.peerDeviceId === undefined ? {} : { peerDeviceId: parsed.peerDeviceId }),
          ...(parsed.teamId === undefined ? {} : { teamId: parsed.teamId }),
          ...(members === undefined ? {} : { teamPeerDeviceIds: members }),
        })
        if (result['ok'] === false) {
          return { ok: false, code: 'PROVIDER_REJECTED', detail: 'W2mAdapter.chat returned ok=false', provider: 'w2m', externalId: null }
        }
        return { ok: true, code: 'OK', detail: 'sent via W2mAdapter', provider: 'w2m', externalId: extractRecordId(result) }
      }
      const bridge = this.options.bridge
      if (bridge === undefined) {
        return { ok: false, code: 'PROVIDER_UNAVAILABLE', detail: 'w2m bridge is not configured', provider: 'w2m', externalId: null }
      }
      const ready = bridge.isReady === undefined ? true : await bridge.isReady()
      if (!ready) {
        return { ok: false, code: 'PROVIDER_NOT_READY', detail: 'w2m bridge is not ready', provider: 'w2m', externalId: null }
      }
      const members = parsed.teamId === undefined ? [] : (this.options.teamMembers?.[parsed.teamId] ?? [])
      const args: Record<string, unknown> = parsed.targetType === 'p2p'
        ? { type: 'p2p', peer_id: parsed.peerDeviceId ?? '', text: input.text }
        : { type: 'team', team_id: parsed.teamId ?? '', member_ids: [...members], text: input.text }
      if (input.idempotencyKey !== undefined) args['idempotency_key'] = input.idempotencyKey
      const result = await bridge.call('w2m_chat', args)
      if (result !== null && typeof result === 'object' && !Array.isArray(result)) {
        const rec = result as Record<string, unknown>
        if (rec['ok'] === false || (rec['error'] !== undefined && rec['error'] !== null)) {
          return { ok: false, code: 'PROVIDER_REJECTED', detail: 'w2m_chat tool returned an error result', provider: 'w2m', externalId: extractRecordId(rec) }
        }
      }
      return { ok: true, code: 'OK', detail: 'sent via w2m bridge', provider: 'w2m', externalId: extractRecordId(result) }
    } catch (error) {
      return {
        ok: false,
        code: 'TRANSPORT_ERROR',
        detail: error instanceof Error ? error.message : 'w2m send failed',
        provider: 'w2m',
        externalId: null,
      }
    }
  }

  /** Close this seam (subsequent sends fail closed). */
  close(): void {
    this.closedFlag = true
  }
}

/** Minimal HTTP init passed to an `Im2aTransport` implementation. */
export interface Im2aHttpInit {
  readonly method: 'GET' | 'POST'
  readonly headers: Record<string, string>
  readonly body?: string
  readonly signal: AbortSignal
}

/** Minimal HTTP response contract so tests can mock without DOM `Response`. */
export interface Im2aHttpResponse {
  readonly ok: boolean
  readonly status: number
  json(): Promise<unknown>
  text(): Promise<string>
}

/** HTTP transport signature for IM2A requests. */
export type Im2aTransport = (url: string, init: Im2aHttpInit) => Promise<Im2aHttpResponse>

/** One deduplicated inbound IM2A message extracted from the HTTP response. */
export interface Im2aInboundMessage {
  readonly id: string
  readonly from: string
  readonly text: string
}

/** Result of polling IM2A for new inbound messages. */
export interface Im2aPollResult {
  readonly ok: boolean
  readonly code: string
  readonly messages: Im2aInboundMessage[]
  readonly nextCursor: string | null
}

/** Options for `Im2aNetworkSeam`. */
export interface Im2aSeamOptions {
  readonly id?: string
  readonly endpoint: string
  readonly tokenEnv?: string
  readonly allowedTargets: readonly string[]
  readonly sendPath?: string
  readonly pollPath?: string
  readonly healthPath?: string
  readonly timeoutMs?: number
  readonly maxSeenIds?: number
  readonly transport?: Im2aTransport | undefined
}

function normalizePath(path: string): string {
  return path.startsWith('/') ? path : `/${path}`
}

function extractMessagesArray(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload
  if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
    const rec = payload as Record<string, unknown>
    if (Array.isArray(rec['messages'])) return rec['messages']
    const data: unknown = rec['data']
    if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
      const d = data as Record<string, unknown>
      if (Array.isArray(d['messages'])) return d['messages']
    }
  }
  return []
}

async function defaultIm2aTransport(url: string, init: Im2aHttpInit): Promise<Im2aHttpResponse> {
  const response = await fetch(url, {
    method: init.method,
    headers: init.headers,
    signal: init.signal,
    ...(init.body === undefined ? {} : { body: init.body }),
  })
  return {
    ok: response.ok,
    status: response.status,
    json: () => response.json() as Promise<unknown>,
    text: () => response.text(),
  }
}

/**
 * IM2A network seam (network seam for external `TwinsEarth/im2agent` server over HTTP).
 * Tokens are read only from `process.env[tokenEnv]`, placed in `Authorization` headers
 * and never included in results or logs. Sends require explicit target allowlisting
 * and attach `Idempotency-Key`. `poll` deduplicates messages by id in bounded memory.
 */
export class Im2aNetworkSeam implements NetworkSeam {
  /** Seam identifier. */
  readonly id: string

  private readonly options: Im2aSeamOptions
  private readonly transport: Im2aTransport
  private readonly seenIds = new Set<string>()
  private readonly seenOrder: string[] = []
  private readonly maxSeenIds: number
  private closedFlag = false

  /** Provider family tag. */
  get family(): 'im2a' {
    return 'im2a'
  }

  /**
   * Whether this seam has been closed.
   */
  get closed(): boolean {
    return this.closedFlag
  }

  /**
   * Number of configured allowlist patterns.
   */
  get allowedTargetCount(): number {
    return this.options.allowedTargets.length
  }

  /**
   * Construct an IM2A network seam.
   * @param options - endpoint, token env var name, target allowlist and transport.
   */
  constructor(options: Im2aSeamOptions) {
    if (typeof options.endpoint !== 'string' || options.endpoint.trim() === '') {
      throw new IntegrationSeamsError('Im2aNetworkSeam endpoint must be a non-empty URL', 'INVALID_SEAM_CONFIG')
    }
    this.options = options
    this.transport = options.transport ?? defaultIm2aTransport
    this.maxSeenIds = Math.max(100, options.maxSeenIds ?? 10_000)
    this.id = options.id ?? 'im2a'
  }

  /**
   * Check whether target is allowlisted and seam is not closed.
   * @param target - IM2A peer/conversation id.
   * @returns true when allowed.
   */
  allowsTarget(target: string): boolean {
    return !this.closedFlag && isTargetAllowed(target, this.options.allowedTargets)
  }

  private baseUrl(path: string): string {
    return `${this.options.endpoint.replace(/\/+$/u, '')}${normalizePath(path)}`
  }

  private authHeaders(): { ok: boolean; headers: Record<string, string> } {
    const headers: Record<string, string> = {}
    const tokenEnv = this.options.tokenEnv
    if (tokenEnv !== undefined && tokenEnv !== '') {
      const token = process.env[tokenEnv]
      if (token === undefined || token.trim() === '') {
        return { ok: false, headers }
      }
      headers['authorization'] = `Bearer ${token}`
    }
    return { ok: true, headers }
  }

  /**
   * Probe IM2A `/health` (or configured `healthPath`) endpoint.
   * @returns Health report (never throws on HTTP or transport failure).
   */
  async health(): Promise<NetworkHealthResult> {
    const checkedAt = new Date().toISOString()
    if (this.closedFlag) return { ok: false, detail: 'im2a seam closed', checkedAt }
    const auth = this.authHeaders()
    if (!auth.ok) return { ok: false, detail: `token env ${String(this.options.tokenEnv)} is not set`, checkedAt }
    const timeoutMs = this.options.timeoutMs ?? 10_000
    try {
      const res = await this.transport(this.baseUrl(this.options.healthPath ?? '/health'), {
        method: 'GET',
        headers: auth.headers,
        signal: AbortSignal.timeout(timeoutMs),
      })
      return { ok: res.ok, detail: res.ok ? 'im2a health ok' : `im2a health returned HTTP ${res.status}`, checkedAt }
    } catch {
      return { ok: false, detail: 'im2a health transport error or timeout', checkedAt }
    }
  }

  /**
   * Send an IM2A message to an allowlisted target with an idempotency key.
   * @param input - target, text, optional idempotencyKey and metadata.
   * @returns Send result; HTTP/network failures return `ok: false` without leaking secrets.
   */
  async send(input: NetworkSendInput): Promise<NetworkSendResult> {
    if (this.closedFlag) {
      return { ok: false, code: 'SEAM_CLOSED', detail: 'im2a seam is closed', provider: 'im2a', externalId: null }
    }
    if (!this.allowsTarget(input.target)) {
      return { ok: false, code: 'TARGET_NOT_ALLOWED', detail: 'target is not in IM2A seam allowlist', provider: 'im2a', externalId: null }
    }
    if (input.text.trim() === '') {
      return { ok: false, code: 'EMPTY_TEXT', detail: 'message text must be non-empty', provider: 'im2a', externalId: null }
    }
    const auth = this.authHeaders()
    if (!auth.ok) {
      return { ok: false, code: 'CREDENTIAL_MISSING', detail: 'IM2A token environment variable is not set', provider: 'im2a', externalId: null }
    }
    const headers: Record<string, string> = {
      ...auth.headers,
      'content-type': 'application/json',
      'idempotency-key': input.idempotencyKey ?? `im2a-${randomUUID()}`,
    }
    const bodyObj: Record<string, unknown> = { to: input.target, text: input.text }
    if (input.channel !== undefined) bodyObj['channel'] = input.channel
    if (input.metadata !== undefined) bodyObj['metadata'] = input.metadata
    const timeoutMs = this.options.timeoutMs ?? 15_000
    try {
      const res = await this.transport(this.baseUrl(this.options.sendPath ?? '/v1/messages'), {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyObj),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) {
        return { ok: false, code: `HTTP_${res.status}`, detail: `IM2A send returned HTTP ${res.status}`, provider: 'im2a', externalId: null }
      }
      let payload: unknown = null
      try {
        payload = await res.json()
      } catch {
        payload = null
      }
      return {
        ok: true,
        code: 'OK',
        detail: 'IM2A accepted message',
        provider: 'im2a',
        externalId: extractRecordId(payload),
      }
    } catch (error) {
      const name = error instanceof Error ? error.name : ''
      const code = name === 'TimeoutError' || name === 'AbortError' ? 'TIMEOUT' : 'TRANSPORT_ERROR'
      return { ok: false, code, detail: `IM2A send ${code === 'TIMEOUT' ? 'timed out' : 'transport error'}`, provider: 'im2a', externalId: null }
    }
  }

  /**
   * Poll IM2A inbound messages (`GET <pollPath>?cursor=...`) and deduplicate by message id.
   * @param cursor - optional continuation cursor from previous poll.
   * @returns Poll result with only new (not previously seen) messages.
   */
  async poll(cursor?: string): Promise<Im2aPollResult> {
    if (this.closedFlag) {
      return { ok: false, code: 'SEAM_CLOSED', messages: [], nextCursor: cursor ?? null }
    }
    const auth = this.authHeaders()
    if (!auth.ok) {
      return { ok: false, code: 'CREDENTIAL_MISSING', messages: [], nextCursor: cursor ?? null }
    }
    const base = this.baseUrl(this.options.pollPath ?? '/v1/messages')
    let url = base
    if (cursor !== undefined && cursor !== '') {
      const separator = base.includes('?') ? '&' : '?'
      url = `${base}${separator}cursor=${encodeURIComponent(cursor)}`
    }
    const timeoutMs = this.options.timeoutMs ?? 15_000
    try {
      const res = await this.transport(url, { method: 'GET', headers: auth.headers, signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) {
        return { ok: false, code: `HTTP_${res.status}`, messages: [], nextCursor: cursor ?? null }
      }
      const payload: unknown = await res.json()
      const rawItems = extractMessagesArray(payload)
      const out: Im2aInboundMessage[] = []
      for (const item of rawItems) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
        const rec = item as Record<string, unknown>
        const idRaw = rec['id'] ?? rec['message_id']
        if (typeof idRaw !== 'string' || idRaw === '' || this.seenIds.has(idRaw)) continue
        const fromRaw = rec['from'] ?? rec['sender'] ?? rec['sender_id']
        const textRaw = rec['text'] ?? rec['content']
        const text = typeof textRaw === 'string' ? textRaw : ''
        this.seenIds.add(idRaw)
        this.seenOrder.push(idRaw)
        while (this.seenOrder.length > this.maxSeenIds) {
          const evicted = this.seenOrder.shift()
          if (evicted !== undefined) this.seenIds.delete(evicted)
        }
        out.push({ id: idRaw, from: typeof fromRaw === 'string' ? fromRaw : 'unknown', text })
      }
      let nextCursor: string | null = cursor ?? null
      if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
        const rec = payload as Record<string, unknown>
        const candidate = rec['next_cursor'] ?? rec['nextCursor']
        if (typeof candidate === 'string') nextCursor = candidate
      }
      return { ok: true, code: 'OK', messages: out, nextCursor }
    } catch {
      return { ok: false, code: 'TRANSPORT_ERROR', messages: [], nextCursor: cursor ?? null }
    }
  }

  /** Close this seam (subsequent sends and polls fail closed). */
  close(): void {
    this.closedFlag = true
  }
}
