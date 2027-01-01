/**
 * Formal IM Gateway (v3.4.8 Beta P1-1).
 *
 * Productizes the existing `@deepseek-ai/dsh-im` host (and its Lark/QQ connector plugins)
 * without recreating them: registers an automatic final-reply output renderer and a default
 * final-reply policy for sessions with no explicit output renderer, a durable outbox with
 * restart recovery and idempotency keys, webhook ingress with signature verification and
 * exactly-once dedupe, filesystem single-writer locks for multi-process coordination, and
 * IM approval cards integrated with the unified approval hub.
 * @module @deepseek-ai/dsh-im-gateway
 */
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import type { Fragment } from '@deepseek-ai/cordis-plugin-im-core'
import type {
  ImActivity, ImActivityChange, ImButtonEvent, ImChatKey, ImOutputIO, ImOutputRenderer, ImSendOptions,
  ImTurnOutput,
} from '@deepseek-ai/dsh-im'
import type { ApprovalHubRecord } from '@deepseek-ai/dsh-approval-hub'

/**
 * Renderer id of the default final-reply delivery renderer.
 */
export const FINAL_REPLY_RENDERER_ID = 'final-reply'

/** Recommended channel rollout order. Feishu/Lark/QQ first; remaining channels follow. */
export const CHANNEL_PRIORITY = ['feishu', 'lark', 'qq', 'wecom', 'dingtalk', 'slack', 'discord', 'email'] as const
/**
 * Supported IM channel families, in rollout order.
 */
export type ImGatewayChannel = (typeof CHANNEL_PRIORITY)[number]

/**
 * Configuration for the IM gateway service.
 */
export interface ImGatewayConfig {
  /** Master switch; when false no renderer/policy/outbox flushing is active (default true). */
  enabled?: boolean
  /** Directory for durable outbox, webhook dedupe state, and locks; defaults under `.scaffold/im-gateway`. */
  dataDir?: string
  /** Identity of this gateway process for single-writer lock ownership (defaults to random per process). */
  ownerId?: string
  /** Lease duration for single-writer locks in milliseconds (default 30000). */
  lockTtlMs?: number
  /** Optional webhook signing secrets per channel; key is channel id, value is HMAC-SHA256 secret. */
  webhookSecrets?: Record<string, string>
  /** Enabled channel ids; defaults to the full priority list. */
  enabledChannels?: string[]
  /** Whether sessions with no output renderer get the default automatic final-reply policy (default true). */
  defaultFinalReply?: boolean
}

/**
 * Durable outbox record for one pending delivery.
 */
export interface GatewayOutboxRecord {
  readonly id: string
  readonly idempotencyKey: string
  readonly channel: string
  readonly botId: string
  readonly chatKey: string
  readonly sessionId?: string
  readonly turn?: number
  readonly kind: 'final-reply' | 'approval-card' | 'notice'
  readonly content: string
  readonly status: 'pending' | 'sent' | 'failed'
  readonly attempts: number
  readonly createdAt: string
  readonly lastAttemptAt?: string
  readonly sentAt?: string
  readonly receipt?: string
  readonly lastError?: string
}

/**
 * Delivery request handed to a channel transport.
 */
export interface GatewayDeliveryRequest {
  readonly chatKey: string
  readonly botId?: string
  readonly channel?: string
  readonly content: string
  readonly kind: 'final-reply' | 'approval-card' | 'notice'
  readonly idempotencyKey: string
  readonly sessionId?: string
  readonly turn?: number
  readonly card?: unknown
}

/**
 * Transport seam that delivers a message to an IM channel.
 */
export interface GatewayDeliveryTransport {
  readonly id: string
  send(request: GatewayDeliveryRequest): Promise<{ readonly ok: boolean; readonly receiptId?: string; readonly error?: string }>
}

/**
 * Inbound webhook request to verify and deduplicate.
 */
export interface GatewayWebhookRequest {
  readonly headers?: Readonly<Record<string, string | string[] | undefined>>
  readonly body?: unknown
  readonly rawBody?: string
}

/**
 * Result of accepting an inbound webhook.
 */
export interface GatewayWebhookResult {
  readonly accepted: boolean
  readonly duplicate: boolean
  readonly retryable?: boolean
  readonly eventId?: string
  readonly error?: string
  readonly response?: unknown
}

/**
 * In-chat approval action carried by an IM card callback.
 */
export interface GatewayApprovalAction {
  readonly approvalId: string
  readonly decision: 'approve' | 'reject'
  readonly userId: string
  readonly chatKey?: string
  readonly botId?: string
}

interface ApprovalCardTransport {
  sendCard(chatKey: string, botId: string, record: ApprovalHubRecord, card: unknown): Promise<{ ok: boolean; messageId?: string }>
}

type WebhookHandler = (event: {
  readonly channel: string
  readonly eventId: string
  readonly payload: unknown
  readonly gateway: ImGatewayService
}) => unknown

interface GatewayState {
  outbox: GatewayOutboxRecord[]
  seenWebhooks: string[]
  approvalMessages: Record<string, { chatKey: string; botId: string; messageId?: string }>
}

/**
 * Error raised for IM gateway transport, lock, or webhook failures.
 */
export class ImGatewayError extends HarnessError {
  constructor(code: string, message: string) { super(message, code); this.name = 'ImGatewayError' }
}

declare module '@deepseek-ai/cordis' {
  interface Context { imGateway: ImGatewayService }
  interface Events {
    /** Emitted for gateway delivery, webhook, lock, and approval activity. @mode emit
     * @param event - The gateway activity event payload.
     */
    'im-gateway/event'(event: { readonly at: string; readonly type: string; readonly detail?: string; readonly id?: string }): void
  }
}

function nowIso(): string { return new Date().toISOString() }
function headerOf(headers: GatewayWebhookRequest['headers'], name: string): string | undefined {
  if (headers === undefined) return undefined
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue
    if (Array.isArray(value)) return value[0]
    return value
  }
  return undefined
}
function chatChannel(chatKey: string, botId?: string): { channel: string; botId: string } {
  const bot = botId ?? (chatKey.includes('|') ? chatKey.slice(0, chatKey.indexOf('|')) : '')
  const channel = bot.split(':')[0] ?? bot
  return { channel: channel === '' ? 'unknown' : channel, botId: bot }
}

/**
 * ImGatewayService service (see package README for the full contract).
 */
export class ImGatewayService extends Service {
  static Config: z<ImGatewayConfig> = z.object({
    enabled: z.boolean().default(true),
    dataDir: z.string().default(''),
    ownerId: z.string().default(''),
    lockTtlMs: z.number().step(1).min(10).max(3_600_000).default(30_000),
    webhookSecrets: z.dict(z.string()).default({}),
    enabledChannels: z.array(z.string()).default([...CHANNEL_PRIORITY]),
    defaultFinalReply: z.boolean().default(true),
  })

  /**
   * Directory holding the outbox, dedup, and lock state.
   */
  readonly dataDir: string
  /**
   * Whether automatic final-reply delivery is enabled.
   */
  readonly enabled: boolean
  /**
   * Identifier of this process's single-writer owner slot.
   */
  readonly ownerId: string
  /**
   * Single-writer lock lifetime in milliseconds.
   */
  readonly lockTtlMs: number
  private readonly config: ImGatewayConfig
  private state: GatewayState
  private transport: GatewayDeliveryTransport | undefined
  private readonly webhookHandlers = new Map<string, WebhookHandler>()
  private readonly approvalChats = new Map<string, { chatKey: string; botId: string }>()
  private readonly finalKeys = new Set<string>()
  private flushing: Promise<void> | undefined

  constructor(ctx: Context, config: ImGatewayConfig = {}) {
    super(ctx, 'imGateway')
    this.config = config
    this.enabled = config.enabled ?? true
    this.dataDir = resolve(config.dataDir && config.dataDir.trim() !== '' ? config.dataDir : join(process.cwd(), '.scaffold', 'im-gateway'))
    this.ownerId = config.ownerId && config.ownerId.trim() !== '' ? config.ownerId : `gw-${process.pid}-${randomUUID().slice(0, 8)}`
    this.lockTtlMs = config.lockTtlMs ?? 30_000
    mkdirSync(this.dataDir, { recursive: true })
    mkdirSync(join(this.dataDir, 'locks'), { recursive: true })
    this.state = this.loadState()
    if (this.enabled) this.installHostBindings()
  }

  private stateFile(): string { return join(this.dataDir, 'state.json') }
  private loadState(): GatewayState {
    try {
      const parsed = JSON.parse(readFileSync(this.stateFile(), 'utf8')) as Partial<GatewayState>
      return {
        outbox: Array.isArray(parsed.outbox) ? parsed.outbox : [],
        seenWebhooks: Array.isArray(parsed.seenWebhooks) ? parsed.seenWebhooks : [],
        approvalMessages: parsed.approvalMessages !== undefined ? parsed.approvalMessages : {},
      }
    } catch { return { outbox: [], seenWebhooks: [], approvalMessages: {} } }
  }
  private persist(): void {
    const tmp = `${this.stateFile()}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8')
    renameSync(tmp, this.stateFile())
  }

  /** Merge shared webhook idempotency and approval-routing state written by other processes. */
  private refreshSharedState(): void {
    try {
      this.mergeSharedState()
    } catch (_sharedStateUnavailable) {
      // First process or not yet written; this process keeps its own in-memory state.
    }
  }

  private mergeSharedState(): void {
    const parsed = JSON.parse(readFileSync(this.stateFile(), 'utf8')) as Partial<GatewayState>
    if (Array.isArray(parsed.seenWebhooks)) {
      const merged = new Set([...this.state.seenWebhooks, ...parsed.seenWebhooks])
      this.state.seenWebhooks = [...merged].slice(-20_000)
    }
    if (parsed.approvalMessages !== undefined) {
      this.state.approvalMessages = { ...parsed.approvalMessages, ...this.state.approvalMessages }
    }
  }
  private emit(type: string, extra: { detail?: string; id?: string } = {}): void {
    this.ctx.emit('im-gateway/event', { at: nowIso(), type, ...extra })
  }

  private installHostBindings(): void {
    const ctx = this.ctx
    const renderer: ImOutputRenderer = {
      id: FINAL_REPLY_RENDERER_ID,
      begin: (activity, io) => this.createFinalReplyTurn(activity, io),
    }
    ctx.inject(['im'], (imCtx) => {
      imCtx.effect(() => {
        const off = imCtx.im.outputs.register(renderer)
        return () => { off() }
      })
    })
    ctx.on('im/activity', (activity, change) => { this.onActivity(activity, change) })
    ctx.on('im/button', (event) => { this.onButton(event) })
    ctx.inject(['approvalHub'], (hubCtx) => {
      hubCtx.effect(() => {
        const unregister = hubCtx.approvalHub.registerChannel({
          id: 'im',
          present: async (record) => { await this.presentApproval(record) },
        })
        const offRequested = hubCtx.on('approval/hub/requested', (record) => { void this.presentApproval(record) })
        const offDecided = hubCtx.on('approval/hub/decided', (record, outcome, by) => { this.onApprovalDecided(record, outcome, by) })
        return () => { unregister(); offRequested(); offDecided() }
      })
    })
  }

  /**
   * Register/override the delivery transport (default uses live `ctx.im.send` when available).
   * @param transport - transport parameter.
   * @returns The method result.
   */
  setDeliveryTransport(transport: GatewayDeliveryTransport): () => void {
    this.transport = transport
    return () => { if (this.transport === transport) this.transport = undefined }
  }

  /**
   * Bind a session to its IM chat so approval cards can route back to the originating bot/chat.
   * @param sessionId - sessionId parameter.
   * @param chatKey - chatKey parameter.
   * @param botId - botId parameter.
   */
  bindSessionChat(sessionId: string, chatKey: string, botId?: string): void {
    const parsed = chatChannel(chatKey, botId)
    this.approvalChats.set(sessionId, { chatKey, botId: parsed.botId })
    this.state.approvalMessages[sessionId] = { chatKey, botId: parsed.botId }
    this.persist()
  }

  /**
   * Enabled channels in rollout priority order.
   * @returns The method result.
   */
  channels(): string[] {
    const enabled = this.config.enabledChannels ?? [...CHANNEL_PRIORITY]
    const known = [...CHANNEL_PRIORITY].filter(channel => enabled.includes(channel))
    const extra = enabled.filter(channel => !(CHANNEL_PRIORITY as readonly string[]).includes(channel)).sort()
    return [...known, ...extra]
  }

  /**
   * Whether a channel is enabled for webhook/delivery.
   * @param channel - channel parameter.
   * @returns The method result.
   */
  isChannelEnabled(channel: string): boolean { return this.channels().includes(channel) }

  private createFinalReplyTurn(_activity: ImActivity, io: ImOutputIO): ImTurnOutput {
    let ended = false
    return {
      update: () => {},
      end: async (finalActivity: ImActivity) => {
        if (ended) return
        ended = true
        const text = this.finalText(finalActivity)
        if (text === '') return
        await this.submitFinalReply({
          sessionId: String(finalActivity.session.sessionId),
          turn: finalActivity.turn,
          chatKey: io.chat,
          botId: this.chatBotOf(finalActivity, io.chat),
          text,
          startedAt: finalActivity.startedAt,
        })
      },
    }
  }

  private finalText(activity: ImActivity): string {
    const text = activity.segments.filter(segment => segment.kind === 'text').map(segment => segment.text).join('\n\n').trim()
    if (text !== '') return text
    if (activity.status === 'error' && activity.error !== undefined && activity.error.trim() !== '') return `执行失败：${activity.error.trim()}`
    return ''
  }

  private chatBotOf(activity: ImActivity, chatKey: string): string {
    if (chatKey.includes('|')) return chatKey.slice(0, chatKey.indexOf('|'))
    return activity.session.chat !== undefined && activity.session.chat.includes('|') ? activity.session.chat.slice(0, activity.session.chat.indexOf('|')) : ''
  }

  private onActivity(activity: ImActivity, change: ImActivityChange): void {
    if (!this.enabled) return
    const sessionId = String(activity.session.sessionId)
    const chatKey = activity.session.chat
    if (chatKey !== undefined && chatKey !== '') this.bindSessionChat(sessionId, chatKey)
    if (change !== 'end') return
    const output = activity.session.output
    const autoPolicy = output === undefined || output === '' || output === FINAL_REPLY_RENDERER_ID
    if (!autoPolicy || (this.config.defaultFinalReply === false && output !== FINAL_REPLY_RENDERER_ID)) return
    if (output === FINAL_REPLY_RENDERER_ID) return // renderer owns it
    const text = this.finalText(activity)
    if (text === '' || chatKey === undefined || chatKey === '') return
    void this.submitFinalReply({
      sessionId, turn: activity.turn, chatKey, botId: this.chatBotOf(activity, chatKey), text, startedAt: activity.startedAt,
    }).catch((error: unknown) => { this.ctx.logger.warn('im-gateway final reply failed: %s', String(error)) })
  }

  private alreadySentExplicitly(sessionId: string, chatKey: string, startedAt: number): boolean {
    if (startedAt <= 0) return false
    try {
      return this.explicitSendFound(sessionId, chatKey, startedAt)
    } catch (_imHistoryUnavailable) {
      // History is best effort; an unavailable history view falls back to the outbox delivery path.
    }
    return false
  }

  private explicitSendFound(sessionId: string, chatKey: string, startedAt: number): boolean {
    const im = this.ctx.get('im')
    if (im === undefined) return false
    const messages = im.history.after(chatKey as ImChatKey, 0, 200)
    for (const message of messages) {
      if (!message.sender.self || message.time < startedAt) continue
      const owner = im.sender.sessionOf(message.key, chatKey as ImChatKey)
      if (String(owner) === sessionId) return true
    }
    return false
  }

  /**
   * Submit a final agent reply under the automatic policy with outbox dedupe.
   * @param input - input parameter.
   * @returns The method result.
   */
  async submitFinalReply(input: {
    readonly sessionId: string
    readonly turn: number
    readonly chatKey: string
    readonly botId?: string
    readonly text: string
    readonly startedAt?: number
  }): Promise<GatewayOutboxRecord> {
    const key = `final:${input.sessionId}:${input.turn}`
    if (this.finalKeys.has(key)) {
      const existing = this.state.outbox.find(record => record.idempotencyKey === key)
      if (existing !== undefined) return existing
    }
    if (input.startedAt !== undefined && this.alreadySentExplicitly(input.sessionId, input.chatKey, input.startedAt)) {
      this.finalKeys.add(key)
      const skipped: GatewayOutboxRecord = {
        id: `skip-${key}`, idempotencyKey: key, ...chatChannel(input.chatKey, input.botId), chatKey: input.chatKey, sessionId: input.sessionId, turn: input.turn,
        kind: 'final-reply', content: input.text, status: 'sent', attempts: 0, createdAt: nowIso(), sentAt: nowIso(), receipt: 'skipped-explicit-im_send',
      }
      return skipped
    }
    this.finalKeys.add(key)
    const existing = this.state.outbox.find(record => record.idempotencyKey === key)
    if (existing !== undefined) return existing
    const record = this.enqueue({
      chatKey: input.chatKey, ...(input.botId === undefined ? {} : { botId: input.botId }), content: input.text,
      kind: 'final-reply', idempotencyKey: key, sessionId: input.sessionId, turn: input.turn,
    })
    await this.flushOutbox()
    return this.state.outbox.find(item => item.id === record.id) ?? record
  }

  /**
   * Persist a delivery intent; duplicate idempotency keys return the existing record.
   * @param request - request parameter.
   * @returns The method result.
   */
  enqueue(request: GatewayDeliveryRequest): GatewayOutboxRecord {
    const existing = this.state.outbox.find(record => record.idempotencyKey === request.idempotencyKey)
    if (existing !== undefined) return existing
    const parsed = chatChannel(request.chatKey, request.botId)
    const record: GatewayOutboxRecord = {
      id: `out-${randomUUID()}`, idempotencyKey: request.idempotencyKey, channel: request.channel ?? parsed.channel, botId: parsed.botId,
      chatKey: request.chatKey,
      ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
      ...(request.turn === undefined ? {} : { turn: request.turn }),
      kind: request.kind, content: request.content, status: 'pending', attempts: 0, createdAt: nowIso(),
    }
    this.state.outbox.push(record)
    this.persist()
    this.emit('enqueued', { id: record.id, detail: request.idempotencyKey })
    return record
  }

  /**
   * Pending outbox records surviving restart.
   * @returns The method result.
   */
  pendingOutbox(): readonly GatewayOutboxRecord[] { return this.state.outbox.filter(record => record.status === 'pending') }

  /**
   * All outbox records.
   * @returns The method result.
   */
  outbox(): readonly GatewayOutboxRecord[] { return this.state.outbox }

  private liveTransport(): GatewayDeliveryTransport | undefined {
    if (this.transport !== undefined) return this.transport
    const im = this.ctx.get('im')
    if (im === undefined || typeof im.send !== 'function') return undefined
    return {
      id: 'ctx.im.send',
      send: async (request) => {
        const result = await im.send(request.chatKey as ImChatKey, request.content, {
          operationId: request.idempotencyKey,
          ...(request.sessionId === undefined ? {} : { session: request.sessionId as NonNullable<ImSendOptions['session']> }),
        })
        const ok = result.status === 'confirmed' || result.status === 'partial'
        const receiptId = result.handle === undefined ? undefined : `${result.handle.bot}:${result.handle.createdAt}`
        return { ok, ...(receiptId === undefined ? {} : { receiptId }), ...(ok ? {} : { error: result.error ?? result.status }) }
      },
    }
  }

  /** Flush pending outbox records in order; failures remain pending for retry after restart. */
  async flushOutbox(): Promise<void> {
    if (!this.enabled) return
    if (this.flushing !== undefined) {
      await this.flushing
      return
    }
    this.flushing = (async () => {
      const transport = this.liveTransport()
      for (const pending of this.state.outbox.filter(record => record.status === 'pending')) {
        if (transport === undefined) {
          const error = 'no-delivery-transport'
          const index = this.state.outbox.findIndex(record => record.id === pending.id)
          this.state.outbox[index] = { ...pending, lastAttemptAt: nowIso(), lastError: error }
          this.persist()
          continue
        }
        const index = this.state.outbox.findIndex(record => record.id === pending.id)
        const attempt = pending.attempts + 1
        try {
          const result = await transport.send({
            chatKey: pending.chatKey, botId: pending.botId, channel: pending.channel, content: pending.content,
            kind: pending.kind, idempotencyKey: pending.idempotencyKey,
            ...(pending.sessionId === undefined ? {} : { sessionId: pending.sessionId }),
            ...(pending.turn === undefined ? {} : { turn: pending.turn }),
          })
          if (result.ok) {
            this.state.outbox[index] = {
              ...pending, status: 'sent', attempts: attempt, lastAttemptAt: nowIso(), sentAt: nowIso(),
              ...(result.receiptId === undefined ? {} : { receipt: result.receiptId }),
            }
            this.emit('delivered', { id: pending.id, detail: result.receiptId ?? transport.id })
          } else {
            this.state.outbox[index] = { ...pending, attempts: attempt, lastAttemptAt: nowIso(), lastError: result.error ?? 'delivery-failed' }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.state.outbox[index] = { ...pending, attempts: attempt, lastAttemptAt: nowIso(), lastError: message }
        }
        this.persist()
      }
    })()
    try { await this.flushing } finally { this.flushing = undefined }
  }

  // -----------------------------------------------------------------------------------------------------------
  // Single-writer lock and multi-process coordination

  /**
   * Service method.
   * @param name - name parameter.
   * @param ttlMs - ttlMs parameter.
   * @returns The method result.
   */
  private lockFile(name: string): string { return join(this.dataDir, 'locks', `${createHash('sha256').update(name).digest('hex').slice(0, 24)}.lock`) }

  /**
   * Try to acquire an exclusive filesystem writer lock; stale leases may be taken over.
   * @param name - name parameter.
   * @param ttlMs - ttlMs parameter.
   * @returns The method result.
   */
  acquireWriterLock(
    name: string,
    ttlMs: number = this.lockTtlMs,
  ): { acquired: boolean; owner: string; expiresAt: string; heldBy?: string } {
    const path = this.lockFile(name)
    const now = Date.now()
    const payload = JSON.stringify({ name, owner: this.ownerId, pid: process.pid, acquiredAt: now, expiresAt: now + ttlMs })
    const tryCreate = (): boolean => {
      try {
        const fd = openSync(path, 'wx')
        try { writeFileSync(fd, payload, 'utf8') } finally { closeSync(fd) }
        return true
      } catch { return false }
    }
    if (tryCreate()) return { acquired: true, owner: this.ownerId, expiresAt: new Date(now + ttlMs).toISOString() }
    let conflict: { expiresAt: number; owner?: string } | undefined
    try {
      conflict = this.activeLockConflict(path, now)
    } catch (_unreadableLock) {
      // Corrupt lock files carry no valid lease; the next exclusive create decides ownership safely.
    }
    if (conflict !== undefined) {
      return {
        acquired: false, owner: this.ownerId, expiresAt: new Date(conflict.expiresAt).toISOString(),
        ...(conflict.owner === undefined ? {} : { heldBy: conflict.owner }),
      }
    }
    if (tryCreate()) return { acquired: true, owner: this.ownerId, expiresAt: new Date(now + ttlMs).toISOString() }
    return { acquired: false, owner: this.ownerId, expiresAt: new Date(now + ttlMs).toISOString() }
  }

  private activeLockConflict(path: string, now: number): { expiresAt: number; owner?: string } | undefined {
    const current = JSON.parse(readFileSync(path, 'utf8')) as { owner?: string; expiresAt?: number }
    if (current.expiresAt !== undefined && current.expiresAt > now) {
      return { expiresAt: current.expiresAt, ...(current.owner === undefined ? {} : { owner: current.owner }) }
    }
    rmSync(path, { force: true })
    return undefined
  }

  /**
   * Release a lock only when owned by this gateway instance.
   * @param name - name parameter.
   * @returns The method result.
   */
  releaseWriterLock(name: string): boolean {
    const path = this.lockFile(name)
    try {
      const current = JSON.parse(readFileSync(path, 'utf8')) as { owner?: string }
      if (current.owner !== this.ownerId) return false
      rmSync(path, { force: true })
      return true
    } catch { return false }
  }

  /**
   * Run a callback while holding the named writer lock; fails closed when another process owns it.
   * @param name - lock name.
   * @param callback - callback executed while the lock is held.
   * @param ttlMs - lock lease duration in milliseconds.
   * @returns The callback result.
   */
  async withWriterLock<T>(name: string, callback: () => Promise<T> | T, ttlMs: number = this.lockTtlMs): Promise<T> {
    const lock = this.acquireWriterLock(name, ttlMs)
    if (!lock.acquired) {
      throw new ImGatewayError('LOCK_HELD', `Writer lock ${name} is held by ${lock.heldBy ?? 'another process'} until ${lock.expiresAt}.`)
    }
    try { return await callback() } finally { this.releaseWriterLock(name) }
  }

  // -----------------------------------------------------------------------------------------------------------
  // Webhook ingress

  /**
   * Register a handler for one channel's webhook events.
   * @param channel - channel parameter.
   * @param handler - handler parameter.
   * @returns The method result.
   */
  registerWebhookHandler(channel: string, handler: WebhookHandler): () => void {
    this.webhookHandlers.set(channel, handler)
    return () => { if (this.webhookHandlers.get(channel) === handler) this.webhookHandlers.delete(channel) }
  }

  /**
   * Compute an HMAC-SHA256 webhook signature in the canonical `sha256=<hex>` format.
   * @param secret - Shared secret used to verify the request.
   * @param rawBody - Raw request body.
   * @returns The resulting string.
   */
  static signWebhook(secret: string, rawBody: string): string {
    return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`
  }

  private verifyWebhookSignature(channel: string, request: GatewayWebhookRequest, rawBody: string): boolean {
    const secret = this.config.webhookSecrets?.[channel]
    if (secret === undefined || secret === '') return true
    const signature = headerOf(request.headers, 'x-signature') ?? headerOf(request.headers, 'x-hub-signature-256')
    if (signature === undefined) return false
    const expected = ImGatewayService.signWebhook(secret, rawBody)
    const left = Buffer.from(signature); const right = Buffer.from(expected)
    if (left.length !== right.length) return false
    return createHmac('sha256', secret).update(rawBody).digest('hex') === signature.replace(/^sha256=/u, '')
  }

  private webhookEventId(request: GatewayWebhookRequest, rawBody: string): string {
    const headerId = headerOf(request.headers, 'x-idempotency-key') ?? headerOf(request.headers, 'x-event-id')
    if (headerId !== undefined && headerId.trim() !== '') return headerId.trim()
    const body = request.body
    if (body !== null && typeof body === 'object') {
      const record = body as Record<string, unknown>
      const header = record['header']
      if (header !== null && typeof header === 'object') {
        const eventId = (header as Record<string, unknown>)['event_id']
        if (typeof eventId === 'string' && eventId !== '') return eventId
      }
      for (const key of ['event_id', 'id', 'message_id', 'msg_id']) {
        if (typeof record[key] === 'string' && (record[key]) !== '') return record[key]
      }
    }
    return createHash('sha256').update(rawBody).digest('hex')
  }

  /**
   * Process an inbound webhook: channel gate, signature check, idempotency dedupe, and single-writer coordination.
   * @param channel - channel parameter.
   * @param request - request parameter.
   * @returns The method result.
   */
  async handleWebhook(channel: string, request: GatewayWebhookRequest): Promise<GatewayWebhookResult> {
    if (!this.enabled) return { accepted: false, duplicate: false, error: 'gateway-disabled' }
    if (!this.isChannelEnabled(channel)) return { accepted: false, duplicate: false, error: 'channel-disabled' }
    const rawBody = request.rawBody ?? (request.body === undefined ? '' : JSON.stringify(request.body))
    if (!this.verifyWebhookSignature(channel, request, rawBody)) return { accepted: false, duplicate: false, error: 'invalid-signature' }
    const eventId = this.webhookEventId(request, rawBody)
    const key = `${channel}:${eventId}`
    this.refreshSharedState()
    if (this.state.seenWebhooks.includes(key)) return { accepted: false, duplicate: true, eventId }
    try {
      const response = await this.withWriterLock(`webhook:${channel}`, async () => {
        this.refreshSharedState()
        if (this.state.seenWebhooks.includes(key)) return { duplicate: true as const }
        const handler = this.webhookHandlers.get(channel)
        const result = handler === undefined
          ? { accepted: true }
          : await handler({ channel, eventId, payload: request.body, gateway: this })
        this.state.seenWebhooks.push(key)
        if (this.state.seenWebhooks.length > 20_000) this.state.seenWebhooks.splice(0, this.state.seenWebhooks.length - 20_000)
        this.persist()
        return { duplicate: false as const, result }
      })
      if (response.duplicate) {
        this.emit('webhook-duplicate', { detail: key })
        return { accepted: false, duplicate: true, eventId }
      }
      this.emit('webhook-accepted', { detail: key })
      return { accepted: true, duplicate: false, eventId, response: response.result }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof ImGatewayError && error.code === 'LOCK_HELD') return { accepted: false, duplicate: false, retryable: true, eventId, error: message }
      return { accepted: false, duplicate: false, error: message }
    }
  }

  // -----------------------------------------------------------------------------------------------------------
  // IM approval cards

  /**
   * Send an approval card to the chat bound to the approval's session, or remember it until the chat binds.
   * @param record - record parameter.
   */
  async presentApproval(record: ApprovalHubRecord): Promise<void> {
    if (!this.enabled) return
    if (this.state.approvalMessages[record.id] !== undefined) return
    const binding = this.approvalChats.get(record.sessionId) ?? this.state.approvalMessages[record.sessionId]
    if (binding === undefined) {
      this.emit('approval-unrouted', { id: record.id, detail: record.sessionId })
      return
    }
    const approveId = `approval:approve:${record.id}`
    const rejectId = `approval:reject:${record.id}`
    const text = `**审批请求**\n工具：\`${record.toolName}\`\n原因：${record.reason !== '' ? record.reason : '需要确认'}\n过期时间：${record.expiresAt}`
    const card = h('message',
      h.markdown(text),
      h('button-group',
        h('button', { type: 'action', id: approveId, data: 'approve' }, '批准（仅本次）'),
        h('button', { type: 'action', id: rejectId, data: 'reject' }, '拒绝'),
      ),
    )
    this.state.approvalMessages[record.id] = { chatKey: binding.chatKey, botId: binding.botId }
    this.persist()
    const outbox = this.enqueue({
      chatKey: binding.chatKey, botId: binding.botId, channel: chatChannel(binding.chatKey, binding.botId).channel,
      content: text, kind: 'approval-card', idempotencyKey: `approval:${record.id}`, sessionId: record.sessionId,
    })
    this.emit('approval-card', { id: record.id, detail: binding.chatKey })
    const transport = this.approvalTransport()
    if (transport !== undefined) {
      try {
        const result = await transport.sendCard(binding.chatKey, binding.botId, record, card)
        if (result.messageId !== undefined) {
          this.state.approvalMessages[record.id] = { chatKey: binding.chatKey, botId: binding.botId, messageId: result.messageId }
          this.persist()
        }
        const index = this.state.outbox.findIndex(item => item.id === outbox.id)
        if (index >= 0 && result.ok) {
          this.state.outbox[index] = { ...outbox, status: 'sent', attempts: outbox.attempts + 1, sentAt: nowIso(), lastAttemptAt: nowIso(), ...(result.messageId === undefined ? {} : { receipt: result.messageId }) }
          this.persist()
        }
        return
      } catch (error) {
        this.ctx.logger.warn('im-gateway approval card send failed: %s', String(error))
      }
    }
    await this.flushOutbox()
  }

  private approvalTransport(): ApprovalCardTransport | undefined {
    if (this.cardTransport !== undefined) return this.cardTransport
    const im = this.ctx.get('im')
    if (im === undefined || typeof im.send !== 'function') return undefined
    return {
      sendCard: async (chatKey, _botId, record, card) => {
        const result = await im.send(chatKey as ImChatKey, card as Fragment, { operationId: `approval:${record.id}` })
        const messageId = result.handle === undefined ? undefined : `${result.handle.bot}:${result.handle.createdAt}`
        return { ok: result.status === 'confirmed' || result.status === 'partial', ...(messageId === undefined ? {} : { messageId }) }
      },
    }
  }

  private cardTransport: ApprovalCardTransport | undefined

  /**
   * Inject a card transport for tests/embedding (or override the live `ctx.im.send` card path).
   * @param transport - transport parameter.
   * @returns The method result.
   */
  setApprovalCardTransport(transport: ApprovalCardTransport): () => void {
    this.cardTransport = transport
    return () => { if (this.cardTransport === transport) this.cardTransport = undefined }
  }

  /**
   * Handle an approval decision from an IM card button or direct callback.
   * @param action - action parameter.
   * @returns The method result.
   */
  handleApprovalAction(action: GatewayApprovalAction): { decided: boolean; outcome?: string; reason?: string } {
    const hub = this.ctx.get('approvalHub')
    if (hub === undefined) return { decided: false, reason: 'approval-hub-unavailable' }
    const pending = hub.pendingRecords().find((record: ApprovalHubRecord) => record.id === action.approvalId)
    if (pending === undefined) return { decided: false, reason: 'not-pending-or-expired' }
    const binding = this.state.approvalMessages[action.approvalId]
    if (action.chatKey !== undefined && binding !== undefined && action.chatKey !== binding.chatKey) {
      return { decided: false, reason: 'chat-mismatch' }
    }
    const outcome = action.decision === 'approve' ? 'allowed-once' : 'rejected'
    const decided = hub.decide(action.approvalId, outcome, { channel: 'im', userId: action.userId })
    if (!decided) return { decided: false, reason: 'already-decided-or-expired' }
    this.emit('approval-decided', { id: action.approvalId, detail: `${outcome}:${action.userId}` })
    return { decided: true, outcome }
  }

  private onButton(event: ImButtonEvent): void {
    if (!this.enabled) return
    const data = typeof event.data === 'object' && event.data !== null ? event.data as Record<string, unknown> : undefined
    let approvalId: string | undefined
    let decision: 'approve' | 'reject' | undefined
    if (event.id.startsWith('approval:approve:')) { approvalId = event.id.slice('approval:approve:'.length); decision = 'approve' }
    else if (event.id.startsWith('approval:reject:')) { approvalId = event.id.slice('approval:reject:'.length); decision = 'reject' }
    else if (typeof data?.['approvalId'] === 'string' && (data['decision'] === 'approve' || data['decision'] === 'reject')) {
      approvalId = data['approvalId']; decision = data['decision']
    }
    if (approvalId === undefined || decision === undefined) return
    const result = this.handleApprovalAction({
      approvalId, decision, userId: event.user.id, chatKey: event.chat.key,
    })
    let detail = 'failed'
    if (result.decided) detail = 'ok'
    else if (result.reason !== undefined) detail = result.reason
    this.emit('approval-button', { id: approvalId, detail: `${decision}:${detail}` })
  }

  private onApprovalDecided(record: ApprovalHubRecord, outcome: string, by: string): void {
    if (record.id.length === 0) return
    this.emit('approval-resolved', { id: record.id, detail: `${outcome}:${by}` })
  }

  /**
   * Number of approval cards sent/queued for tests and diagnostics.
   * @returns The method result.
   */
  approvalCardCount(): number { return Object.keys(this.state.approvalMessages).length }
}

export default ImGatewayService
