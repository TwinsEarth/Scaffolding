/**
 * Shared error helper for AgentOS TeamAgent.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/errors
 */

import { AgentOsError, type AgentOsErrorCode } from '@deepseek-ai/dsh-agentos-core'

/**
 * Throw a typed AgentOS TeamAgent error.
 * @param code - machine-routable AgentOS error code.
 * @param message - human-readable description without secrets.
 * @param details - optional redacted structured context.
 * @returns never returns; always throws.
 */
export function failTeam(code: AgentOsErrorCode, message: string, details: Record<string, unknown> = {}): never {
  throw new AgentOsError(code, message, details)
}

/**
 * Validate that a required non-empty string field is present.
 * @param value - candidate value.
 * @param field - field name used in the error message.
 * @param code - error code to throw when invalid.
 * @returns trimmed non-empty string.
 */
export function requireText(value: unknown, field: string, code: AgentOsErrorCode = 'AGENTOS_TEAMAGENT_INVALID'): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    failTeam(code, `${field} 必须为非空字符串`, { field })
  }
  return value.trim()
}

/**
 * Validate a string array without mutating the caller's array.
 * @param value - candidate array.
 * @param field - field name used in the error message.
 * @returns a normalized copy containing trimmed, non-empty, unique strings.
 */
export function uniqueTextList(value: unknown, field: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) failTeam('AGENTOS_TEAMAGENT_INVALID', `${field} 必须为字符串数组`, { field })
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', `${field} 只能包含非空字符串`, { field })
    }
    const normalized = item.trim()
    if (!out.includes(normalized)) out.push(normalized)
  }
  return out
}
