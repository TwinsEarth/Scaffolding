/**
 * In-process direct message hub for agent-to-agent communication.
 *
 * Peers register once with their tree identity; the hub validates every
 * envelope, enforces the tree policy/limits, records a hash-chained audit
 * entry, appends the message to the recipient inbox, and invokes any
 * registered synchronous handlers. Request/response correlation is built in
 * with bounded pending requests and per-request timeouts.
 *
 * @module @deepseek-ai/dsh-comm/hub
 */

import { randomUUID } from 'node:crypto'
import { AuditLog } from './audit.ts'
import { COMM_ERROR_CODES, CommError } from './errors.ts'
import {
  assertBroadcastAuthorized,
  assertUnicastAuthorized,
  createEnvelope,
  isIdentifier,
  isPlainObject,
  matchesPeerRef,
  peerRefOf,
} from './protocol.ts'
import {
  DEFAULT_COMM_POLICY,
  type CommBody,
  type CommBroadcastScope,
  type CommDeliveryReceipt,
  type CommEnvelope,
  type CommEnvelopeInput,
  type CommErrorInfo,
  type CommJsonObject,
  type CommPeer,
  type CommPeerInput,
  type CommPolicy,
  type CommProofRef,
  type CommRole,
} from './types.ts'

const ROLES: readonly CommRole[] = ['lead', 'subagent', 'external']
const RATE_WINDOW_MS = 60_000
const MAX_NAME_LENGTH = 128
const MAX_TAGS = 16
const MAX_TAG_LENGTH = 64

/** Construction options for {@link CommHub}. */
export interface CommHubOptions {
  policy?: Partial<CommPolicy>
  now?: () => number
  audit?: AuditLog
}

/** Options for one correlated request. */
export interface CommRequestOptions {
  id?: string
  timeoutMs?: number
  channel?: string
  ttlMs?: number
  traceId?: string
  proof?: CommProofRef
}

/** Response payload accepted by {@link CommHub.respond}. */
export interface CommResponseInput {
  body?: CommBody
  error?: CommErrorInfo
}

interface PendingRequest {
  requestId: string
  requesterPeerId: string
  targetPeerId: string
  resolve: (envelope: CommEnvelope) => void
  reject: (error: CommError) => void
  timer: ReturnType<typeof setTimeout>
}

/**
 * Validate a partial policy and merge it with {@link DEFAULT_COMM_POLICY}.
 * @param partial - Partial result to merge.
 * @returns The resulting value.
 */
export function resolveCommPolicy(partial: Partial<CommPolicy> = {}): CommPolicy {
  const numericKeys = [
    'maxPayloadBytes',
    'maxHops',
    'maxPeersPerTree',
    'maxPendingRequests',
    'requestTimeoutMs',
    'maxMessagesPerMinute',
    'maxBroadcastRecipients',
  ] as const
  for (const key of numericKeys) {
    const value = partial[key]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
      throw new CommError(COMM_ERROR_CODES.INVALID_CONFIG, `${key} must be a positive safe integer`)
    }
  }
  if (partial.allowPeerMessaging !== undefined && typeof partial.allowPeerMessaging !== 'boolean') {
    throw new CommError(COMM_ERROR_CODES.INVALID_CONFIG, 'allowPeerMessaging must be a boolean')
  }
  return { ...DEFAULT_COMM_POLICY, ...partial }
}

function auditFrom(input: unknown): string {
  if (!isPlainObject(input)) return 'unknown'
  const from = input.from
  if (isPlainObject(from) && typeof from.peerId === 'string') return from.peerId
  return 'unknown'
}

function auditKind(input: unknown): string {
  return isPlainObject(input) && typeof input.kind === 'string' ? input.kind : 'unknown'
}

/** In-process direct routing hub with policy checks, correlation, and audit. */
export class CommHub {
  /**
   * Policy governing external communication.
   */
  readonly policy: CommPolicy
  /**
   * Audit log shared across hub operations.
   */
  readonly audit: AuditLog
  private readonly now: () => number
  private readonly peers = new Map<string, CommPeer>()
  private readonly handlers = new Map<string, Set<(envelope: CommEnvelope) => void>>()
  private readonly inboxes = new Map<string, CommEnvelope[]>()
  private readonly pending = new Map<string, PendingRequest>()
  private readonly seenIds = new Set<string>()
  private readonly rateWindows = new Map<string, number[]>()
  private disposed = false

  constructor(options: CommHubOptions = {}) {
    this.policy = resolveCommPolicy(options.policy)
    this.now = options.now ?? (() => Date.now())
    this.audit = options.audit ?? new AuditLog(this.now)
  }

  /**
   * Register one peer. Lead peers anchor a tree (`peerId === treeId`),
   * subagents must name an already-registered parent, and external peers need
   * an existing lead in their tree.
   * @param input - Input payload.
   * @returns The resulting value.
   */
  registerPeer(input: CommPeerInput): CommPeer {
    if (this.disposed) throw new CommError(COMM_ERROR_CODES.SHUTDOWN, 'communication hub is shut down')
    if (!isPlainObject(input)) throw new CommError(COMM_ERROR_CODES.INVALID_PEER, 'peer must be an object')
    const raw: Record<string, unknown> = input
    const peerId = raw.peerId
    const treeId = raw.treeId
    const role = raw.role
    if (!isIdentifier(peerId)) throw new CommError(COMM_ERROR_CODES.INVALID_PEER, 'peerId must be an identifier')
    if (!isIdentifier(treeId)) throw new CommError(COMM_ERROR_CODES.INVALID_PEER, 'treeId must be an identifier')
    if (typeof role !== 'string' || !ROLES.includes(role as CommRole)) {
      throw new CommError(COMM_ERROR_CODES.INVALID_PEER, 'role must be lead, subagent, or external')
    }
    if (this.peers.has(peerId)) {
      throw new CommError(COMM_ERROR_CODES.DUPLICATE_PEER, `peer ${peerId} is already registered`)
    }
    const name = raw.name
    if (name !== undefined && (typeof name !== 'string' || name.length === 0 || name.length > MAX_NAME_LENGTH)) {
      throw new CommError(COMM_ERROR_CODES.INVALID_PEER, `name must be a non-empty string of at most ${MAX_NAME_LENGTH} characters`)
    }
    const tags = raw.tags
    if (tags !== undefined && (!Array.isArray(tags) || tags.length > MAX_TAGS
      || tags.some(tag => typeof tag !== 'string' || tag.length === 0 || tag.length > MAX_TAG_LENGTH))) {
      throw new CommError(COMM_ERROR_CODES.INVALID_PEER, `tags must be at most ${MAX_TAGS} non-empty strings of at most ${MAX_TAG_LENGTH} characters`)
    }
    const parentId = raw.parentId
    if (parentId !== undefined && !isIdentifier(parentId)) {
      throw new CommError(COMM_ERROR_CODES.INVALID_PEER, 'parentId must be an identifier')
    }
    const depthInput = raw.depth
    if (depthInput !== undefined && (typeof depthInput !== 'number' || !Number.isSafeInteger(depthInput) || depthInput < 0)) {
      throw new CommError(COMM_ERROR_CODES.INVALID_PEER, 'depth must be a non-negative safe integer')
    }

    let depth: number
    let resolvedParentId: string | undefined
    if (role === 'lead') {
      if (peerId !== treeId) throw new CommError(COMM_ERROR_CODES.INVALID_PEER, 'lead peerId must equal treeId')
      if (parentId !== undefined) throw new CommError(COMM_ERROR_CODES.INVALID_PEER, 'lead peers cannot have a parentId')
      if (depthInput !== undefined && depthInput !== 0) throw new CommError(COMM_ERROR_CODES.INVALID_PEER, 'lead depth must be 0')
      depth = 0
    } else if (role === 'external') {
      if (parentId !== undefined) throw new CommError(COMM_ERROR_CODES.INVALID_PEER, 'external peers cannot have a parentId')
      if (depthInput !== undefined && depthInput !== 0) throw new CommError(COMM_ERROR_CODES.INVALID_PEER, 'external depth must be 0')
      const lead = this.peers.get(treeId)
      if (lead === undefined || lead.role !== 'lead') {
        throw new CommError(COMM_ERROR_CODES.UNKNOWN_PEER, `external peer requires a registered lead for tree ${treeId}`)
      }
      depth = 0
    } else {
      if (parentId === undefined) throw new CommError(COMM_ERROR_CODES.INVALID_PEER, 'subagent peers require parentId')
      const parent = this.peers.get(parentId)
      if (parent === undefined) throw new CommError(COMM_ERROR_CODES.UNKNOWN_PEER, `parent peer ${parentId} is not registered`)
      if (parent.treeId !== treeId) throw new CommError(COMM_ERROR_CODES.TREE_MISMATCH, 'parent belongs to a different tree')
      if (parent.role === 'external') throw new CommError(COMM_ERROR_CODES.INVALID_PEER, 'external peers cannot have children')
      const expectedDepth = parent.depth + 1
      if (depthInput !== undefined && depthInput !== expectedDepth) {
        throw new CommError(COMM_ERROR_CODES.INVALID_PEER, `subagent depth must be ${expectedDepth}`)
      }
      depth = expectedDepth
      resolvedParentId = parentId
    }

    const treePeers = this.countTreePeers(treeId)
    if (treePeers >= this.policy.maxPeersPerTree) {
      throw new CommError(COMM_ERROR_CODES.PEER_LIMIT, `tree ${treeId} reached maxPeersPerTree ${this.policy.maxPeersPerTree}`)
    }

    const peer: CommPeer = {
      peerId,
      treeId,
      role: role as CommRole,
      depth,
      registeredAt: new Date(this.now()).toISOString(),
      ...(resolvedParentId === undefined ? {} : { parentId: resolvedParentId }),
      ...(name === undefined ? {} : { name: name }),
      ...(tags === undefined ? {} : { tags: [...tags as string[]] }),
    }
    this.peers.set(peerId, peer)
    return { ...peer }
  }

  /**
   * Remove one peer, its handlers/inbox, and reject pending requests that involve it.
   * @param peerId - Peer identifier.
   * @returns True when the condition holds.
   */
  unregisterPeer(peerId: string): boolean {
    if (!this.peers.delete(peerId)) return false
    this.handlers.delete(peerId)
    this.inboxes.delete(peerId)
    const failed: PendingRequest[] = []
    for (const [requestId, pending] of this.pending) {
      if (pending.requesterPeerId === peerId || pending.targetPeerId === peerId) {
        this.pending.delete(requestId)
        clearTimeout(pending.timer)
        failed.push(pending)
      }
    }
    for (const pending of failed) {
      pending.reject(new CommError(COMM_ERROR_CODES.UNKNOWN_PEER, `peer ${peerId} was unregistered while a request was pending`))
    }
    return true
  }

  /**
   * Return a copy of one registered peer, or undefined when absent.
   * @param peerId - Peer identifier.
   * @returns The result, or undefined when none applies.
   */
  getPeer(peerId: string): CommPeer | undefined {
    const peer = this.peers.get(peerId)
    if (peer === undefined) return undefined
    return peer.tags === undefined ? { ...peer } : { ...peer, tags: [...peer.tags] }
  }

  /**
   * Return registered peers in registration order, optionally filtered by tree.
   * @param treeId - Tree identifier.
   * @returns The matching entries.
   */
  listPeers(treeId?: string): CommPeer[] {
    const result: CommPeer[] = []
    for (const peer of this.peers.values()) {
      if (treeId !== undefined && peer.treeId !== treeId) continue
      result.push({ ...peer, ...(peer.tags === undefined ? {} : { tags: [...peer.tags] }) })
    }
    return result
  }

  /**
   * Subscribe a synchronous handler for messages delivered to a peer.
   * @returns an idempotent unsubscribe function.
   * @param peerId - Peer identifier.
   * @param handler - Message handler.
   */
  onMessage(peerId: string, handler: (envelope: CommEnvelope) => void): () => void {
    if (!this.peers.has(peerId)) throw new CommError(COMM_ERROR_CODES.UNKNOWN_PEER, `unknown peer ${peerId}`)
    if (typeof handler !== 'function') throw new CommError(COMM_ERROR_CODES.INVALID_PEER, 'handler must be a function')
    let set = this.handlers.get(peerId)
    if (set === undefined) {
      set = new Set()
      this.handlers.set(peerId, set)
    }
    set.add(handler)
    return () => {
      const current = this.handlers.get(peerId)
      if (current === undefined) return
      current.delete(handler)
      if (current.size === 0) this.handlers.delete(peerId)
    }
  }

  /**
   * Return a shallow copy of the delivered envelopes queued for a peer.
   * @param peerId - Peer identifier.
   * @returns The matching entries.
   */
  inbox(peerId: string): CommEnvelope[] {
    return [...(this.inboxes.get(peerId) ?? [])]
  }

  /**
   * Remove every queued envelope from a peer's inbox.
   * @param peerId - Peer identifier.
   */
  clearInbox(peerId: string): void {
    this.inboxes.delete(peerId)
  }

  /**
   * Validate, authorize, audit, and deliver one envelope.
   * @returns the normalized envelope and the recipient peer ids that accepted it.
   * @throws CommError for invalid, expired, over-limit, or unauthorized traffic;
   *   every rejected send is appended to the audit log.
   * @param input - Input payload.
   */
  send(input: CommEnvelopeInput): CommDeliveryReceipt {
    try {
      return this.deliver(input)
    } catch (error) {
      if (error instanceof CommError) {
        this.audit.append({
          type: 'comm.send',
          outcome: 'rejected',
          from: auditFrom(input),
          kind: auditKind(input),
          errorCode: error.code,
        })
      }
      throw error
    }
  }

  /**
   * Send one request and await the correlated response envelope.
   * @param fromPeerId - registered sender peer.
   * @param targetPeerId - registered target peer in the same tree.
   * @param body - request body.
   * @param options - optional explicit id, timeout, channel, ttl, trace, proof.
   * @throws CommError `COMM_REQUEST_TIMEOUT` when no response arrives in time.
   * @returns The resulting value.
   */
  request(fromPeerId: string, targetPeerId: string, body: CommBody, options: CommRequestOptions = {}): Promise<CommEnvelope> {
    if (this.disposed) throw new CommError(COMM_ERROR_CODES.SHUTDOWN, 'communication hub is shut down')
    const sender = this.peers.get(fromPeerId)
    if (sender === undefined) throw new CommError(COMM_ERROR_CODES.UNKNOWN_PEER, `unknown peer ${fromPeerId}`)
    const timeoutMs = options.timeoutMs ?? this.policy.requestTimeoutMs
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new CommError(COMM_ERROR_CODES.INVALID_CONFIG, 'timeoutMs must be a positive safe integer')
    }
    const id = options.id ?? randomUUID()
    if (!isIdentifier(id)) throw new CommError(COMM_ERROR_CODES.INVALID_ENVELOPE, 'request id must be an identifier')
    if (this.pending.has(id)) throw new CommError(COMM_ERROR_CODES.DUPLICATE_MESSAGE, `request ${id} is already pending`)
    if (this.pending.size >= this.policy.maxPendingRequests) {
      throw new CommError(COMM_ERROR_CODES.PENDING_LIMIT, `pending requests reached maxPendingRequests ${this.policy.maxPendingRequests}`)
    }
    const input: CommEnvelopeInput = {
      id,
      kind: 'request',
      from: peerRefOf(sender),
      to: { kind: 'agent', peerId: targetPeerId },
      body,
      ...(options.channel === undefined ? {} : { channel: options.channel }),
      ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
      ...(options.traceId === undefined ? {} : { traceId: options.traceId }),
      ...(options.proof === undefined ? {} : { proof: options.proof }),
    }
    const promise = new Promise<CommEnvelope>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.audit.append({
          type: 'comm.request',
          outcome: 'timeout',
          requestId: id,
          from: fromPeerId,
          to: targetPeerId,
        })
        reject(new CommError(COMM_ERROR_CODES.REQUEST_TIMEOUT, `request ${id} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      const unref = (timer as { unref?: () => void }).unref
      if (typeof unref === 'function') unref.call(timer)
      this.pending.set(id, {
        requestId: id,
        requesterPeerId: fromPeerId,
        targetPeerId,
        resolve,
        reject,
        timer,
      })
    })
    try {
      this.send(input)
    } catch (error) {
      const pending = this.pending.get(id)
      if (pending !== undefined) {
        this.pending.delete(id)
        clearTimeout(pending.timer)
      }
      throw error
    }
    return promise
  }

  /**
   * Send the correlated response for one received request envelope.
   * @param responderPeerId - Responding peer identifier.
   * @param requestEnvelope - Signed request envelope.
   * @param response - Response payload.
   * @param options - Call options.
   * @returns The resulting value.
   */
  respond(
    responderPeerId: string,
    requestEnvelope: CommEnvelope,
    response: CommResponseInput,
    options: { id?: string } = {},
  ): CommDeliveryReceipt {
    if (requestEnvelope.kind !== 'request') {
      throw new CommError(COMM_ERROR_CODES.INVALID_ENVELOPE, 'respond requires a request envelope')
    }
    const responder = this.peers.get(responderPeerId)
    if (responder === undefined) throw new CommError(COMM_ERROR_CODES.UNKNOWN_PEER, `unknown peer ${responderPeerId}`)
    const input: CommEnvelopeInput = {
      id: options.id ?? randomUUID(),
      kind: 'response',
      from: peerRefOf(responder),
      to: { kind: 'agent', peerId: requestEnvelope.from.peerId },
      channel: requestEnvelope.channel,
      correlationId: requestEnvelope.id,
      ...(response.body === undefined ? {} : { body: response.body }),
      ...(response.error === undefined ? {} : { error: response.error }),
    }
    return this.send(input)
  }

  /** Reject every pending request with `COMM_SHUTDOWN` and refuse further traffic. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const pending = [...this.pending.values()]
    this.pending.clear()
    for (const entry of pending) {
      clearTimeout(entry.timer)
      entry.reject(new CommError(COMM_ERROR_CODES.SHUTDOWN, 'communication hub was shut down'))
    }
  }

  private deliver(input: CommEnvelopeInput): CommDeliveryReceipt {
    if (this.disposed) throw new CommError(COMM_ERROR_CODES.SHUTDOWN, 'communication hub is shut down')
    if (!isPlainObject(input)) throw new CommError(COMM_ERROR_CODES.INVALID_ENVELOPE, 'envelope input must be an object')
    const rawFrom: unknown = (input as { from?: unknown }).from
    if (!isPlainObject(rawFrom) || typeof rawFrom.peerId !== 'string') {
      throw new CommError(COMM_ERROR_CODES.INVALID_ENVELOPE, 'from.peerId is required')
    }
    const sender = this.peers.get(rawFrom.peerId)
    if (sender === undefined) {
      throw new CommError(COMM_ERROR_CODES.UNAUTHORIZED, `sender ${rawFrom.peerId} is not registered`)
    }
    const envelope = createEnvelope(input, {
      now: this.now(),
      maxPayloadBytes: this.policy.maxPayloadBytes,
      maxHops: this.policy.maxHops,
    })
    if (!matchesPeerRef(sender, envelope.from)) {
      throw new CommError(COMM_ERROR_CODES.UNAUTHORIZED, `from does not match registered peer ${sender.peerId}`)
    }
    if (envelope.to.kind === 'broadcast') {
      const scope = envelope.to.scope
      assertBroadcastAuthorized(sender, scope, envelope.kind, this.policy)
      const recipients = this.resolveBroadcastRecipients(sender, scope)
      if (recipients.length > this.policy.maxBroadcastRecipients) {
        throw new CommError(
          COMM_ERROR_CODES.BROADCAST_TOO_LARGE,
          `broadcast matched ${recipients.length} recipients, above maxBroadcastRecipients ${this.policy.maxBroadcastRecipients}`,
        )
      }
      return this.commitDelivery(sender, envelope, recipients)
    }
    const target = this.peers.get(envelope.to.peerId)
    if (target === undefined) throw new CommError(COMM_ERROR_CODES.UNKNOWN_PEER, `unknown target peer ${envelope.to.peerId}`)
    assertUnicastAuthorized(sender, target, envelope.kind, this.policy)
    if (envelope.kind === 'response') {
      const correlationId = envelope.correlationId ?? ''
      const pending = this.pending.get(correlationId)
      if (pending === undefined || pending.targetPeerId !== sender.peerId || pending.requesterPeerId !== target.peerId) {
        throw new CommError(COMM_ERROR_CODES.CORRELATION_MISMATCH, `response ${envelope.id} does not match a pending request`)
      }
    }
    const receipt = this.commitDelivery(sender, envelope, [target])
    if (envelope.kind === 'response' && envelope.correlationId !== undefined) {
      this.settlePending(envelope.correlationId, { ...envelope, hop: envelope.hop + 1 })
    }
    return receipt
  }

  private commitDelivery(sender: CommPeer, envelope: CommEnvelope, recipients: readonly CommPeer[]): CommDeliveryReceipt {
    const dedupeKey = `${sender.peerId}\u0000${envelope.id}`
    if (this.seenIds.has(dedupeKey)) {
      throw new CommError(COMM_ERROR_CODES.DUPLICATE_MESSAGE, `message ${envelope.id} from ${sender.peerId} was already accepted`)
    }
    const now = this.now()
    const window = this.rateWindow(sender.peerId, now)
    if (window.length >= this.policy.maxMessagesPerMinute) {
      throw new CommError(COMM_ERROR_CODES.RATE_LIMITED, `sender ${sender.peerId} exceeded ${this.policy.maxMessagesPerMinute} messages per minute`)
    }
    window.push(now)
    this.rateWindows.set(sender.peerId, window)
    this.seenIds.add(dedupeKey)

    const delivered: CommEnvelope = { ...envelope, hop: envelope.hop + 1 }
    for (const recipient of recipients) {
      let inbox = this.inboxes.get(recipient.peerId)
      if (inbox === undefined) {
        inbox = []
        this.inboxes.set(recipient.peerId, inbox)
      }
      inbox.push(delivered)
      const handlers = this.handlers.get(recipient.peerId)
      if (handlers === undefined) continue
      for (const handler of [...handlers]) {
        try {
          handler(delivered)
        } catch {
          this.audit.append({
            type: 'comm.handler',
            outcome: 'error',
            envelopeId: envelope.id,
            recipient: recipient.peerId,
            errorCode: COMM_ERROR_CODES.HANDLER_ERROR,
          })
        }
      }
    }
    const toLabel = envelope.to.kind === 'agent' ? envelope.to.peerId : `broadcast:${envelope.to.scope}`
    const record: CommJsonObject = {
      type: 'comm.send',
      outcome: 'delivered',
      envelopeId: envelope.id,
      kind: envelope.kind,
      from: sender.peerId,
      to: toLabel,
      channel: envelope.channel,
      hop: envelope.hop,
      recipients: recipients.map(recipient => recipient.peerId),
      proofGate: envelope.proof?.gate ?? 'none',
    }
    this.audit.append(record)
    return { envelope, deliveredTo: recipients.map(recipient => recipient.peerId) }
  }

  private resolveBroadcastRecipients(sender: CommPeer, scope: CommBroadcastScope): CommPeer[] {
    const recipients: CommPeer[] = []
    for (const peer of this.peers.values()) {
      if (peer.peerId === sender.peerId || peer.treeId !== sender.treeId) continue
      let match = false
      switch (scope) {
        case 'children':
          match = peer.parentId === sender.peerId
          break
        case 'siblings':
          match = peer.role === 'subagent' && peer.parentId === sender.parentId
          break
        case 'subtree':
          match = peer.role === 'subagent' && this.isDescendant(peer, sender.peerId)
          break
        case 'tree':
          match = peer.role !== 'external'
          break
      }
      if (match) recipients.push(peer)
    }
    return recipients
  }

  private isDescendant(peer: CommPeer, ancestorId: string): boolean {
    let current: CommPeer | undefined = peer
    const visited = new Set<string>()
    while (current !== undefined && current.parentId !== undefined && !visited.has(current.peerId)) {
      if (current.parentId === ancestorId) return true
      visited.add(current.peerId)
      current = this.peers.get(current.parentId)
    }
    return false
  }

  private countTreePeers(treeId: string): number {
    let count = 0
    for (const peer of this.peers.values()) {
      if (peer.treeId === treeId) count += 1
    }
    return count
  }

  private rateWindow(peerId: string, now: number): number[] {
    const existing = this.rateWindows.get(peerId) ?? []
    const cutoff = now - RATE_WINDOW_MS
    return existing.filter(timestamp => timestamp > cutoff)
  }

  private settlePending(requestId: string, envelope: CommEnvelope): void {
    const pending = this.pending.get(requestId)
    if (pending === undefined) return
    this.pending.delete(requestId)
    clearTimeout(pending.timer)
    pending.resolve(envelope)
  }
}
