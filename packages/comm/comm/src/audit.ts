/**
 * Deterministic JSON plus a SHA-256 hash-chained audit trail.
 *
 * Both the internal hub and the external gateway append records to an
 * {@link AuditLog}. Each record hashes `(seq, ts, record, prevHash)` with
 * canonical JSON so a reviewer can replay the chain and detect any edit,
 * insertion, or reordering (the same property Fang's audit chain relies on).
 *
 * @module @deepseek-ai/dsh-comm/audit
 */

import { createHash } from 'node:crypto'
import type { CommJsonObject } from './types.ts'

/** Hash preceding the first audit entry. */
export const AUDIT_GENESIS_HASH = '0'.repeat(64)

/**
 * Canonical JSON: object keys sorted recursively, arrays preserved in order.
 * @param value - Value to process.
 * @returns The resulting string.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  const parts: string[] = []
  for (const key of keys) {
    const entry = record[key]
    if (entry === undefined) continue
    parts.push(`${JSON.stringify(key)}:${canonicalJson(entry)}`)
  }
  return `{${parts.join(',')}}`
}

/**
 * SHA-256 hex digest of arbitrary UTF-8 text.
 * @param text - Text to process.
 * @returns The resulting string.
 */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** One hash-chained audit record. */
export interface AuditLogEntry {
  seq: number
  ts: string
  record: CommJsonObject
  prevHash: string
  hash: string
}

/** Append-only, SHA-256 hash-chained audit log. */
export class AuditLog {
  private readonly entries: AuditLogEntry[] = []
  private readonly now: () => number

  constructor(now: () => number = () => Date.now()) {
    this.now = now
  }

  /**
   * Append one record and return the sealed entry.
   * @param record - JSON-safe observation; never secrets or large payloads.
   * @returns the appended entry including seq, prevHash, and hash.
   */
  append(record: CommJsonObject): AuditLogEntry {
    const seq = this.entries.length + 1
    const previous = this.entries[this.entries.length - 1]
    const prevHash = previous === undefined ? AUDIT_GENESIS_HASH : previous.hash
    const ts = new Date(this.now()).toISOString()
    const hash = sha256Hex(canonicalJson({ seq, ts, record, prevHash }))
    const entry: AuditLogEntry = { seq, ts, record, prevHash, hash }
    this.entries.push(entry)
    return entry
  }

  /**
   * Return the latest entries in chronological order.
   * @param limit - maximum number of trailing entries; non-positive returns none.
   * @returns The matching entries.
   */
  tail(limit: number): AuditLogEntry[] {
    if (!Number.isSafeInteger(limit) || limit <= 0) return []
    return this.entries.slice(-limit)
  }

  /**
   * Return every entry in append order.
   * @returns The matching entries.
   */
  all(): AuditLogEntry[] {
    return this.entries.slice()
  }
}

/**
 * Verify sequence continuity, previous-hash linkage, and each recomputed hash.
 * @param entries - entries in supposed append order.
 * @returns True when the condition holds.
 */
export function verifyAuditChain(entries: readonly AuditLogEntry[]): boolean {
  let prevHash = AUDIT_GENESIS_HASH
  let expectedSeq = 1
  for (const entry of entries) {
    if (entry.seq !== expectedSeq) return false
    if (entry.prevHash !== prevHash) return false
    const expected = sha256Hex(canonicalJson({ seq: entry.seq, ts: entry.ts, record: entry.record, prevHash: entry.prevHash }))
    if (entry.hash !== expected) return false
    prevHash = entry.hash
    expectedSeq += 1
  }
  return true
}
