import { isRecord, redactSecrets } from '@deepseek-ai/dsh-agentos-core'

/**
  * Convert an arbitrary structured value into lossless-JSON-safe data with secrets redacted (undefined object properties dropped,
  * non-finite numbers nulled).
 * @param value - input value.
 * @returns plain JSON-serializable value.
 */
export function jsonValue(value: unknown): unknown {
  const redacted = redactSecrets(value)
  if (redacted === null || typeof redacted === 'string' || typeof redacted === 'boolean') return redacted
  if (typeof redacted === 'number') return Number.isFinite(redacted) ? redacted : null
  if (Array.isArray(redacted)) return redacted.map(item => jsonValue(item))
  if (isRecord(redacted)) {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(redacted)) {
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'bigint' || typeof entry === 'symbol') continue
      out[key] = jsonValue(entry)
    }
    return out
  }
  if (typeof redacted === 'bigint' || typeof redacted === 'symbol') return redacted.toString()
  return null
}

/**
 * Convert an object result to a lossless-JSON record.
 * @param value - record or object-like value.
 * @returns plain JSON-safe object.
 */
export function jsonObject(value: unknown): Record<string, unknown> {
  const converted = jsonValue(value)
  return isRecord(converted) ? converted : { value: converted }
}
