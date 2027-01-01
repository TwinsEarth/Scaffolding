/**
 * Ed25519 manifest signing and verification, allowlist/blocklist matching and
 * artifact hash pinning. Every check fails closed on malformed input.
 *
 * @module @deepseek-ai/dsh-extension-trust/trust
 */

import { createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto'
import { canonicalDigest, matchesSubjectPattern, sha256Hex } from './canonical.ts'
import { subjectKeyOf } from './manifest.ts'
import {
  ExtensionTrustError,
  type CapabilityManifest,
  type CapabilityManifestSignature,
  type SignedCapabilityManifest,
  type TrustDecision,
  type TrustPolicySnapshot,
  type TrustSubjectContext,
} from './types.ts'

function canonicalPayloadOf(manifest: CapabilityManifest): Record<string, unknown> {
  return {
    manifestVersion: manifest.manifestVersion,
    subject: {
      kind: manifest.subject.kind,
      id: manifest.subject.id,
      version: manifest.subject.version,
    },
    permissions: manifest.permissions,
    ...(manifest.engines === undefined ? {} : { engines: manifest.engines }),
    ...(manifest.integrity === undefined ? {} : { integrity: manifest.integrity }),
    ...(manifest.metadata === undefined ? {} : { metadata: manifest.metadata }),
  }
}

/**
 * Compute the canonical digest over the signed fields of a capability manifest.
 * @param manifest - Validated manifest.
 * @returns SHA-256 hex of canonical JSON payload.
 */
export function manifestDigestOf(manifest: CapabilityManifest): string {
  return canonicalDigest(canonicalPayloadOf(manifest))
}

/**
 * Derive a stable key id (first 16 hex chars of the SHA-256 of the SPKI PEM).
 * @param publicKeyPem - SPKI public key PEM text.
 * @returns Deterministic key identifier string.
 */
export function keyIdForPublicKey(publicKeyPem: string): string {
  return sha256Hex(publicKeyPem).slice(0, 16)
}

/**
 * Derive the SPKI public key PEM matching an Ed25519 private key PEM so callers
 * can register it in `trustedKeys` under `signCapabilityManifest`'s default keyId.
 * @param privateKeyPem - Ed25519 private key in PKCS#8 PEM format.
 * @returns Matching SPKI public key PEM text.
 */
export function exportPublicKeyPem(privateKeyPem: string): string {
  try {
    const privateKey = createPrivateKey(privateKeyPem)
    const pem = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' })
    return typeof pem === 'string' ? pem : pem.toString('utf8')
  } catch (error) {
    throw new ExtensionTrustError('Failed to derive Ed25519 public key', 'SIGNING_FAILED', { cause: error })
  }
}

/**
 * Sign a capability manifest with an Ed25519 private key.
 * @param manifest - Validated capability manifest to sign.
 * @param privateKeyPem - Ed25519 private key in PKCS#8 PEM format.
 * @param keyId - Optional explicit key id; defaults to the derived public key digest prefix.
 * @returns Signed manifest wrapper carrying digest and base64 signature.
 */
export function signCapabilityManifest(
  manifest: CapabilityManifest,
  privateKeyPem: string,
  keyId?: string,
): SignedCapabilityManifest {
  try {
    const publicKeyPem = exportPublicKeyPem(privateKeyPem)
    const manifestDigest = manifestDigestOf(manifest)
    const payload = Buffer.from(canonicalDigestBytesInput(manifestDigest), 'utf8')
    const rawSignature = cryptoSign(null, payload, createPrivateKey(privateKeyPem))
    const signature: CapabilityManifestSignature = {
      algorithm: 'ed25519',
      keyId: keyId ?? keyIdForPublicKey(publicKeyPem),
      signature: rawSignature.toString('base64'),
      manifestDigest,
    }
    return { manifest, signature }
  } catch (error) {
    throw new ExtensionTrustError('Failed to sign capability manifest', 'SIGNING_FAILED', { cause: error })
  }
}

function canonicalDigestBytesInput(manifestDigest: string): string {
  return `dsh-extension-trust:v1:${manifestDigest}`
}

/** Result of Ed25519 signature verification; success guarantees a string `keyId`. */
export type SignatureVerificationResult =
  | { readonly ok: true; readonly code: string; readonly manifestDigest: string; readonly keyId: string }
  | { readonly ok: false; readonly code: string; readonly manifestDigest: string; readonly keyId?: string }

/**
 * Verify a manifest's detached Ed25519 signature against trusted public keys.
 * Fails closed when `keyId` is unknown, digest does not match the canonical
 * manifest payload, or the signature bytes do not verify.
 * @param signed - Signed manifest wrapper (manifest plus signature).
 * @param trustedKeys - Map of `keyId` to trusted SPKI public key PEM text.
 * @returns `{ ok, code, keyId?, manifestDigest }` result.
 */
export function verifyManifestSignature(
  signed: SignedCapabilityManifest,
  trustedKeys: Readonly<Record<string, string>>,
): SignatureVerificationResult {
  const actualDigest = manifestDigestOf(signed.manifest)
  const { signature } = signed
  if (signature.keyId === '' || signature.signature === '') {
    return { ok: false, code: 'SIGNATURE_MALFORMED', manifestDigest: actualDigest }
  }
  if (signature.manifestDigest !== actualDigest) {
    return { ok: false, code: 'DIGEST_MISMATCH', manifestDigest: actualDigest, keyId: signature.keyId }
  }
  const publicKeyPem = trustedKeys[signature.keyId]
  if (publicKeyPem === undefined) {
    return { ok: false, code: 'UNTRUSTED_SIGNER', manifestDigest: actualDigest, keyId: signature.keyId }
  }
  try {
    const keyObject = createPublicKey(publicKeyPem)
    const payload = Buffer.from(canonicalDigestBytesInput(actualDigest), 'utf8')
    const signatureBytes = Buffer.from(signature.signature, 'base64')
    if (signatureBytes.length === 0) {
      return { ok: false, code: 'SIGNATURE_INVALID', manifestDigest: actualDigest, keyId: signature.keyId }
    }
    const ok = cryptoVerify(null, payload, keyObject, signatureBytes)
    return ok
      ? { ok: true, code: 'SIGNATURE_VALID', manifestDigest: actualDigest, keyId: signature.keyId }
      : { ok: false, code: 'SIGNATURE_INVALID', manifestDigest: actualDigest, keyId: signature.keyId }
  } catch {
    return { ok: false, code: 'PUBLIC_KEY_INVALID', manifestDigest: actualDigest, keyId: signature.keyId }
  }
}

function matchesAnyPattern(patterns: readonly string[], subjectKey: string): boolean {
  return patterns.some(pattern => matchesSubjectPattern(pattern, subjectKey))
}

function isPinnedHashValid(pin: string | undefined, artifactSha256: string | undefined): boolean {
  if (pin === undefined) return true
  if (!/^[0-9a-f]{64}$/iu.test(pin)) return false
  if (artifactSha256 === undefined) return false
  return pin.toLowerCase() === artifactSha256.toLowerCase()
}

/**
 * Evaluate trust for a manifest under the configured signature/allowlist policy.
 * Precedence: blocklist -> builtin allowance -> hash pin check -> explicit
 * allowlist (outside pure `signature` mode) -> Ed25519 signature.
 * @param manifest - Validated capability manifest.
 * @param policy - Trust policy snapshot (keys, allow/block lists, pins).
 * @param signed - Optional detached signature wrapper for this manifest.
 * @param context - Optional origin and artifact SHA-256 context from the loader.
 * @returns Trust decision with basis and machine code.
 */
export function evaluateTrust(
  manifest: CapabilityManifest,
  policy: TrustPolicySnapshot,
  signed?: SignedCapabilityManifest,
  context: TrustSubjectContext = {},
): TrustDecision {
  const manifestDigest = manifestDigestOf(manifest)
  const subjectKey = subjectKeyOf(manifest.subject)
  const contextDigest = context.artifactSha256 ?? manifest.integrity?.sha256
  const pin = policy.pinnedHashes[subjectKey]

  if (matchesAnyPattern(policy.blocklist, subjectKey)) {
    return { trusted: false, code: 'BLOCKLISTED', reason: `${subjectKey} is on the blocklist`, basis: 'blocklist', manifestDigest }
  }
  if (!isPinnedHashValid(pin, contextDigest)) {
    return {
      trusted: false,
      code: 'HASH_PIN_MISMATCH',
      reason: `${subjectKey} artifact hash does not match pinnedHashes`,
      basis: 'none',
      manifestDigest,
    }
  }
  if (policy.allowUnsignedBuiltin && context.origin === 'builtin' && policy.mode !== 'signature') {
    return { trusted: true, code: 'BUILTIN_ALLOWED', reason: 'Built-in extension allowed by host policy', basis: 'builtin', manifestDigest }
  }
  if (policy.mode !== 'signature' && matchesAnyPattern(policy.allowlist, subjectKey)) {
    return {
      trusted: true,
      code: 'ALLOWLISTED',
      reason: `${subjectKey} matched the trust allowlist`,
      basis: 'allowlist',
      manifestDigest,
    }
  }
  if (policy.mode === 'allowlist') {
    return {
      trusted: false,
      code: 'NOT_IN_ALLOWLIST',
      reason: `${subjectKey} is not in the allowlist and allowlist mode forbids signatures alone`,
      basis: 'none',
      manifestDigest,
    }
  }
  if (signed === undefined) {
    return {
      trusted: false,
      code: 'MISSING_SIGNATURE',
      reason: `${subjectKey} is not allowlisted and carries no signature`,
      basis: 'none',
      manifestDigest,
    }
  }
  const verification = verifyManifestSignature(signed, policy.trustedKeys)
  if (!verification.ok) {
    return {
      trusted: false,
      code: verification.code,
      reason: `Signature check failed for ${subjectKey}: ${verification.code}`,
      basis: 'signature',
      manifestDigest,
      ...(verification.keyId === undefined ? {} : { keyId: verification.keyId }),
    }
  }
  return {
    trusted: true,
    code: 'SIGNATURE_VERIFIED',
    reason: `Signed by trusted key ${verification.keyId}`,
    basis: 'signature',
    manifestDigest,
    keyId: verification.keyId,
  }
}
