/**
 * Shared wire types for the Scaffold Main Communication Layer (MCL).
 *
 * The protocol is deliberately transport-agnostic: the in-process hub and the
 * external SDK gateway both exchange these JSON-safe envelopes so an envelope
 * can be logged, replayed, or forwarded over a future out-of-process transport
 * without changing its meaning.
 *
 * @module @deepseek-ai/dsh-comm/types
 */

/** Protocol identifier carried by every internal agent envelope. */
export const COMM_PROTOCOL_ID = 'scaffold.comm/1' as const

/** Protocol identifier carried by Rattle proof bundles. */
export const PROOF_PROTOCOL_ID = 'scaffold.proof/1' as const

/** Channel used when a sender omits `channel`. */
export const COMM_DEFAULT_CHANNEL = 'default'

/** JSON primitive accepted inside payloads, errors, and audit records. */
export type CommJsonPrimitive = string | number | boolean | null

/** JSON object accepted inside payloads and audit records. */
export interface CommJsonObject {
  [key: string]: CommJsonValue
}

/** Any JSON-serializable value carried by the communication layer. */
export type CommJsonValue = CommJsonPrimitive | CommJsonValue[] | CommJsonObject

/** Who a peer is in its agent tree. External peers only talk to the lead. */
export type CommRole = 'lead' | 'subagent' | 'external'

/** Envelope kinds. Requests expect a correlated response; events are one-way. */
export type CommKind = 'request' | 'response' | 'event'

/** Broadcast scopes resolved relative to the sender inside one tree. */
export type CommBroadcastScope = 'children' | 'siblings' | 'subtree' | 'tree'

/** Stable identity fields stamped on every envelope and checked by the hub. */
export interface CommPeerRef {
  peerId: string
  treeId: string
  role: CommRole
  depth: number
  parentId?: string
}

/** Registered agent peer held by the hub. */
export interface CommPeer extends CommPeerRef {
  registeredAt: string
  name?: string
  tags?: string[]
}

/** Input accepted by `CommHub.registerPeer`. */
export interface CommPeerInput {
  peerId: string
  treeId: string
  role: CommRole
  parentId?: string
  depth?: number
  name?: string
  tags?: string[]
}

/** Unicast to one peer, or a scope-bounded broadcast to peers in the same tree. */
export type CommRecipient =
  | { kind: 'agent'; peerId: string }
  | { kind: 'broadcast'; scope: CommBroadcastScope }

/** Application-level message body. */
export interface CommBody {
  type: string
  payload?: CommJsonValue
}

/** Structured failure carried by a `response` envelope or thrown as a `CommError`. */
export interface CommErrorInfo {
  code: string
  message: string
  details?: CommJsonValue
}

/**
 * Rattle proof reference attached to an envelope that claims verified work.
 * The full proof bundle stays in the verifier/audit store; the envelope carries
 * only the contract id, bundle hash, and gate outcome so logs stay small.
 */
export interface CommProofRef {
  contractId: string
  bundleHash: string
  gate: 'passed' | 'not-required'
}

/** Complete envelope accepted by `validateEnvelope` and returned by the hub. */
export interface CommEnvelope {
  protocol: typeof COMM_PROTOCOL_ID
  id: string
  kind: CommKind
  from: CommPeerRef
  to: CommRecipient
  channel: string
  sentAt: string
  hop: number
  body?: CommBody
  correlationId?: string
  error?: CommErrorInfo
  ttlMs?: number
  proof?: CommProofRef
  traceId?: string
}

/** Input accepted by `createEnvelope` / `CommHub.send`; defaults are filled in. */
export interface CommEnvelopeInput {
  id: string
  kind: CommKind
  from: CommPeerRef
  to: CommRecipient
  channel?: string
  sentAt?: string
  hop?: number
  body?: CommBody
  correlationId?: string
  error?: CommErrorInfo
  ttlMs?: number
  proof?: CommProofRef
  traceId?: string
}

/** Result of one accepted send. */
export interface CommDeliveryReceipt {
  envelope: CommEnvelope
  deliveredTo: string[]
}

/** Deployment limits for the communication hub. */
export interface CommPolicy {
  /** Maximum UTF-8 byte size accepted for one message payload. */
  maxPayloadBytes: number
  /** Maximum forwarding hops an envelope may traverse. */
  maxHops: number
  /** Maximum peers allowed under one peer tree. */
  maxPeersPerTree: number
  /** Maximum number of requests awaiting a response at once. */
  maxPendingRequests: number
  /** Milliseconds before a pending request expires. */
  requestTimeoutMs: number
  /** Per-sender message rate limit within a rolling minute. */
  maxMessagesPerMinute: number
  /** Whether peers may message each other directly without a lead. */
  allowPeerMessaging: boolean
  /** Maximum recipients allowed in one broadcast message. */
  maxBroadcastRecipients: number
}

/** Default policy used when no overrides are supplied. */
export const DEFAULT_COMM_POLICY: CommPolicy = {
  maxPayloadBytes: 65_536,
  maxHops: 8,
  maxPeersPerTree: 64,
  maxPendingRequests: 128,
  requestTimeoutMs: 30_000,
  maxMessagesPerMinute: 120,
  allowPeerMessaging: true,
  maxBroadcastRecipients: 32,
}
