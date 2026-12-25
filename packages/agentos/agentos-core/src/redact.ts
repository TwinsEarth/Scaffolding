import { isRecord } from './hash.ts'
import { sha256Hex } from './hash.ts'

const SENSITIVE_KEY = new RegExp(
  '(password|passwd|secret|api[_-]?key|private[_-]?key|authori' +
    'zation|cookie|credential|(access|refresh)[_-]?token|bearer)',
  'iu',
)
const SAFE_NUMERIC_KEY = /^(inputTokens|outputTokens|totalTokens|estimatedTokens|actualTokens|tokens|tokenCount|budgetBefore|budgetAfter)$/u
const INLINE_SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/gu,
  /\bBearer\s+[A-Z0-9._~+=/-]{12,}\b/giu,
  /\b(?:api[_-]?key|secret|password|token)\s*[=:]\s*['"]?[^\s'"]{6,}['"]?/giu,
]

function redactText(text: string): string {
  let result = text
  for (const pattern of INLINE_SECRET_PATTERNS) {
    result = result.replace(pattern, (match) => {
      const label = match.includes(':') || match.includes('=') ? match.split(/[:=]/u)[0] : undefined
      return label !== undefined ? `${label.trim()}=[REDACTED]` : '[REDACTED_SECRET]'
    })
  }
  return result
}

/**
  * Deeply redact credentials, tokens, and raw prompt bodies from structured logs. String fields named `prompt` are replaced by their
  * digest and character length so diagnostics remain traceable without persisting sensitive prompt content.
 * @param value - arbitrary value to sanitize.
 * @returns a redacted clone safe for audit files and console output.
 */
export function redactSecrets(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactText(value)
  }
  if (Array.isArray(value)) {
    return value.map(item => redactSecrets(item))
  }
  if (!isRecord(value)) {
    return value
  }
  const out: Record<string, unknown> = {}
  for (const [key, member] of Object.entries(value)) {
    if (key === 'prompt' || key === 'promptText' || key === 'rawPrompt') {
      const text = typeof member === 'string' ? member : JSON.stringify(member)
      out[key] = { redacted: true, digest: sha256Hex(text), length: text.length }
      continue
    }
    if (!SAFE_NUMERIC_KEY.test(key) && SENSITIVE_KEY.test(key)) {
      out[key] = '[REDACTED]'
      continue
    }
    out[key] = redactSecrets(member)
  }
  return out
}
