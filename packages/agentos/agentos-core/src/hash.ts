import { createHash, randomBytes, randomUUID } from 'node:crypto'

/**
 * Type guard for plain JSON-like records.
 * @param value - candidate value.
 * @returns true when `value` is a non-null, non-array object.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value)
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalize(item === undefined ? null : item)).join(',')}]`
  }
  if (isRecord(value)) {
    const keys = Object.keys(value)
      .filter(key => value[key] !== undefined)
      .sort(compareCodeUnits)
    const members = keys.map(key => `${JSON.stringify(key)}:${canonicalize(value[key])}`)
    return `{${members.join(',')}}`
  }
  return 'null'
}

/**
 * Serialize JSON data with sorted object keys and no whitespace so digests are deterministic.
 * @param value - JSON-serializable value.
 * @returns canonical JSON text.
 */
export function canonicalJson(value: unknown): string {
  return canonicalize(value)
}

/**
 * Compute a lowercase hex SHA-256 digest.
 * @param data - UTF-8 string or byte buffer.
 * @returns hex digest.
 */
export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * Compute a base64url SHA-256 digest (no padding).
 * @param data - UTF-8 string or byte buffer.
 * @returns base64url digest.
 */
export function sha256Base64Url(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('base64url')
}

/**
 * Produce a random identifier with a stable prefix.
 * @param prefix - short namespace prefix such as `adoption` or `msg`.
 * @returns collision-resistant identifier.
 */
export function randomId(prefix: string): string {
  return `${prefix}_${randomUUID()}`
}

/**
 * Produce a cryptographically random hex token.
 * @param byteLength - number of random bytes (defaults to 16).
 * @returns lowercase hex string.
 */
export function randomTokenHex(byteLength = 16): string {
  return randomBytes(byteLength).toString('hex')
}

/**
 * Format an epoch-millisecond timestamp as ISO 8601.
 * @param nowMs - epoch milliseconds (defaults to current wall clock).
 * @returns ISO timestamp.
 */
export function toIso(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString()
}

/**
 * Compute the local calendar day key `YYYY-MM-DD` for token daily budgets.
 * @param nowMs - epoch milliseconds (defaults to current wall clock).
 * @returns local day key.
 */
export function localDayKey(nowMs: number = Date.now()): string {
  const date = new Date(nowMs)
  const year = String(date.getFullYear()).padStart(4, '0')
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}
