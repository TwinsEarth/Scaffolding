import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { canonicalJson, sha256Hex, toIso } from './hash.ts'
import { isRecord } from './hash.ts'
import { redactSecrets } from './redact.ts'
import { AgentOsError } from './error.ts'

/**
 * One immutable, hash-linked audit record.
 */
export interface AuditEntry {
  /** Monotonic sequence starting at 1. */
  readonly seq: number
  /** ISO-8601 record time. */
  readonly time: string
  /** Actor kind (`user`, `main-agent`, `policy`, `system`, `sandbox`, `network`). */
  readonly actor: string
  /** Dotted event kind such as `policy.decision` or `universe.adopt`. */
  readonly kind: string
  /** Redacted structured payload. */
  readonly payload: Record<string, unknown>
  /** Hash of the previous entry (`GENESIS` for the first entry). */
  readonly prevHash: string
  /** SHA-256 of this entry's canonical fields. */
  readonly hash: string
}

/**
 * AuditLedgerOptions type contract.
 */
export interface AuditLedgerOptions {
  /** Directory receiving `audit.jsonl` and `audit.head.json` checkpoint. Omit for memory-only. */
  readonly directory?: string
}

const GENESIS_HASH = 'GENESIS'

function computeEntryHash(entry: Omit<AuditEntry, 'hash'>): string {
  return sha256Hex(canonicalJson({
    seq: entry.seq,
    time: entry.time,
    actor: entry.actor,
    kind: entry.kind,
    payload: entry.payload,
    prevHash: entry.prevHash,
  }))
}

function parseStoredEntry(value: unknown): AuditEntry {
  if (!isRecord(value)) {
    throw new AgentOsError('AGENTOS_AUDIT_CHAIN_BROKEN', 'Audit line is not an object')
  }
  const seq = value['seq']
  const time = value['time']
  const actor = value['actor']
  const kind = value['kind']
  const payload = value['payload']
  const prevHash = value['prevHash']
  const hash = value['hash']
  if (typeof seq !== 'number' || typeof time !== 'string' || typeof actor !== 'string'
    || typeof kind !== 'string' || !isRecord(payload) || typeof prevHash !== 'string' || typeof hash !== 'string') {
    throw new AgentOsError('AGENTOS_AUDIT_CHAIN_BROKEN', 'Audit line has invalid field types')
  }
  return { seq, time, actor, kind, payload, prevHash, hash }
}

/**
  * Append-only SHA-256 hash-chain audit ledger with redaction before persistence. Every write is flushed synchronously to
  * `audit.jsonl` and mirrored to an in-memory index for fast filtering and chain verification.
 */
export class AuditLedger {
  private readonly entries: AuditEntry[] = []
  private readonly filePath: string | undefined
  private readonly directory: string | undefined

  /**
   * Open (or create) a ledger, verifying any existing on-disk chain before appending.
   * @param options - persistence options; omit directory for an in-memory ledger.
   */
  constructor(options: AuditLedgerOptions = {}) {
    this.directory = options.directory
    this.filePath = options.directory !== undefined ? join(options.directory, 'audit.jsonl') : undefined
    if (this.directory !== undefined) {
      mkdirSync(this.directory, { recursive: true })
      if (this.filePath !== undefined && existsSync(this.filePath)) {
        const text = readFileSync(this.filePath, 'utf8')
        const lines = text.split('\n').filter(line => line.trim().length > 0)
        for (const line of lines) {
          this.entries.push(parseStoredEntry(JSON.parse(line)))
        }
        const check = this.verifyChain()
        if (!check.ok) {
          throw new AgentOsError('AGENTOS_AUDIT_CHAIN_BROKEN', `Audit chain verification failed: ${check.error ?? 'unknown'}`, { failedSeq: check.failedSeq })
        }
      }
    }
  }

  /**
   * Append one redacted entry to the chain and persist it before returning.
   * @param kind - dotted event kind.
   * @param payload - structured event payload (redacted automatically).
   * @param actor - actor identity class (defaults to `system`).
   * @param nowMs - optional epoch milliseconds override for deterministic tests.
   * @returns the persisted immutable entry.
   */
  append(kind: string, payload: Record<string, unknown>, actor = 'system', nowMs: number = Date.now()): AuditEntry {
    const prev = this.entries.at(-1)
    const prevHash = prev !== undefined ? prev.hash : GENESIS_HASH
    const seq = prev !== undefined ? prev.seq + 1 : 1
    const redacted = redactSecrets(payload)
    const redactedPayload = isRecord(redacted) ? redacted : {}
    const base = {
      seq,
      time: toIso(nowMs),
      actor,
      kind,
      payload: redactedPayload,
      prevHash,
    }
    const entry: AuditEntry = { ...base, hash: computeEntryHash(base) }
    if (this.filePath !== undefined) {
      appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8' })
      this.persistHead(entry)
    }
    this.entries.push(entry)
    return entry
  }

  /**
   * Verify that every entry links to its predecessor and matches its hash.
   * @returns verification outcome and optional first broken sequence number.
   */
  verifyChain(): { ok: boolean; count: number; brokenIndex?: number; failedSeq?: number; error?: string } {
    let expectedPrev = GENESIS_HASH
    for (let index = 0; index < this.entries.length; index += 1) {
      const entry = this.entries[index]
      if (entry === undefined) break
      if (entry.prevHash !== expectedPrev || entry.seq !== index + 1) {
        return { ok: false, count: this.entries.length, brokenIndex: index, failedSeq: entry.seq, error: 'broken prevHash or sequence link' }
      }
      const rebuilt = computeEntryHash({
        seq: entry.seq,
        time: entry.time,
        actor: entry.actor,
        kind: entry.kind,
        payload: entry.payload,
        prevHash: entry.prevHash,
      })
      if (rebuilt !== entry.hash) {
        return { ok: false, count: this.entries.length, brokenIndex: index, failedSeq: entry.seq, error: 'entry hash mismatch' }
      }
      expectedPrev = entry.hash
    }
    return { ok: true, count: this.entries.length }
  }

  /**
   * List entries, optionally filtered by event kind prefix and/or session scope tag.
   * @param filter - optional kind prefix and maximum count (most recent last).
   * @returns matching entries in append order.
   */
  list(filter: { kindPrefix?: string; limit?: number } = {}): AuditEntry[] {
    const prefix = filter.kindPrefix
    const matching = prefix !== undefined
      ? this.entries.filter(entry => entry.kind.startsWith(prefix))
      : [...this.entries]
    if (filter.limit !== undefined && filter.limit > 0 && matching.length > filter.limit) {
      return matching.slice(matching.length - filter.limit)
    }
    return matching
  }

  /**
   * Number of entries currently recorded in the chain.
   */
  get size(): number {
    return this.entries.length
  }

  private persistHead(entry: AuditEntry): void {
    if (this.directory === undefined) return
    const headPath = join(this.directory, 'audit.head.json')
    const tempPath = `${headPath}.tmp`
    mkdirSync(dirname(headPath), { recursive: true })
    writeFileSync(tempPath, JSON.stringify({ seq: entry.seq, hash: entry.hash, time: entry.time }, null, 2), 'utf8')
    renameSync(tempPath, headPath)
  }
}
