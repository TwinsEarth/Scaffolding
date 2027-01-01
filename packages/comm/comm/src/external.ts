/**
 * External SDK gateway: bounded capabilities with graded permissions.
 *
 * External callers never receive the internal hub instance. They authenticate
 * as an {@link ExternalPrincipal} whose tier (`observe` < `session` < `mutate`
 * < `admin`), scopes, and optional session allowlist are checked on every
 * call. Each method is registered with the minimum tier and exact scopes it
 * needs, so an integration can expose a narrow read-only face or a broad
 * administrative one without changing callers' transport.
 *
 * @module @deepseek-ai/dsh-comm/external
 */

import { randomUUID } from 'node:crypto'
import { AuditLog, type AuditLogEntry } from './audit.ts'
import { COMM_ERROR_CODES, CommError } from './errors.ts'
import type { CommHub } from './hub.ts'
import {
  isBodyType,
  isChannel,
  isCommJsonValue,
  isIdentifier,
  isPlainObject,
  peerRefOf,
} from './protocol.ts'
import {
  COMM_PROTOCOL_ID,
  type CommBody,
  type CommEnvelope,
  type CommJsonObject,
  type CommJsonValue,
  type CommPeer,
} from './types.ts'

/** Ordered permission tiers. A principal may call methods at or below its tier. */
export type ExternalTier = 'observe' | 'session' | 'mutate' | 'admin'

/** Tier ordering used for comparisons. */
export const EXTERNAL_TIER_LEVEL: Record<ExternalTier, number> = {
  observe: 0,
  session: 1,
  mutate: 2,
  admin: 3,
}

const TIERS: readonly ExternalTier[] = ['observe', 'session', 'mutate', 'admin']
const METHOD_NAME = /^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)+$/
const RATE_WINDOW_MS = 60_000

/** Authenticated external caller identity. */
export interface ExternalPrincipal {
  id: string
  tier: ExternalTier
  scopes: string[]
  /** When present, session-scoped operations are limited to these session ids. */
  allowedSessions?: string[]
}

/** Per-call context handed to an external method handler. */
export interface ExternalCallContext {
  principal: ExternalPrincipal
  requestId: string
  now: number
  /** Throw `EXT_SESSION_DENIED` when `sessionId` is outside the principal allowlist. */
  assertSession(sessionId: string): void
}

/** Handler for one external method. Return value must be JSON-serializable. */
export type ExternalMethodHandler = (
  params: CommJsonValue | undefined,
  context: ExternalCallContext,
) => CommJsonValue | Promise<CommJsonValue>

/** Full registration for one external method. */
export interface ExternalMethodSpec {
  name: string
  tier: ExternalTier
  scopes: string[]
  description: string
  handler: ExternalMethodHandler
}

/** Public descriptor returned by discovery; never includes the handler. */
export interface ExternalMethodDescriptor {
  name: string
  tier: ExternalTier
  scopes: string[]
  description: string
}

/** Construction options for {@link ExternalGateway}. */
export interface ExternalGatewayOptions {
  now?: () => number
  audit?: AuditLog
  maxCallsPerMinute?: number
}

/**
 * True when `value` is one of the four permission tiers.
 * @param value - Value to process.
 * @returns True when the value matches the guard.
 */
export function isExternalTier(value: unknown): value is ExternalTier {
  return typeof value === 'string' && TIERS.includes(value as ExternalTier)
}

/**
 * True when `value` is a well-formed external principal.
 * @param value - Value to process.
 * @returns True when the value matches the guard.
 */
export function isExternalPrincipal(value: unknown): value is ExternalPrincipal {
  if (!isPlainObject(value)) return false
  if (!isIdentifier(value.id)) return false
  if (!isExternalTier(value.tier)) return false
  if (!Array.isArray(value.scopes) || value.scopes.some(scope => typeof scope !== 'string' || scope.length === 0)) return false
  if (value.allowedSessions !== undefined
    && (!Array.isArray(value.allowedSessions) || value.allowedSessions.some(session => !isIdentifier(session)))) {
    return false
  }
  return true
}

function principalSnapshot(principal: ExternalPrincipal): ExternalPrincipal {
  return {
    id: principal.id,
    tier: principal.tier,
    scopes: [...principal.scopes],
    ...(principal.allowedSessions === undefined ? {} : { allowedSessions: [...principal.allowedSessions] }),
  }
}

function methodDescriptors(spec: ExternalMethodSpec): ExternalMethodDescriptor {
  return { name: spec.name, tier: spec.tier, scopes: [...spec.scopes], description: spec.description }
}

function envelopeToJson(envelope: CommEnvelope): CommJsonValue {
  return JSON.parse(JSON.stringify(envelope)) as CommJsonValue
}

/** Bounded external capability gateway with tier/scope/session/rate checks and audit. */
export class ExternalGateway {
  /**
   * Audit log used for external gateway operations.
   */
  readonly audit: AuditLog
  private readonly now: () => number
  private readonly maxCallsPerMinute: number
  private readonly methods = new Map<string, ExternalMethodSpec>()
  private readonly callWindows = new Map<string, number[]>()

  constructor(options: ExternalGatewayOptions = {}) {
    const maxCalls = options.maxCallsPerMinute ?? 120
    if (!Number.isSafeInteger(maxCalls) || maxCalls < 1) {
      throw new CommError(COMM_ERROR_CODES.INVALID_CONFIG, 'maxCallsPerMinute must be a positive safe integer')
    }
    this.maxCallsPerMinute = maxCalls
    this.now = options.now ?? (() => Date.now())
    this.audit = options.audit ?? new AuditLog(this.now)
  }

  /**
   * Register one external method. Names are unique and dotted (`comm.ping`).
   * @param spec - Method specification.
   * @returns The resulting value.
   */
  registerMethod(spec: ExternalMethodSpec): ExternalMethodDescriptor {
    if (!isPlainObject(spec)) throw new CommError(COMM_ERROR_CODES.INVALID_METHOD, 'method spec must be an object')
    const name = spec.name
    if (typeof name !== 'string' || name.length > 128 || !METHOD_NAME.test(name)) {
      throw new CommError(COMM_ERROR_CODES.INVALID_METHOD, 'method name must be a dotted lowerCamel name such as comm.ping')
    }
    if (!isExternalTier(spec.tier)) throw new CommError(COMM_ERROR_CODES.INVALID_METHOD, 'method tier is invalid')
    if (!Array.isArray(spec.scopes) || spec.scopes.some(scope => typeof scope !== 'string' || scope.length === 0)) {
      throw new CommError(COMM_ERROR_CODES.INVALID_METHOD, 'method scopes must be an array of non-empty strings')
    }
    if (typeof spec.description !== 'string' || spec.description.length === 0) {
      throw new CommError(COMM_ERROR_CODES.INVALID_METHOD, 'method description must be a non-empty string')
    }
    if (typeof spec.handler !== 'function') throw new CommError(COMM_ERROR_CODES.INVALID_METHOD, 'method handler must be a function')
    if (this.methods.has(name)) throw new CommError(COMM_ERROR_CODES.DUPLICATE_METHOD, `method ${name} is already registered`)
    const stored: ExternalMethodSpec = {
      name,
      tier: spec.tier,
      scopes: [...spec.scopes],
      description: spec.description,
      handler: spec.handler,
    }
    this.methods.set(name, stored)
    return methodDescriptors(stored)
  }

  /**
   * Register several methods in order.
   * @param specs - Method specifications.
   * @returns The matching entries.
   */
  registerMethods(specs: readonly ExternalMethodSpec[]): ExternalMethodDescriptor[] {
    return specs.map(spec => this.registerMethod(spec))
  }

  /**
   * List methods the principal is allowed to call, hiding everything else.
   * @param principal - Caller principal.
   * @returns The matching entries.
   */
  listMethods(principal: ExternalPrincipal): ExternalMethodDescriptor[] {
    if (!isExternalPrincipal(principal)) throw new CommError(COMM_ERROR_CODES.INVALID_PRINCIPAL, 'invalid external principal')
    const result: ExternalMethodDescriptor[] = []
    for (const spec of this.methods.values()) {
      if (this.isAllowed(principal, spec)) result.push(methodDescriptors(spec))
    }
    return result
  }

  /**
   * Invoke one method under the principal's permissions.
   * @throws CommError with a stable `EXT_*` code for every denial or failure.
   * @param principal - Caller principal.
   * @param methodName - External method name.
   * @param params - Tool input parameters.
   * @returns The resulting value.
   */
  async invoke(principal: ExternalPrincipal, methodName: string, params?: CommJsonValue): Promise<CommJsonValue> {
    if (!isExternalPrincipal(principal)) throw new CommError(COMM_ERROR_CODES.INVALID_PRINCIPAL, 'invalid external principal')
    if (params !== undefined && !isCommJsonValue(params)) {
      this.reject(principal.id, methodName, COMM_ERROR_CODES.INVALID_PARAMS, 'error')
      throw new CommError(COMM_ERROR_CODES.INVALID_PARAMS, 'params must be JSON-serializable')
    }
    const spec = this.methods.get(methodName)
    if (spec === undefined) {
      this.reject(principal.id, methodName, COMM_ERROR_CODES.UNKNOWN_METHOD, 'rejected')
      throw new CommError(COMM_ERROR_CODES.UNKNOWN_METHOD, `unknown method ${methodName}`)
    }
    if (EXTERNAL_TIER_LEVEL[principal.tier] < EXTERNAL_TIER_LEVEL[spec.tier]) {
      this.reject(principal.id, methodName, COMM_ERROR_CODES.FORBIDDEN_TIER, 'rejected')
      throw new CommError(COMM_ERROR_CODES.FORBIDDEN_TIER, `method ${methodName} requires tier ${spec.tier}`)
    }
    const missingScope = spec.scopes.find(scope => !principal.scopes.includes('*') && !principal.scopes.includes(scope))
    if (missingScope !== undefined) {
      this.reject(principal.id, methodName, COMM_ERROR_CODES.SCOPE_DENIED, 'rejected')
      throw new CommError(COMM_ERROR_CODES.SCOPE_DENIED, `missing required scope ${missingScope}`)
    }
    const now = this.now()
    const window = (this.callWindows.get(principal.id) ?? []).filter(timestamp => timestamp > now - RATE_WINDOW_MS)
    if (window.length >= this.maxCallsPerMinute) {
      this.reject(principal.id, methodName, COMM_ERROR_CODES.EXT_RATE_LIMITED, 'rejected')
      throw new CommError(COMM_ERROR_CODES.EXT_RATE_LIMITED, `principal ${principal.id} exceeded ${this.maxCallsPerMinute} calls per minute`)
    }
    window.push(now)
    this.callWindows.set(principal.id, window)

    const snapshot = principalSnapshot(principal)
    const context: ExternalCallContext = {
      principal: snapshot,
      requestId: randomUUID(),
      now,
      assertSession: (sessionId: string): void => {
        if (snapshot.allowedSessions !== undefined && !snapshot.allowedSessions.includes(sessionId)) {
          throw new CommError(COMM_ERROR_CODES.SESSION_DENIED, `session ${sessionId} is outside the principal allowlist`)
        }
      },
    }
    try {
      const result = await spec.handler(params, context)
      if (!isCommJsonValue(result)) {
        throw new CommError(COMM_ERROR_CODES.HANDLER_ERROR, 'method handler returned a non-JSON value')
      }
      this.audit.append({
        type: 'external.call',
        outcome: 'ok',
        principalId: snapshot.id,
        tier: snapshot.tier,
        method: methodName,
        requestId: context.requestId,
      })
      return result
    } catch (error) {
      if (error instanceof CommError) {
        this.reject(snapshot.id, methodName, error.code, 'rejected', context.requestId)
        throw error
      }
      this.reject(snapshot.id, methodName, COMM_ERROR_CODES.HANDLER_ERROR, 'error', context.requestId)
      throw new CommError(COMM_ERROR_CODES.HANDLER_ERROR, error instanceof Error ? error.message : 'method handler failed')
    }
  }

  private isAllowed(principal: ExternalPrincipal, spec: ExternalMethodSpec): boolean {
    if (EXTERNAL_TIER_LEVEL[principal.tier] < EXTERNAL_TIER_LEVEL[spec.tier]) return false
    return spec.scopes.every(scope => principal.scopes.includes('*') || principal.scopes.includes(scope))
  }

  private reject(principalId: string, method: string, errorCode: string, outcome: 'rejected' | 'error', requestId?: string): void {
    this.audit.append({
      type: 'external.call',
      outcome,
      principalId,
      method,
      errorCode,
      ...(requestId === undefined ? {} : { requestId }),
    })
  }
}

function invalidParams(message: string): never {
  throw new CommError(COMM_ERROR_CODES.INVALID_PARAMS, message)
}

function externalPeerId(principalId: string, sessionId: string): string {
  return `external:${principalId}:${sessionId}`
}

function peerToJson(peer: CommPeer): CommJsonObject {
  return {
    peerId: peer.peerId,
    treeId: peer.treeId,
    role: peer.role,
    depth: peer.depth,
    registeredAt: peer.registeredAt,
    ...(peer.parentId === undefined ? {} : { parentId: peer.parentId }),
    ...(peer.name === undefined ? {} : { name: peer.name }),
    ...(peer.tags === undefined ? {} : { tags: [...peer.tags] }),
  }
}

function auditEntryToJson(entry: AuditLogEntry): CommJsonObject {
  return {
    seq: entry.seq,
    ts: entry.ts,
    prevHash: entry.prevHash,
    hash: entry.hash,
    record: entry.record,
  }
}

/**
 * Register the default bounded SDK catalog on a gateway.
 *
 * | method | tier | scopes | purpose |
 * | --- | --- | --- | --- |
 * | `comm.ping` | observe | — | protocol handshake |
 * | `comm.peers.list` | observe | `comm.read` | discover visible peers |
 * | `comm.audit.tail` | observe | `comm.audit` | read the hash-chained tail |
 * | `comm.inbox.read` | session | `comm.read` | read a peer inbox in an allowed session |
 * | `comm.message.send` | session | `comm.send` | send an event/request to the session lead |
 * @param gateway - Comm gateway instance.
 * @param hub - Comm hub instance.
 * @returns The matching entries.
 */
export function bindCommMethods(gateway: ExternalGateway, hub: CommHub): ExternalMethodDescriptor[] {
  return gateway.registerMethods([
    {
      name: 'comm.ping',
      tier: 'observe',
      scopes: [],
      description: 'Handshake: return the comm protocol id and gateway clock.',
      handler: (_params, context) => ({ protocol: COMM_PROTOCOL_ID, now: context.now }),
    },
    {
      name: 'comm.peers.list',
      tier: 'observe',
      scopes: ['comm.read'],
      description: 'List peers visible to the principal, optionally restricted to one allowed session.',
      handler: (params, context) => {
        if (params !== undefined && !isPlainObject(params)) invalidParams('params must be an object')
        const sessionId = params === undefined ? undefined : params.sessionId
        if (sessionId !== undefined) {
          if (!isIdentifier(sessionId)) invalidParams('sessionId must be an identifier')
          context.assertSession(sessionId)
        }
        let visible: CommPeer[]
        if (sessionId !== undefined) {
          visible = hub.listPeers(sessionId)
        } else if (context.principal.allowedSessions !== undefined) {
          visible = context.principal.allowedSessions.flatMap(id => hub.listPeers(id))
        } else {
          visible = hub.listPeers()
        }
        return { peers: visible.map(peerToJson) }
      },
    },
    {
      name: 'comm.audit.tail',
      tier: 'observe',
      scopes: ['comm.audit'],
      description: 'Return the latest hash-chained audit entries (default 20, max 100).',
      handler: (params) => {
        if (params !== undefined && !isPlainObject(params)) invalidParams('params must be an object')
        const limit = params === undefined || params.limit === undefined ? 20 : params.limit
        if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
          invalidParams('limit must be an integer between 1 and 100')
        }
        return { entries: hub.audit.tail(limit).map(auditEntryToJson) }
      },
    },
    {
      name: 'comm.inbox.read',
      tier: 'session',
      scopes: ['comm.read'],
      description: 'Read the queued envelopes of one peer inside an allowed session.',
      handler: (params, context) => {
        if (!isPlainObject(params)) invalidParams('params must be an object with sessionId')
        const sessionId = params.sessionId
        if (!isIdentifier(sessionId)) invalidParams('sessionId must be an identifier')
        context.assertSession(sessionId)
        const requestedPeer = params.peerId
        if (requestedPeer !== undefined && !isIdentifier(requestedPeer)) invalidParams('peerId must be an identifier')
        const peerId = requestedPeer ?? externalPeerId(context.principal.id, sessionId)
        const peer = hub.getPeer(peerId)
        if (requestedPeer !== undefined && peer === undefined) {
          throw new CommError(COMM_ERROR_CODES.UNKNOWN_PEER, `unknown peer ${peerId}`)
        }
        if (peer !== undefined && peer.treeId !== sessionId) {
          throw new CommError(COMM_ERROR_CODES.TREE_MISMATCH, `peer ${peerId} does not belong to session ${sessionId}`)
        }
        return { messages: hub.inbox(peerId).map(envelopeToJson) }
      },
    },
    {
      name: 'comm.message.send',
      tier: 'session',
      scopes: ['comm.send'],
      description: 'Send an event or request from the session external peer to the tree lead.',
      handler: async (params, context) => {
        if (!isPlainObject(params)) invalidParams('params must be an object with sessionId and type')
        const sessionId = params.sessionId
        if (!isIdentifier(sessionId)) invalidParams('sessionId must be an identifier')
        context.assertSession(sessionId)
        const type = params.type
        if (!isBodyType(type)) invalidParams('type must be a lowercase dotted body type')
        const kind = params.kind ?? 'event'
        if (kind !== 'event' && kind !== 'request') invalidParams('kind must be event or request')
        const channel = params.channel
        if (channel !== undefined && !isChannel(channel)) invalidParams('channel is invalid')
        const ttlMs = params.ttlMs
        if (ttlMs !== undefined && (typeof ttlMs !== 'number' || !Number.isSafeInteger(ttlMs) || ttlMs < 1)) {
          invalidParams('ttlMs must be a positive integer')
        }
        const payload = params.payload
        if (payload !== undefined && !isCommJsonValue(payload)) invalidParams('payload must be JSON-serializable')

        const lead = hub.listPeers(sessionId).find(peer => peer.role === 'lead')
        if (lead === undefined) {
          throw new CommError(COMM_ERROR_CODES.UNKNOWN_PEER, `session ${sessionId} has no registered lead peer`)
        }
        const peerId = externalPeerId(context.principal.id, sessionId)
        let extPeer = hub.getPeer(peerId)
        if (extPeer === undefined) {
          extPeer = hub.registerPeer({ peerId, treeId: sessionId, role: 'external', name: context.principal.id })
        }
        const body: CommBody = { type, ...(payload === undefined ? {} : { payload }) }
        if (kind === 'request') {
          const requestId = randomUUID()
          const response = await hub.request(peerId, lead.peerId, body, {
            id: requestId,
            ...(channel === undefined ? {} : { channel }),
            ...(ttlMs === undefined ? {} : { ttlMs }),
          })
          return { accepted: true, kind: 'request', messageId: requestId, response: envelopeToJson(response) }
        }
        const receipt = hub.send({
          id: randomUUID(),
          kind: 'event',
          from: peerRefOf(extPeer),
          to: { kind: 'agent', peerId: lead.peerId },
          body,
          ...(channel === undefined ? {} : { channel }),
          ...(ttlMs === undefined ? {} : { ttlMs }),
        })
        return { accepted: true, kind: 'event', messageId: receipt.envelope.id, deliveredTo: receipt.deliveredTo }
      },
    },
  ])
}

/** JSON-RPC 2.0 success response. */
export interface JsonRpcSuccessResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result: CommJsonValue
}

/** JSON-RPC 2.0 error response. */
export interface JsonRpcErrorResponse {
  jsonrpc: '2.0'
  id: string | number | null
  error: {
    code: number
    message: string
    data?: CommJsonValue
  }
}

/** JSON-RPC 2.0 response envelope. */
export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse

function rpcError(id: string | number | null, code: number, message: string, commCode?: string): JsonRpcErrorResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(commCode === undefined ? {} : { data: { code: commCode } }),
    },
  }
}

/**
 * Adapt one raw JSON-RPC 2.0 request object to {@link ExternalGateway.invoke}.
 * Maps MCL error codes onto JSON-RPC numeric codes while preserving the stable
 * `data.code` string for SDK clients.
 * @param gateway - Comm gateway instance.
 * @param principal - Caller principal.
 * @param raw - Raw input text.
 * @returns The resulting value.
 */
export async function handleJsonRpcRequest(
  gateway: ExternalGateway,
  principal: ExternalPrincipal,
  raw: unknown,
): Promise<JsonRpcResponse> {
  if (!isPlainObject(raw)) return rpcError(null, -32600, 'Invalid Request', COMM_ERROR_CODES.INVALID_REQUEST)
  const rawId = raw.id
  let id: string | number | null
  if (rawId === undefined || rawId === null) {
    id = null
  } else if (typeof rawId === 'string' || typeof rawId === 'number') {
    id = rawId
  } else {
    return rpcError(null, -32600, 'Invalid Request: id must be a string, number, or null', COMM_ERROR_CODES.INVALID_REQUEST)
  }
  if (raw.jsonrpc !== '2.0' || typeof raw.method !== 'string' || raw.method.length === 0) {
    return rpcError(id, -32600, 'Invalid Request', COMM_ERROR_CODES.INVALID_REQUEST)
  }
  const params = raw.params
  if (params !== undefined && !isCommJsonValue(params)) {
    return rpcError(id, -32602, 'Invalid params', COMM_ERROR_CODES.INVALID_PARAMS)
  }
  try {
    const result = await gateway.invoke(principal, raw.method, params)
    return { jsonrpc: '2.0', id, result }
  } catch (error) {
    if (!(error instanceof CommError)) {
      return rpcError(id, -32603, 'Internal error', COMM_ERROR_CODES.HANDLER_ERROR)
    }
    if (error.code === COMM_ERROR_CODES.UNKNOWN_METHOD) return rpcError(id, -32601, error.message, error.code)
    if (error.code === COMM_ERROR_CODES.INVALID_PARAMS) return rpcError(id, -32602, error.message, error.code)
    if (error.code === COMM_ERROR_CODES.INVALID_PRINCIPAL || error.code === COMM_ERROR_CODES.INVALID_REQUEST) {
      return rpcError(id, -32600, error.message, error.code)
    }
    return rpcError(id, -32000, error.message, error.code)
  }
}
