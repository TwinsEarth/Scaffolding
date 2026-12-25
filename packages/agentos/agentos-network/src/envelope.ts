import { canonicalJson, randomId, sha256Hex, toIso } from '@deepseek-ai/dsh-agentos-core'
import {
  AGENTNET_PROTOCOL_VERSION,
  NETWORK_MESSAGE_TYPES,
  deriveAgentId,
  signCanonical,
  verifyCanonicalSignature,
  type LocalIdentity,
  type NetworkMessageType,
} from './identity.ts'

/**
 * Signed, replay-protected AgentNet message envelope.
 */
export interface SignedEnvelope {
  readonly protocol: string
  readonly type: NetworkMessageType
  readonly messageId: string
  readonly nonce: string
  readonly fromAgentId: string
  readonly fromPublicKey: string
  readonly toAgentId?: string | undefined
  readonly sentAt: string
  readonly expiresAt: string
  readonly body: Record<string, unknown>
  readonly signature: string
}

/**
 * Result of verifying an incoming envelope's authenticity and freshness.
 */
export type EnvelopeVerificationResult =
  | { ok: true; envelope: SignedEnvelope }
  | { ok: false; code: string; reason: string }

/**
 * Create and sign a `SignedEnvelope` (canonical JSON covers every field except `signature`).
 * @param identity - sender identity (private key never placed in envelope).
 * @param input - message type, body, recipient, nonce, and TTL options.
 * @returns signed envelope.
 */
export function createSignedEnvelope(
  identity: LocalIdentity,
  input: {
    type: NetworkMessageType
    body: Record<string, unknown>
    toAgentId?: string
    nonce?: string
    messageId?: string
    ttlMs?: number
    nowMs?: number
  },
): SignedEnvelope {
  const nowMs = input.nowMs ?? Date.now()
  const base: Omit<SignedEnvelope, 'signature'> = {
    protocol: AGENTNET_PROTOCOL_VERSION,
    type: input.type,
    messageId: input.messageId ?? randomId('msg'),
    nonce: input.nonce ?? sha256Hex(randomId('nonce') + String(nowMs)).slice(0, 40),
    fromAgentId: identity.agentId,
    fromPublicKey: identity.publicKey,
    ...(input.toAgentId !== undefined ? { toAgentId: input.toAgentId } : {}),
    sentAt: toIso(nowMs),
    expiresAt: toIso(nowMs + (input.ttlMs ?? 5 * 60 * 1000)),
    body: input.body,
  }
  return { ...base, signature: signCanonical(identity.privateKeyPem, canonicalJson(base)) }
}

/**
  * Verify envelope protocol, key binding, Ed25519 signature, and time window (including clock-skew bound). Does not mutate replay
  * state (see ReplayGuard).
 * @param raw - untrusted candidate object.
 * @param options - `nowMs` and `clockSkewMs` (default 30s).
 * @returns verification result.
 */
export function verifyEnvelope(raw: unknown, options: { nowMs?: number; clockSkewMs?: number } = {}): EnvelopeVerificationResult {
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, code: 'AGENTOS_ENVELOPE_SIGNATURE_INVALID', reason: 'envelope must be an object' }
  }
  const env = raw as Record<string, unknown>
  if (env['protocol'] !== AGENTNET_PROTOCOL_VERSION) {
    return { ok: false, code: 'AGENTOS_ENVELOPE_PROTOCOL_UNSUPPORTED', reason: `unsupported protocol ${String(env['protocol'])}` }
  }
  if (typeof env['type'] !== 'string' || !(NETWORK_MESSAGE_TYPES as readonly string[]).includes(env['type'])) {
    return { ok: false, code: 'AGENTOS_ENVELOPE_PROTOCOL_UNSUPPORTED', reason: `unknown message type ${String(env['type'])}` }
  }
  const requiredStrings = ['messageId', 'nonce', 'fromAgentId', 'fromPublicKey', 'sentAt', 'expiresAt', 'signature'] as const
  for (const key of requiredStrings) {
    if (typeof env[key] !== 'string' || env[key].length === 0) {
      return { ok: false, code: 'AGENTOS_ENVELOPE_SIGNATURE_INVALID', reason: `missing or invalid field ${key}` }
    }
  }
  if (typeof env['body'] !== 'object' || env['body'] === null || Array.isArray(env['body'])) {
    return { ok: false, code: 'AGENTOS_ENVELOPE_SIGNATURE_INVALID', reason: 'body must be an object' }
  }
  const fromPublicKey = env['fromPublicKey'] as string
  const fromAgentId = env['fromAgentId'] as string
  if (deriveAgentId(fromPublicKey) !== fromAgentId) {
    return { ok: false, code: 'AGENTOS_ENVELOPE_SIGNATURE_INVALID', reason: 'agentId does not match public key fingerprint' }
  }

  const unsigned: Record<string, unknown> = {}
  for (const key of Object.keys(env)) {
    if (key !== 'signature') unsigned[key] = env[key]
  }
  if (!verifyCanonicalSignature(fromPublicKey, canonicalJson(unsigned), env['signature'] as string)) {
    return { ok: false, code: 'AGENTOS_ENVELOPE_SIGNATURE_INVALID', reason: 'Ed25519 signature verification failed' }
  }

  const nowMs = options.nowMs ?? Date.now()
  const skew = options.clockSkewMs ?? 30_000
  const sentMs = Date.parse(env['sentAt'] as string)
  const expMs = Date.parse(env['expiresAt'] as string)
  if (!Number.isFinite(sentMs) || !Number.isFinite(expMs) || nowMs > expMs + skew || sentMs > nowMs + skew) {
    return { ok: false, code: 'AGENTOS_ENVELOPE_EXPIRED', reason: 'envelope outside validity/clock window' }
  }

  return { ok: true, envelope: raw as SignedEnvelope }
}
