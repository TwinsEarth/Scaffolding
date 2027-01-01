/**
 * Canonical JSON serialization, SHA-256 digests and glob/host matching
 * helpers shared by signing, trust pinning and permission checks.
 *
 * @module @deepseek-ai/dsh-extension-trust/canonical
 */

import { createHash } from 'node:crypto'
import { ExtensionTrustError } from './types.ts'

/**
 * Serialize JSON-compatible data with recursively sorted object keys so the
 * exact same logical manifest always hashes and signs identically.
 * @param value - JSON-compatible value to canonicalize.
 * @returns Canonical UTF-8 JSON string.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(toCanonical(value, new WeakSet()))
}

function toCanonical(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new ExtensionTrustError('canonicalJson only accepts finite numbers', 'CANONICAL_JSON_UNSUPPORTED')
    }
    return value
  }
  if (Array.isArray(value) || typeof value === 'object') {
    if (seen.has(value)) {
      throw new ExtensionTrustError('canonicalJson cannot serialize circular structures', 'CANONICAL_JSON_UNSUPPORTED')
    }
    seen.add(value)
    try {
      if (Array.isArray(value)) return value.map(item => toCanonical(item, seen))
      const record = value as Record<string, unknown>
      const out: Record<string, unknown> = {}
      for (const key of Object.keys(record).sort()) {
        const member = record[key]
        if (member === undefined) continue
        out[key] = toCanonical(member, seen)
      }
      return out
    } finally {
      seen.delete(value)
    }
  }
  throw new ExtensionTrustError(`canonicalJson cannot serialize ${typeof value}`, 'CANONICAL_JSON_UNSUPPORTED')
}

/**
 * Compute a SHA-256 hex digest of UTF-8 text.
 * @param text - Text to hash.
 * @returns Lowercase hex digest.
 */
export function sha256Hex(text: string | Uint8Array): string {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * Compute a SHA-256 hex digest over canonical JSON of a value.
 * @param value - JSON-compatible value to digest.
 * @returns Lowercase hex digest.
 */
export function canonicalDigest(value: unknown): string {
  return sha256Hex(canonicalJson(value))
}

/**
 * Match a candidate string against a glob where `*` matches within one `/`
 * segment, `**` matches across `/`, and matching is anchored at both ends.
 * @param pattern - Glob pattern to match.
 * @param candidate - String to test.
 * @returns True when the candidate matches the pattern.
 */
export function matchesGlob(pattern: string, candidate: string): boolean {
  const regex = globToRegExp(pattern)
  return regex.test(candidate)
}

/**
 * Convert one glob pattern into an anchored RegExp without regex injection.
 * @param pattern - Glob pattern (`*` segment-local, `**` cross-segment).
 * @returns Anchored regular expression.
 */
export function globToRegExp(pattern: string): RegExp {
  let source = '^'
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '*') {
      const next = pattern[i + 1]
      if (next === '*') {
        i++
        if (pattern[i + 1] === '/') {
          i++
          source += '(?:.*/)?'
        } else {
          source += '.*'
        }
      } else {
        source += '[^/]*'
      }
    } else {
      source += escapeRegExp(ch ?? '')
    }
  }
  source += '$'
  return new RegExp(source, 'u')
}

function escapeRegExp(ch: string): string {
  return /[.*+?^${}()|[\]\\]/u.test(ch) ? `\\${ch}` : ch
}

/**
 * Check whether an entry in `network.allow` permits a URL, origin or host[:port].
 * Matching compares scheme (when both declare one), hostname (case-insensitive)
 * and port (explicit or default 443 for https/wss, 80 for http).
 * @param entry - Manifest network entry (origin, host or host:port).
 * @param target - Target URL, origin or host[:port] being accessed.
 * @returns True when the network target is permitted by the entry.
 */
export function matchesNetworkEntry(entry: string, target: string): boolean {
  const normalizedEntry = normalizeNetworkTarget(entry)
  const normalizedTarget = normalizeNetworkTarget(target)
  if (normalizedEntry === undefined || normalizedTarget === undefined) return false
  if (normalizedEntry.host !== normalizedTarget.host) {
    if (normalizedEntry.host !== '*') return false
  }
  if (normalizedEntry.port !== undefined && normalizedEntry.port !== normalizedTarget.port) return false
  if (normalizedEntry.scheme !== undefined && normalizedTarget.scheme !== undefined
    && normalizedEntry.scheme !== normalizedTarget.scheme) return false
  return true
}

interface NormalizedNetworkTarget {
  readonly scheme?: string
  readonly host: string
  readonly port?: string
}

function normalizeNetworkTarget(raw: string): NormalizedNetworkTarget | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  try {
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)
    const parsed = new URL(hasScheme ? trimmed : `https://${trimmed}`)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'wss:') return undefined
    const scheme = hasScheme ? parsed.protocol.slice(0, -1) : undefined
    const defaultPort = parsed.protocol === 'http:' ? '80' : '443'
    const port = parsed.port !== '' ? parsed.port : defaultPort
    return {
      ...(scheme === undefined ? {} : { scheme }),
      host: parsed.hostname.toLowerCase(),
      port,
    }
  } catch {
    return undefined
  }
}

/**
 * Match an entry against a `kind:id` subject key or `kind:prefix*` glob.
 * @param pattern - Allowlist/blocklist entry (exact `kind:id` or trailing glob).
 * @param subjectKey - Canonical subject key (`<kind>:<id>`).
 * @returns True when the subject key matches the pattern.
 */
export function matchesSubjectPattern(pattern: string, subjectKey: string): boolean {
  if (!pattern.includes('*')) return pattern === subjectKey
  return matchesGlob(pattern, subjectKey)
}
