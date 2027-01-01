/**
 * Envelope validation, construction, and the internal routing policy.
 *
 * Policy summary:
 * - Every internal message stays inside one agent tree (`treeId`).
 * - The lead may unicast to any tree member and broadcast to any scope.
 * - A subagent may unicast to the lead, its parent, its children, and (when
 *   `allowPeerMessaging` is enabled) any other subagent in the same tree.
 * - A subagent may broadcast to `children`/`subtree`, and to `siblings` only
 *   when peer messaging is enabled; `tree` broadcasts are lead-only.
 * - External peers may only unicast with the lead of their tree; the lead is
 *   the only internal peer that may unicast to an external peer.
 * - Requests and broadcasts are not mixed: only `event` envelopes broadcast.
 *
 * @module @deepseek-ai/dsh-comm/protocol
 */

import { COMM_ERROR_CODES, CommError } from './errors.ts'
import {
  COMM_DEFAULT_CHANNEL,
  COMM_PROTOCOL_ID,
  type CommBody,
  type CommBroadcastScope,
  type CommEnvelope,
  type CommEnvelopeInput,
  type CommErrorInfo,
  type CommJsonValue,
  type CommKind,
  type CommPeer,
  type CommPeerRef,
  type CommProofRef,
  type CommRecipient,
  type CommRole,
} from './types.ts'

/** Default envelope payload limit in bytes. */
export const DEFAULT_MAX_PAYLOAD_BYTES = 65_536

/** Default hop limit for envelopes. */
export const DEFAULT_MAX_HOPS = 8

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const CHANNEL = /^[a-z0-9][a-z0-9._-]{0,63}$/
const BODY_TYPE = /^[a-z][a-z0-9._-]{0,63}$/
const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,63}$/
const PROOF_HASH = /^[a-f0-9]{64}$/
const ROLES: readonly CommRole[] = ['lead', 'subagent', 'external']
const KINDS: readonly CommKind[] = ['request', 'response', 'event']
const SCOPES: readonly CommBroadcastScope[] = ['children', 'siblings', 'subtree', 'tree']

/** Limits and clock applied while validating an envelope. */
export interface EnvelopeLimits {
  maxPayloadBytes?: number
  maxHops?: number
  now?: number
}

/** Policy subset consulted by the pure authorization helpers. */
export interface PeerPolicyView {
  allowPeerMessaging: boolean
}

/**
 * True when `value` is a non-array, non-null object.
 * @param value - Value to process.
 * @returns True when the value matches the guard.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * True when `value` matches the identifier grammar used for peer, tree, and message ids.
 * @param value - Value to process.
 * @returns True when the value matches the guard.
 */
export function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && IDENTIFIER.test(value)
}

/**
 * True when `value` matches the channel grammar.
 * @param value - Value to process.
 * @returns True when the value matches the guard.
 */
export function isChannel(value: unknown): value is string {
  return typeof value === 'string' && CHANNEL.test(value)
}

/**
 * True when `value` matches the message body type grammar.
 * @param value - Value to process.
 * @returns True when the value matches the guard.
 */
export function isBodyType(value: unknown): value is string {
  return typeof value === 'string' && BODY_TYPE.test(value)
}

/**
 * True when `value` is JSON-serializable: finite numbers, strings, booleans,
 * null, arrays, and plain objects, with no cycles.
 * @param value - Value to process.
 * @param stack - Error stack or stack of entries.
 * @returns True when the value matches the guard.
 */
export function isCommJsonValue(value: unknown, stack: Set<object> = new Set()): value is CommJsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'object') return false
  if (stack.has(value)) return false
  stack.add(value)
  try {
    if (Array.isArray(value)) {
      return value.every(item => isCommJsonValue(item, stack))
    }
    const prototype: unknown = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return false
    return Object.keys(value).every(key => isCommJsonValue((value as Record<string, unknown>)[key], stack))
  } finally {
    stack.delete(value)
  }
}

/**
 * UTF-8 byte length of a JSON-serialized value.
 * @param value - Value to process.
 * @returns The numeric result.
 */
export function jsonByteLength(value: CommJsonValue): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

/**
 * Build a clean peer reference from a registered peer.
 * @param peer - Peer record.
 * @returns The resulting value.
 */
export function peerRefOf(peer: CommPeer): CommPeerRef {
  return {
    peerId: peer.peerId,
    treeId: peer.treeId,
    role: peer.role,
    depth: peer.depth,
    ...(peer.parentId === undefined ? {} : { parentId: peer.parentId }),
  }
}

/**
 * Compare identity fields so a sender cannot spoof another peer in `from`.
 * @param peer - Peer record.
 * @param ref - Reference to resolve.
 * @returns True when the condition holds.
 */
export function matchesPeerRef(peer: CommPeer, ref: CommPeerRef): boolean {
  return peer.peerId === ref.peerId
    && peer.treeId === ref.treeId
    && peer.role === ref.role
    && peer.depth === ref.depth
    && peer.parentId === ref.parentId
}

function invalid(message: string, details?: CommJsonValue): never {
  throw new CommError(COMM_ERROR_CODES.INVALID_ENVELOPE, message, details)
}

function validatePeerRef(raw: unknown, field: string): CommPeerRef {
  if (!isPlainObject(raw)) invalid(`${field} must be an object`)
  if (!isIdentifier(raw.peerId)) invalid(`${field}.peerId must be an identifier`)
  if (!isIdentifier(raw.treeId)) invalid(`${field}.treeId must be an identifier`)
  const role = raw.role
  if (typeof role !== 'string' || !ROLES.includes(role as CommRole)) invalid(`${field}.role is invalid`)
  const depth = raw.depth
  if (typeof depth !== 'number' || !Number.isSafeInteger(depth) || depth < 0) invalid(`${field}.depth must be a non-negative integer`)
  const parentId = raw.parentId
  if (parentId !== undefined && !isIdentifier(parentId)) invalid(`${field}.parentId must be an identifier`)
  if (role === 'lead' && depth !== 0) invalid(`${field}: lead depth must be 0`)
  if (role === 'subagent' && depth < 1) invalid(`${field}: subagent depth must be at least 1`)
  if (role === 'external' && depth !== 0) invalid(`${field}: external depth must be 0`)
  if ((role === 'lead' || role === 'external') && parentId !== undefined) {
    invalid(`${field}: ${role} peers cannot have a parentId`)
  }
  if (role === 'subagent' && parentId === undefined) {
    invalid(`${field}: subagent peers require a parentId`)
  }
  if (parentId !== undefined && parentId === raw.peerId) {
    invalid(`${field}: parentId must differ from peerId`)
  }
  return {
    peerId: raw.peerId,
    treeId: raw.treeId,
    role: role as CommRole,
    depth,
    ...(parentId === undefined ? {} : { parentId }),
  }
}

function validateRecipient(raw: unknown): CommRecipient {
  if (!isPlainObject(raw)) invalid('to must be an object')
  if (raw.kind === 'agent') {
    if (!isIdentifier(raw.peerId)) invalid('to.peerId must be an identifier')
    return { kind: 'agent', peerId: raw.peerId }
  }
  if (raw.kind === 'broadcast') {
    const scope = raw.scope
    if (typeof scope !== 'string' || !SCOPES.includes(scope as CommBroadcastScope)) invalid('to.scope is invalid')
    return { kind: 'broadcast', scope: scope as CommBroadcastScope }
  }
  invalid('to.kind must be agent or broadcast')
}

function validateBody(raw: unknown, maxPayloadBytes: number): CommBody {
  if (!isPlainObject(raw)) invalid('body must be an object')
  if (!isBodyType(raw.type)) invalid('body.type must be a lowercase dotted type')
  const body: CommBody = { type: raw.type }
  if (raw.payload !== undefined) {
    if (!isCommJsonValue(raw.payload)) invalid('body.payload must be JSON-serializable')
    if (jsonByteLength(raw.payload) > maxPayloadBytes) {
      throw new CommError(COMM_ERROR_CODES.PAYLOAD_TOO_LARGE, `body.payload exceeds ${maxPayloadBytes} bytes`)
    }
    body.payload = raw.payload
  }
  return body
}

function validateErrorInfo(raw: unknown, maxPayloadBytes: number): CommErrorInfo {
  if (!isPlainObject(raw)) invalid('error must be an object')
  if (typeof raw.code !== 'string' || !ERROR_CODE.test(raw.code)) invalid('error.code must be an uppercase code')
  if (typeof raw.message !== 'string' || raw.message.length === 0 || raw.message.length > 2048) {
    invalid('error.message must be a non-empty string of at most 2048 characters')
  }
  const error: CommErrorInfo = { code: raw.code, message: raw.message }
  if (raw.details !== undefined) {
    if (!isCommJsonValue(raw.details)) invalid('error.details must be JSON-serializable')
    if (jsonByteLength(raw.details) > maxPayloadBytes) {
      throw new CommError(COMM_ERROR_CODES.PAYLOAD_TOO_LARGE, `error.details exceeds ${maxPayloadBytes} bytes`)
    }
    error.details = raw.details
  }
  return error
}

function validateProofRef(raw: unknown): CommProofRef {
  if (!isPlainObject(raw)) invalid('proof must be an object')
  if (!isIdentifier(raw.contractId)) invalid('proof.contractId must be an identifier')
  if (typeof raw.bundleHash !== 'string' || !PROOF_HASH.test(raw.bundleHash)) {
    invalid('proof.bundleHash must be a lowercase SHA-256 hex digest')
  }
  if (raw.gate !== 'passed' && raw.gate !== 'not-required') invalid('proof.gate must be passed or not-required')
  return { contractId: raw.contractId, bundleHash: raw.bundleHash, gate: raw.gate }
}

/**
 * Validate an unknown envelope and return a clean copy with defaults applied.
 * @throws CommError `COMM_UNSUPPORTED_PROTOCOL`, `COMM_INVALID_ENVELOPE`,
 *   `COMM_PAYLOAD_TOO_LARGE`, `COMM_HOP_LIMIT`, or `COMM_TTL_EXPIRED`.
 * @param raw - Raw input text.
 * @param limits - Size or rate limits.
 * @returns The resulting value.
 */
export function validateEnvelope(raw: unknown, limits: EnvelopeLimits = {}): CommEnvelope {
  if (!isPlainObject(raw)) invalid('envelope must be an object')
  if (typeof raw.protocol !== 'string') invalid('protocol must be a string')
  if (raw.protocol !== COMM_PROTOCOL_ID) {
    throw new CommError(COMM_ERROR_CODES.UNSUPPORTED_PROTOCOL, `unsupported protocol ${JSON.stringify(raw.protocol)}`)
  }
  if (!isIdentifier(raw.id)) invalid('id must be an identifier')
  const kind = raw.kind
  if (typeof kind !== 'string' || !KINDS.includes(kind as CommKind)) invalid('kind must be request, response, or event')
  const from = validatePeerRef(raw.from, 'from')
  const to = validateRecipient(raw.to)
  const channel = raw.channel === undefined ? COMM_DEFAULT_CHANNEL : raw.channel
  if (!isChannel(channel)) invalid('channel is invalid')
  if (typeof raw.sentAt !== 'string' || !Number.isFinite(Date.parse(raw.sentAt))) invalid('sentAt must be an ISO timestamp')
  const sentAt = raw.sentAt
  const maxHops = limits.maxHops ?? DEFAULT_MAX_HOPS
  const hop = raw.hop === undefined ? 0 : raw.hop
  if (typeof hop !== 'number' || !Number.isSafeInteger(hop) || hop < 0) invalid('hop must be a non-negative integer')
  if (hop > maxHops) throw new CommError(COMM_ERROR_CODES.HOP_LIMIT, `hop ${hop} exceeds maxHops ${maxHops}`)

  const now = limits.now ?? Date.now()
  let ttlMs: number | undefined
  if (raw.ttlMs !== undefined) {
    if (typeof raw.ttlMs !== 'number' || !Number.isSafeInteger(raw.ttlMs) || raw.ttlMs < 1) invalid('ttlMs must be a positive integer')
    ttlMs = raw.ttlMs
    if (now > Date.parse(sentAt) + raw.ttlMs) {
      throw new CommError(COMM_ERROR_CODES.TTL_EXPIRED, 'envelope TTL has expired')
    }
  }

  const traceId = raw.traceId
  if (traceId !== undefined && !isIdentifier(traceId)) invalid('traceId must be an identifier')

  const correlationId = raw.correlationId
  if (correlationId !== undefined && !isIdentifier(correlationId)) invalid('correlationId must be an identifier')
  if (kind === 'response' && correlationId === undefined) invalid('response envelopes require correlationId')
  if (kind !== 'response' && correlationId !== undefined) invalid('only response envelopes carry correlationId')

  const maxPayloadBytes = limits.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES
  const body = raw.body === undefined ? undefined : validateBody(raw.body, maxPayloadBytes)
  const error = raw.error === undefined ? undefined : validateErrorInfo(raw.error, maxPayloadBytes)
  if (kind === 'response') {
    if (body === undefined && error === undefined) invalid('response envelopes require body or error')
  } else {
    if (body === undefined) invalid(`${kind} envelopes require body`)
    if (error !== undefined) invalid('only response envelopes carry error')
  }
  const proof = raw.proof === undefined ? undefined : validateProofRef(raw.proof)

  return {
    protocol: COMM_PROTOCOL_ID,
    id: raw.id,
    kind: kind as CommKind,
    from,
    to,
    channel,
    sentAt,
    hop,
    ...(body === undefined ? {} : { body }),
    ...(correlationId === undefined ? {} : { correlationId }),
    ...(error === undefined ? {} : { error }),
    ...(ttlMs === undefined ? {} : { ttlMs }),
    ...(proof === undefined ? {} : { proof }),
    ...(traceId === undefined ? {} : { traceId }),
  }
}

/**
 * Fill defaults (`channel`, `hop`, `sentAt`) on a typed envelope input and validate it.
 * @param input - Input payload.
 * @param limits - Size or rate limits.
 * @returns The resulting value.
 */
export function createEnvelope(input: CommEnvelopeInput, limits: EnvelopeLimits = {}): CommEnvelope {
  if (!isPlainObject(input)) invalid('envelope input must be an object')
  const now = limits.now ?? Date.now()
  const raw: Record<string, unknown> = {
    ...input,
    protocol: COMM_PROTOCOL_ID,
    channel: input.channel ?? COMM_DEFAULT_CHANNEL,
    hop: input.hop ?? 0,
    sentAt: input.sentAt ?? new Date(now).toISOString(),
  }
  return validateEnvelope(raw, limits)
}

/**
 * Authorize one unicast delivery against the internal tree policy.
 * @throws CommError `COMM_TREE_MISMATCH` or `COMM_FORBIDDEN`.
 * @param sender - Sender peer identifier.
 * @param target - Target peer identifier.
 * @param kind - Message kind.
 * @param policy - Policy to evaluate against.
 */
export function assertUnicastAuthorized(sender: CommPeer, target: CommPeer, kind: CommKind, policy: PeerPolicyView): void {
  if (sender.treeId !== target.treeId) {
    throw new CommError(COMM_ERROR_CODES.TREE_MISMATCH, `peer ${sender.peerId} and ${target.peerId} belong to different trees`)
  }
  if (sender.role === 'external') {
    if (target.role !== 'lead') {
      throw new CommError(COMM_ERROR_CODES.FORBIDDEN, 'external peers may only message the tree lead')
    }
    return
  }
  if (target.role === 'external') {
    if (sender.role !== 'lead') {
      throw new CommError(COMM_ERROR_CODES.FORBIDDEN, 'only the tree lead may message an external peer')
    }
    return
  }
  if (sender.role === 'lead') return
  if (target.role === 'lead' || target.peerId === sender.parentId || target.parentId === sender.peerId) return
  if (policy.allowPeerMessaging) return
  throw new CommError(COMM_ERROR_CODES.FORBIDDEN, `peer messaging is disabled; ${kind} to ${target.peerId} is not allowed`)
}

/**
 * Authorize one broadcast scope against the internal tree policy.
 * @throws CommError `COMM_FORBIDDEN`.
 * @param sender - Sender peer identifier.
 * @param scope - Scope to derive the context from.
 * @param kind - Message kind.
 * @param policy - Policy to evaluate against.
 */
export function assertBroadcastAuthorized(
  sender: CommPeer,
  scope: CommBroadcastScope,
  kind: CommKind,
  policy: PeerPolicyView,
): void {
  if (kind !== 'event') {
    throw new CommError(COMM_ERROR_CODES.FORBIDDEN, 'broadcasts must be event envelopes')
  }
  if (sender.role === 'external') {
    throw new CommError(COMM_ERROR_CODES.FORBIDDEN, 'external peers cannot broadcast')
  }
  if (scope === 'tree' && sender.role !== 'lead') {
    throw new CommError(COMM_ERROR_CODES.FORBIDDEN, 'tree broadcasts are lead-only')
  }
  if (scope === 'siblings' && !policy.allowPeerMessaging) {
    throw new CommError(COMM_ERROR_CODES.FORBIDDEN, 'sibling broadcasts require peer messaging')
  }
}
