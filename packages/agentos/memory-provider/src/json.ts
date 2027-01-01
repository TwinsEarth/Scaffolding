/**
 * Small structural JSON helpers shared by the MCP and native HTTP provider
 * adapters: tolerant record/array narrowing, field accessors, and scope
 * serialization for vendor payloads.
 *
 * @module @deepseek-ai/dsh-memory-provider/json
 */

import type { MemoryProviderScope } from './types.ts'

/**
 * Narrow an unknown payload to a plain record (arrays and null are excluded).
 * @param value - Payload to inspect.
 * @returns The record view, or undefined when the value is not a plain object.
 */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/**
 * Pick the first non-empty string field among several vendor-specific aliases.
 * @param source - Record to read.
 * @param keys - Candidate field names in priority order.
 * @returns The first non-empty string value, or undefined.
 */
export function stringField(source: Record<string, unknown> | undefined, ...keys: readonly string[]): string | undefined {
  if (source === undefined) return undefined
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return undefined
}

/**
 * Pick the first finite numeric field among several vendor-specific aliases.
 * @param source - Record to read.
 * @param keys - Candidate field names in priority order.
 * @returns The first finite number, or undefined.
 */
export function numberField(source: Record<string, unknown> | undefined, ...keys: readonly string[]): number | undefined {
  if (source === undefined) return undefined
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

/**
 * Filter an unknown array value to its plain-record entries.
 * @param value - Candidate array.
 * @returns The record entries in order (empty when the value is not an array).
 */
export function recordArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return []
  return value.map(asRecord).filter((entry): entry is Record<string, unknown> => entry !== undefined)
}

/**
 * Read a string fact key from an optional metadata record.
 * @param metadata - Vendor metadata value.
 * @returns The `factKey` string when present.
 */
export function metadataFactKey(metadata: unknown): string | undefined {
  const record = asRecord(metadata)
  const value = record?.['factKey']
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Serialize a scope without undefined members so vendor JSON payloads stay canonical.
 * @param scope - Memory provider scope.
 * @returns A plain JSON object carrying every defined scope field.
 */
export function scopeToJson(scope: MemoryProviderScope): Record<string, unknown> {
  return {
    tenantId: scope.tenantId,
    userId: scope.userId,
    projectId: scope.projectId,
    ...(scope.sessionId === undefined ? {} : { sessionId: scope.sessionId }),
    ...(scope.agentId === undefined ? {} : { agentId: scope.agentId }),
    ...(scope.visibility === undefined ? {} : { visibility: scope.visibility }),
    ...(scope.sharedNamespace === undefined ? {} : { sharedNamespace: scope.sharedNamespace }),
  }
}
