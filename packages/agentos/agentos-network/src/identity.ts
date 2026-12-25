import { createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isRecord, sha256Hex, toIso } from '@deepseek-ai/dsh-agentos-core'

/**
 * AgentNet protocol version.
 */
export const AGENTNET_PROTOCOL_VERSION = '1'

/**
 * Exact 15 AgentNet message types (design section 11.2).
 */
export const NETWORK_MESSAGE_TYPES = [
  'card',
  'card.ack',
  'task.publish',
  'task.offer',
  'task.claim',
  'task.lease',
  'task.progress',
  'task.submit',
  'task.verdict',
  'vote.request',
  'vote.cast',
  'task.settle',
  'task.cancel',
  'task.dispute',
  'reputation.update',
] as const

/**
 * Union of the 15 exact AgentNet message types.
 */
export type NetworkMessageType = (typeof NETWORK_MESSAGE_TYPES)[number]

/**
 * Local Ed25519 node identity (private key stays local, 0o600 file, never logged).
 */
export interface LocalIdentity {
  readonly agentId: string
  readonly publicKey: string
  readonly privateKeyPem: string
}

/**
 * Pseudonymous Agent Card signed by Ed25519 key (no real name, no email).
 */
export interface AgentCard {
  readonly agentId: string
  readonly publicKey: string
  readonly alias: string
  readonly capabilities: string[]
  readonly protocolVersion: string
  readonly endpoint?: string | undefined
  readonly reputation: number
  readonly discoverable: boolean
  readonly issuedAt: string
  readonly expiresAt: string
  readonly signature: string
}

/**
 * Derive `agentId` deterministically from an Ed25519 public key (base64 SPKI).
 * @param publicKeyB64 - public key b64 value.
 * @returns the derive agent id result.
 */
export function deriveAgentId(publicKeyB64: string): string {
  return `ag_${sha256Hex(Buffer.from(publicKeyB64, 'base64')).slice(0, 32)}`
}

/**
 * Generate or load an Ed25519 identity stored locally with 0o600 file mode.
 * @param dataDir - local directory for identity storage (never shared over network).
 * @returns local identity (caller must never log `privateKeyPem`).
 */
export function loadOrCreateIdentity(dataDir: string): LocalIdentity {
  const keyPath = join(dataDir, 'identity.key.json')
  mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 })
  if (existsSync(keyPath)) {
    const parsed: unknown = JSON.parse(readFileSync(keyPath, 'utf8'))
    if (isRecord(parsed) && typeof parsed['privateKeyPem'] === 'string' && typeof parsed['publicKey'] === 'string') {
      chmodSync(keyPath, 0o600)
      const publicKey = parsed['publicKey']
      return { agentId: deriveAgentId(publicKey), publicKey, privateKeyPem: parsed['privateKeyPem'] }
    }
  }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicKeyB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  writeFileSync(keyPath, JSON.stringify({ publicKey: publicKeyB64, privateKeyPem }), { encoding: 'utf8', mode: 0o600 })
  chmodSync(keyPath, 0o600)
  return { agentId: deriveAgentId(publicKeyB64), publicKey: publicKeyB64, privateKeyPem }
}

function signBytes(privateKeyPem: string, bytes: Buffer): string {
  return sign(null, bytes, privateKeyPem).toString('base64')
}

/**
 * Sign a canonical JSON string or string payload with an Ed25519 private key.
 * @param privateKeyPem - PKCS#8 PEM private key (never transmitted).
 * @param canonicalPayload - canonical JSON text to sign.
 * @returns base64 signature.
 */
export function signCanonical(privateKeyPem: string, canonicalPayload: string): string {
  return signBytes(privateKeyPem, Buffer.from(canonicalPayload, 'utf8'))
}

/**
 * Verify an Ed25519 base64 signature over canonical payload text.
 * @param publicKeyB64 - base64 SPKI DER public key.
 * @param canonicalPayload - canonical JSON text that was signed.
 * @param signatureB64 - base64 signature.
 * @returns true iff valid, false on any error.
 */
export function verifyCanonicalSignature(publicKeyB64: string, canonicalPayload: string, signatureB64: string): boolean {
  try {
    const key: KeyObject = createPublicKey({ key: Buffer.from(publicKeyB64, 'base64'), format: 'der', type: 'spki' })
    return verify(null, Buffer.from(canonicalPayload, 'utf8'), key, Buffer.from(signatureB64, 'base64'))
  } catch (_error) {
    // Invalid key format or corrupted signature bytes -> fail closed (false).
    return false
  }
}

/**
  * Build and sign a pseudonymous Agent Card. Defaults `discoverable: false` and a random alias; never includes real name, email, or
  * filesystem paths.
 * @param identity - local Ed25519 identity.
 * @param options - capabilities, alias, reputation, discoverable flag, and validity duration.
 * @returns signed AgentCard.
 */
export function createSignedCard(
  identity: LocalIdentity,
  options: {
    alias?: string
    capabilities: readonly string[]
    reputation?: number
    discoverable?: boolean
    endpoint?: string
    ttlMs?: number
    nowMs?: number
  },
): AgentCard {
  const nowMs = options.nowMs ?? Date.now()
  const issuedAt = toIso(nowMs)
  const expiresAt = toIso(nowMs + (options.ttlMs ?? 24 * 60 * 60 * 1000))
  const base = {
    agentId: identity.agentId,
    publicKey: identity.publicKey,
    alias: options.alias ?? `anon-${identity.agentId.slice(-8)}`,
    capabilities: [...options.capabilities],
    protocolVersion: AGENTNET_PROTOCOL_VERSION,
    ...(options.endpoint !== undefined ? { endpoint: options.endpoint } : {}),
    reputation: options.reputation ?? 100,
    discoverable: options.discoverable ?? false,
    issuedAt,
    expiresAt,
  }
  return { ...base, signature: signCanonical(identity.privateKeyPem, JSON.stringify(base)) }
}

/**
 * Verify a signed Agent Card's signature, protocol version, and key binding.
 * @param card - candidate card.
 * @param nowMs - current clock ms.
 * @returns true iff valid.
 */
export function verifyAgentCard(card: AgentCard, nowMs: number = Date.now()): boolean {
  const { signature, ...base } = card
  void signature
  return (
    deriveAgentId(card.publicKey) === card.agentId
    && card.protocolVersion === AGENTNET_PROTOCOL_VERSION
    && Date.parse(card.expiresAt) > nowMs
    && verifyCanonicalSignature(card.publicKey, JSON.stringify(base), card.signature)
  )
}
