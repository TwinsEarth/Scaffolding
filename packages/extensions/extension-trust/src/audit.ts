/**
 * Hash-chained, append-only JSONL audit log with fsync persistence and full
 * chain verification for tamper detection.
 *
 * @module @deepseek-ai/dsh-extension-trust/audit
 */

import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { canonicalDigest } from './canonical.ts'
import { ExtensionTrustError, type AuditEntry } from './types.ts'

const GENESIS_HASH = '0'.repeat(64)

/**
 * Compute the canonical hash of an audit entry excluding its own `hash` field.
 * @param entry - Audit entry fields without `hash`.
 * @returns SHA-256 hex digest binding sequence, payload and previous hash.
 */
export function computeAuditHash(entry: Omit<AuditEntry, 'hash'>): string {
  return canonicalDigest({
    seq: entry.seq,
    at: entry.at,
    action: entry.action,
    actor: entry.actor,
    summary: entry.summary,
    detail: entry.detail,
    prevHash: entry.prevHash,
  })
}

/**
 * Append-only hash-chained audit log persisted as JSON Lines.
 */
export class HashChainAuditLog {
  private readonly filePath: string
  private entries: AuditEntry[] = []
  private readonly now: () => string

  /**
   * Load or initialize a hash-chained audit log from disk.
   * @param filePath - Absolute path of the JSONL audit file.
   * @param now - Clock function returning ISO timestamps (injectable for tests).
   */
  constructor(filePath: string, now: () => string = () => new Date().toISOString()) {
    this.filePath = filePath
    this.now = now
    mkdirSync(dirname(filePath), { recursive: true })
    if (existsSync(filePath)) {
      const text = readFileSync(filePath, 'utf8')
      if (text.trim() !== '') {
        const lines = text.trim().split('\n')
        for (const line of lines) {
          try {
            this.entries.push(JSON.parse(line) as AuditEntry)
          } catch {
            throw new ExtensionTrustError(`Audit log line is not valid JSON: ${filePath}`, 'AUDIT_CORRUPT')
          }
        }
        const check = this.verify()
        if (!check.ok) {
          throw new ExtensionTrustError(`Audit chain verification failed at seq ${String(check.firstBadSeq)}`, 'AUDIT_CORRUPT')
        }
      }
    } else {
      writeFileSync(filePath, '', { mode: 0o600 })
    }
  }

  /**
   * Append one event and fsync it durably before returning.
   * @param action - Event action name (for example `trust.evaluated`).
   * @param actor - Actor identifier responsible for the action.
   * @param summary - Short human-readable summary (no secret material).
   * @param detail - Structured detail payload (redact secrets before passing).
   * @returns The appended audit entry.
   */
  append(action: string, actor: string, summary: string, detail: Readonly<Record<string, unknown>>): AuditEntry {
    const last = this.entries.at(-1)
    const entryWithoutHash: Omit<AuditEntry, 'hash'> = {
      seq: last === undefined ? 1 : last.seq + 1,
      at: this.now(),
      action,
      actor,
      summary,
      detail,
      prevHash: last === undefined ? GENESIS_HASH : last.hash,
    }
    const entry: AuditEntry = { ...entryWithoutHash, hash: computeAuditHash(entryWithoutHash) }
    const fd = openSync(this.filePath, 'a', 0o600)
    try {
      appendFileSync(fd, `${JSON.stringify(entry)}\n`, 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    this.entries.push(entry)
    return entry
  }

  /**
   * Read all audit entries in sequence order (returned as a shallow copy).
   * @returns Immutable list of audit entries.
   */
  list(): readonly AuditEntry[] {
    return [...this.entries]
  }

  /**
   * Verify sequence continuity, previous-hash links and entry hashes.
   * @returns `{ ok, length, firstBadSeq }` chain integrity report.
   */
  verify(): { readonly ok: boolean; readonly length: number; readonly firstBadSeq: number | null } {
    let prevHash = GENESIS_HASH
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i]
      if (entry === undefined) return { ok: false, length: this.entries.length, firstBadSeq: i + 1 }
      const expectedHash = computeAuditHash({
        seq: entry.seq,
        at: entry.at,
        action: entry.action,
        actor: entry.actor,
        summary: entry.summary,
        detail: entry.detail,
        prevHash: entry.prevHash,
      })
      if (entry.seq !== i + 1 || entry.prevHash !== prevHash || entry.hash !== expectedHash) {
        return { ok: false, length: this.entries.length, firstBadSeq: entry.seq }
      }
      prevHash = entry.hash
    }
    return { ok: true, length: this.entries.length, firstBadSeq: null }
  }
}
