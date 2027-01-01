/**
 * Unified approval hub (v3.4.8 Beta P1-6).
 *
 * Centralizes approvals from DSH user-approval, AgentOS policy, and TeamAgent human gates
 * into one durable pending record. Registered channels (desktop, web, IM, ACP) see each
 * request once; the first decision wins globally. Every grant is one-shot and bound to
 * session, tool, argument hash, and expiry. All transitions are audit replayable.
 * @module @deepseek-ai/dsh-approval-hub
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import z from '@deepseek-ai/schemastery'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type { ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'

/**
 * Outcome recorded for an approval request.
 */
export type ApprovalHubOutcome = Exclude<ApprovalOutcome, 'unavailable'>
/**
 * Lifecycle status of an approval request.
 */
export type ApprovalHubStatus = 'pending' | 'decided' | 'expired' | 'cancelled'

/**
 * Configuration for the unified approval hub.
 */
export interface ApprovalHubConfig {
  /** Directory for durable approval records and audit log; defaults under `.scaffold/approval-hub`. */
  dataDir?: string
  /** Default lifetime of one pending request in milliseconds (default 120000). */
  ttlMs?: number
  /** Lifetime of a one-shot grant in milliseconds (default 60000). */
  grantTtlMs?: number
  /** Whether an unhooked request may fall back to legacy approval answerers when no channel is registered. */
  allowLegacyFallback?: boolean
}

/**
 * Durable pending approval record shared across channels.
 */
export interface ApprovalHubRecord {
  readonly id: string
  readonly requestId: string
  readonly dedupeKey: string
  readonly sessionId: string
  readonly agentId: string
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly paramsHash: string
  readonly createdAt: string
  readonly expiresAt: string
  readonly status: ApprovalHubStatus
  readonly outcome?: ApprovalHubOutcome
  readonly decidedAt?: string
  readonly decidedBy?: string
  readonly channel?: string
  readonly expired?: boolean
}

/**
 * One-shot grant bound to session, tool, parameters hash, and expiry.
 */
export interface ApprovalHubGrant {
  readonly id: string
  readonly requestId: string
  readonly sessionId: string
  readonly toolName: string
  readonly callId?: string
  readonly paramsHash: string
  readonly issuedTo?: string
  readonly issuedAt: string
  readonly expiresAt: string
  readonly consumed: boolean
  readonly consumedAt?: string
}

/**
 * Audit log entry for one approval transition.
 */
export interface ApprovalHubAuditEntry {
  readonly seq: number
  readonly at: string
  readonly event: 'requested' | 'decided' | 'expired' | 'cancelled' | 'grant-consumed' | 'restart-rejected'
  readonly id: string
  readonly data: Readonly<Record<string, unknown>>
}

/**
 * Channel seam that presents approval requests on desktop, Web, IM, or ACP.
 */
export interface ApprovalHubChannel {
  readonly id: string
  /** Present a pending request once; a throw is contained and never decides the request. */
  present(record: ApprovalHubRecord): void | Promise<void>
}

interface StoredState {
  records: ApprovalHubRecord[]
  grants: ApprovalHubGrant[]
  audit: ApprovalHubAuditEntry[]
}

interface PendingEntry {
  record: ApprovalHubRecord
  resolve: (outcome: ApprovalHubOutcome) => void
  timer?: ReturnType<typeof setTimeout>
  settled: boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    approvalHub: ApprovalHubService
  }
  interface Events {
    /** Broadcast exactly once to every channel when a new approval pending record is created. @mode emit
     * @param record - The newly created pending approval record.
     */
    'approval/hub/requested'(record: ApprovalHubRecord): void
    /** Broadcast when a pending request settles, whichever channel decided it. @mode emit
     * @param record - The settled approval record.
     * @param outcome - Final outcome of the request.
     * @param by - Channel or actor that decided the request.
     */
    'approval/hub/decided'(record: ApprovalHubRecord, outcome: ApprovalHubOutcome, by: string): void
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`
}

function hashParams(value: unknown): string {
  return sha256(canonical(value))
}

async function agentParamsHash(req: ApprovalRequestWithBinding, toolName: string): Promise<string> {
  try {
    return (await findAgentParamsHash(req, toolName)) ?? hashParams({ toolName, callId: req.callId ?? null })
  } catch (_sessionHistoryUnavailable) {
    // Session history may be unavailable during resume; fall back to the call identity hash.
  }
  return hashParams({ toolName, callId: req.callId ?? null })
}

async function findAgentParamsHash(req: ApprovalRequestWithBinding, toolName: string): Promise<string | undefined> {
  const events = await req.agent.session.readEvents()
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type !== 'tool/call') continue
    if (req.callId !== undefined && String(event.data.callId) !== String(req.callId)) continue
    if (req.callId === undefined && event.data.name !== toolName) continue
    const raw: unknown = event.data.arguments
    if (typeof raw === 'string') {
      try {
        const parsed: unknown = JSON.parse(raw)
        return hashParams(parsed)
      } catch { return sha256(raw) }
    }
    if (raw !== undefined) return hashParams(raw)
  }
  return undefined
}

type ApprovalRequestWithBinding = ApprovalRequestEvent & {
  readonly paramsHash?: string
  readonly expiresInMs?: number
}

/**
 * ApprovalHubService service (see package README for the full contract).
 */
export class ApprovalHubService extends Service {
  static Config: z<ApprovalHubConfig> = z.object({
    dataDir: z.string().default(''),
    ttlMs: z.number().default(120_000),
    grantTtlMs: z.number().default(60_000),
    allowLegacyFallback: z.boolean().default(true),
  })

  /**
   * Directory holding pending records, grants, and the audit log.
   */
  readonly dataDir: string
  /**
   * Approval request time-to-live in milliseconds.
   */
  readonly ttlMs: number
  /**
   * One-shot grant time-to-live in milliseconds.
   */
  readonly grantTtlMs: number
  /**
   * Whether unanswered requests fall back to the legacy approval service.
   */
  readonly allowLegacyFallback: boolean
  private readonly channels = new Map<string, ApprovalHubChannel>()
  private readonly pending = new Map<string, PendingEntry>()
  private readonly dedupe = new Map<string, PendingEntry>()
  private records: ApprovalHubRecord[]
  private grants: ApprovalHubGrant[]
  private audit: ApprovalHubAuditEntry[]
  private disposed = false

  constructor(ctx: Context, config: ApprovalHubConfig = {}) {
    super(ctx, 'approvalHub')
    this.dataDir = resolve(config.dataDir && config.dataDir.trim() !== '' ? config.dataDir : join(process.cwd(), '.scaffold', 'approval-hub'))
    this.ttlMs = Math.max(1, config.ttlMs ?? 120_000)
    this.grantTtlMs = Math.max(1, config.grantTtlMs ?? 60_000)
    this.allowLegacyFallback = config.allowLegacyFallback ?? true
    mkdirSync(this.dataDir, { recursive: true })
    const loaded = this.load()
    this.records = loaded.records
    this.grants = loaded.grants
    this.audit = loaded.audit
    this.expireRestartPending()
    ctx.on('approval/request', (request, next) => this.intercept(request, next), { prepend: true })
    ctx.effect(() => () => { this.disposeHub() })
  }

  private stateFile(): string { return join(this.dataDir, 'approvals.json') }

  private load(): StoredState {
    try {
      const parsed = JSON.parse(readFileSync(this.stateFile(), 'utf8')) as Partial<StoredState>
      return {
        records: Array.isArray(parsed.records) ? parsed.records : [],
        grants: Array.isArray(parsed.grants) ? parsed.grants : [],
        audit: Array.isArray(parsed.audit) ? parsed.audit : [],
      }
    } catch {
      return { records: [], grants: [], audit: [] }
    }
  }

  private persist(): void {
    const tmp = `${this.stateFile()}.tmp-${process.pid}-${randomUUID()}`
    writeFileSync(tmp, JSON.stringify({ records: this.records, grants: this.grants, audit: this.audit }, null, 2), 'utf8')
    renameSync(tmp, this.stateFile())
  }

  private expireRestartPending(): void {
    let changed = false
    for (let i = 0; i < this.records.length; i += 1) {
      const record = this.records[i]
      if (record === undefined) continue
      if (record.status !== 'pending') continue
      changed = true
      const now = new Date().toISOString()
      const rejected: ApprovalHubRecord = {
        ...record, status: 'expired', expired: true, outcome: 'rejected', decidedAt: now, decidedBy: 'restart',
      }
      this.appendAudit('restart-rejected', record.id, { outcome: 'rejected', reason: 'process restart' })
      this.records[i] = rejected
    }
    if (changed) this.persist()
  }

  private appendAudit(event: ApprovalHubAuditEntry['event'], id: string, data: Record<string, unknown>): void {
    this.audit.push({ seq: this.audit.length + 1, at: new Date().toISOString(), event, id, data })
  }

  /**
   * Register one presentation channel. Each channel receives every new pending request once.
   * @param channel - channel id and present callback.
   * @returns disposer that unregisters the channel.
   */
  registerChannel(channel: ApprovalHubChannel): () => void {
    if (!channel.id.trim()) throw new HarnessError('approval channel id must be non-empty', 'INVALID_APPROVAL_CHANNEL')
    this.channels.set(channel.id, channel)
    return () => { if (this.channels.get(channel.id) === channel) this.channels.delete(channel.id) }
  }

  /**
   * Number of registered presentation channels (used by tests and diagnostics).
   * @returns The method result.
   */
  channelCount(): number { return this.channels.size }

  /**
   * Compute the canonical argument hash for a tool call from the session event log (or call identity fallback).
   * @param agent - agent parameter.
   * @param toolName - toolName parameter.
   * @param callId - callId parameter.
   * @returns The method result.
   */
  paramsHashFor(
    agent: { readonly session?: { readonly id?: unknown; readonly readEvents?: () => Promise<readonly unknown[]> } } | undefined,
    toolName: string,
    callId?: string,
  ): Promise<string> {
    const request = { agent, toolName, ...(callId === undefined ? {} : { callId }) } as ApprovalRequestWithBinding
    return agentParamsHash(request, toolName)
  }

  /**
   * Intercept every existing `approval/request` waterfall call.
   * With registered channels the hub owns the request; with none and legacy fallback enabled the old answerers run.
   */
  private async intercept(req: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>): Promise<ApprovalOutcome> {
    if (this.channels.size === 0 && this.allowLegacyFallback) return await next()
    if (req.signal?.aborted) return 'cancelled'
    const extended = req as ApprovalRequestWithBinding
    const toolName = req.toolName
    const paramsHash = typeof extended.paramsHash === 'string' && extended.paramsHash !== '' ? extended.paramsHash : await agentParamsHash(extended, toolName)
    const outcome = await this.request({
      agent: req.agent,
      toolName,
      ...(req.callId === undefined ? {} : { callId: String(req.callId) }),
      ...(req.reason === undefined ? {} : { reason: req.reason }),
      paramsHash,
      ...(extended.expiresInMs === undefined ? {} : { ttlMs: extended.expiresInMs }),
      ...(req.signal === undefined ? {} : { signal: req.signal }),
    })
    return outcome
  }

  /**
   * Create or join one durable pending approval. Re-submitting the same dedupe key returns the same pending promise.
   * @param input - request identity and binding fields.
   * @returns decision outcome; expiry settles as rejected.
   */
  request(input: {
    readonly requestId?: string
    readonly dedupeKey?: string
    readonly agent?: { readonly id?: string; readonly session?: { readonly id?: unknown } }
    readonly sessionId?: string
    readonly toolName: string
    readonly callId?: string
    readonly reason?: string
    readonly paramsHash?: string
    readonly params?: unknown
    readonly ttlMs?: number
    readonly signal?: AbortSignal
    readonly createdAtMs?: number
  }): Promise<ApprovalHubOutcome> {
    const rawSessionId: unknown = input.sessionId ?? input.agent?.session?.id
    let sessionId = ''
    if (typeof rawSessionId === 'string') sessionId = rawSessionId
    else if (rawSessionId !== undefined) sessionId = JSON.stringify(rawSessionId)
    const agentId = input.agent?.id ?? sessionId
    const paramsHash = input.paramsHash ?? hashParams(input.params ?? { toolName: input.toolName, callId: input.callId ?? null })
    const dedupeKey = input.dedupeKey ?? `${sessionId}:${input.toolName}:${input.callId ?? paramsHash}`
    const existing = this.dedupe.get(dedupeKey)
    if (existing !== undefined && !existing.settled) return new Promise<ApprovalHubOutcome>((resolveOutcome) => {
      const prior = existing.resolve
      existing.resolve = (outcome) => { prior(outcome); resolveOutcome(outcome) }
    })
    const requestId = input.requestId ?? `hub-${randomUUID()}`
    const now = input.createdAtMs ?? Date.now()
    const ttlMs = Math.max(1, input.ttlMs ?? this.ttlMs)
    const expiresAt = new Date(now + ttlMs).toISOString()
    const record: ApprovalHubRecord = {
      id: requestId,
      requestId,
      dedupeKey,
      sessionId,
      agentId,
      toolName: input.toolName,
      ...(input.callId === undefined ? {} : { callId: input.callId }),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      paramsHash,
      createdAt: new Date(now).toISOString(),
      expiresAt,
      status: 'pending',
    }
    return new Promise<ApprovalHubOutcome>((resolveOutcome) => {
      const entry: PendingEntry = { record, resolve: resolveOutcome, settled: false }
      if (input.signal !== undefined) {
        if (input.signal.aborted) {
          entry.settled = true
          const cancelled: ApprovalHubRecord = { ...record, status: 'cancelled', outcome: 'cancelled', decidedAt: new Date().toISOString(), decidedBy: 'signal' }
          this.records.push(cancelled)
          this.appendAudit('cancelled', record.id, { outcome: 'cancelled' })
          this.persist()
          resolveOutcome('cancelled')
          return
        }
        input.signal.addEventListener('abort', () => {
          this.settle(entry, 'cancelled', 'signal', 'cancelled')
        }, { once: true })
      }
      entry.timer = setTimeout(() => {
        this.settle(entry, 'expired', 'timeout', 'rejected')
      }, ttlMs)
      entry.timer.unref()
      this.pending.set(record.id, entry)
      this.dedupe.set(dedupeKey, entry)
      this.records.push(record)
      this.appendAudit('requested', record.id, {
        sessionId, agentId, toolName: input.toolName, callId: input.callId ?? null, paramsHash, expiresAt,
        channels: [...this.channels.keys()],
      })
      this.persist()
      this.ctx.emit('approval/hub/requested', record)
      for (const channel of this.channels.values()) {
        try {
          const presented = channel.present(record)
          if (presented && typeof (presented).catch === 'function') {
            ;(presented).catch((error: unknown) => {
              this.ctx.logger.warn('approval channel %s present failed: %s', channel.id, String(error))
            })
          }
        } catch (error: unknown) {
          this.ctx.logger.warn('approval channel %s present failed: %s', channel.id, String(error))
        }
      }
    })
  }

  /**
   * Record a decision from any channel. Only the first decision settles the pending request.
   * @param id - approval request id or dedupe key.
   * @param outcome - allowed-once, rejected, or cancelled.
   * @param actor - channel id and optional user identity.
   * @returns whether this decision settled the request.
   */
  decide(id: string, outcome: ApprovalHubOutcome, actor: { readonly channel?: string; readonly userId?: string } = {}): boolean {
    let entry = this.pending.get(id)
    if (entry === undefined) {
      const found = this.records.find(record => record.id === id || record.dedupeKey === id)
      if (found === undefined) return false
      entry = this.dedupe.get(found.dedupeKey)
      if (entry === undefined) return false
    }
    if (entry.settled) return false
    const by = [actor.channel, actor.userId].filter((value): value is string => value !== undefined && value !== '').join(':') || 'unknown'
    this.settle(entry, outcome === 'cancelled' ? 'cancelled' : 'decided', by, outcome)
    return true
  }

  private settle(entry: PendingEntry, status: ApprovalHubStatus, by: string, outcome: ApprovalHubOutcome): void {
    if (entry.settled) return
    entry.settled = true
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    const now = new Date().toISOString()
    const settled: ApprovalHubRecord = {
      ...entry.record,
      status,
      outcome,
      decidedAt: now,
      decidedBy: by,
      ...(by === 'timeout' ? { expired: true } : {}),
    }
    entry.record = settled
    const index = this.records.findIndex(record => record.id === entry.record.id)
    if (index >= 0) this.records[index] = settled
    this.pending.delete(settled.id)
    let auditEvent: ApprovalHubAuditEntry['event'] = 'decided'
    if (status === 'expired') auditEvent = 'expired'
    else if (status === 'cancelled') auditEvent = 'cancelled'
    this.appendAudit(auditEvent, settled.id, { outcome, by })
    if (outcome === 'allowed-once') {
      this.grants.push({
        id: `grant-${randomUUID()}`,
        requestId: settled.id,
        sessionId: settled.sessionId,
        toolName: settled.toolName,
        ...(settled.callId === undefined ? {} : { callId: settled.callId }),
        paramsHash: settled.paramsHash,
        ...(by === 'unknown' ? {} : { issuedTo: by }),
        issuedAt: now,
        expiresAt: new Date(Date.now() + this.grantTtlMs).toISOString(),
        consumed: false,
      })
    }
    this.persist()
    entry.resolve(outcome)
    this.ctx.emit('approval/hub/decided', settled, outcome, by)
  }

  /**
   * Consume a one-shot grant only when session, tool, argument hash, and expiry all match exactly.
   * @param binding - caller identity and action parameters.
   * @returns true only for the first valid matching consumption; default deny.
   */
  consumeGrant(binding: {
    readonly sessionId: string
    readonly toolName: string
    readonly paramsHash?: string
    readonly params?: unknown
    readonly nowMs?: number
  }): boolean {
    const hash = binding.paramsHash ?? hashParams(binding.params ?? {})
    const now = binding.nowMs ?? Date.now()
    for (const grant of this.grants) {
      if (grant.consumed) continue
      if (grant.sessionId !== binding.sessionId || grant.toolName !== binding.toolName || grant.paramsHash !== hash) continue
      if (Date.parse(grant.expiresAt) <= now) continue
      const consumed: ApprovalHubGrant = { ...grant, consumed: true, consumedAt: new Date(now).toISOString() }
      const index = this.grants.indexOf(grant)
      this.grants[index] = consumed
      this.appendAudit('grant-consumed', grant.requestId, { grantId: grant.id, sessionId: grant.sessionId, toolName: grant.toolName, paramsHash: hash })
      this.persist()
      return true
    }
    return false
  }

  /**
   * Inspect whether a matching grant is still valid without consuming it.
   * @param binding - binding parameter.
   * @returns The method result.
   */
  hasValidGrant(
    binding: {
      readonly sessionId: string
      readonly toolName: string
      readonly paramsHash?: string
      readonly params?: unknown
      readonly nowMs?: number
    },
  ): boolean {
    const hash = binding.paramsHash ?? hashParams(binding.params ?? {})
    const now = binding.nowMs ?? Date.now()
    return this.grants.some(grant => !grant.consumed && grant.sessionId === binding.sessionId
      && grant.toolName === binding.toolName && grant.paramsHash === hash && Date.parse(grant.expiresAt) > now)
  }

  /**
   * All known records (pending and settled), newest last.
   * @returns The method result.
   */
  list(): readonly ApprovalHubRecord[] { return this.records }

  /**
   * Current pending records.
   * @returns The method result.
   */
  pendingRecords(): readonly ApprovalHubRecord[] { return [...this.pending.values()].map(entry => entry.record) }

  /**
   * All one-shot grants.
   * @returns The method result.
   */
  listGrants(): readonly ApprovalHubGrant[] { return this.grants }

  /**
   * Ordered audit log for replay.
   * @returns The method result.
   */
  auditLog(): readonly ApprovalHubAuditEntry[] { return this.audit }

  /**
   * Replay audit entries into the terminal status of each request.
   * @returns The method result.
   */
  replayAudit(): Readonly<Record<string, { status: ApprovalHubStatus; outcome?: ApprovalHubOutcome; decidedAt?: string }>> {
    const states: Record<string, { status: ApprovalHubStatus; outcome?: ApprovalHubOutcome; decidedAt?: string }> = {}
    for (const entry of this.audit) {
      if (entry.event === 'requested') states[entry.id] = { status: 'pending' }
      else if (entry.event === 'decided') states[entry.id] = { status: 'decided', outcome: entry.data['outcome'] as ApprovalHubOutcome, decidedAt: entry.at }
      else if (entry.event === 'expired' || entry.event === 'restart-rejected') states[entry.id] = { status: 'expired', outcome: 'rejected', decidedAt: entry.at }
      else if (entry.event === 'cancelled') states[entry.id] = { status: 'cancelled', outcome: 'cancelled', decidedAt: entry.at }
    }
    return states
  }

  private disposeHub(): void {
    this.disposed = true
    for (const entry of [...this.pending.values()]) this.settle(entry, 'cancelled', 'dispose', 'cancelled')
    for (const entry of [...this.pending.values()]) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      entry.settled = true
    }
    this.pending.clear()
  }

  /** Whether the hub has been disposed. */
  get isDisposed(): boolean { return this.disposed }
}

export default ApprovalHubService
