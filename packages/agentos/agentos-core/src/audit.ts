import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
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
const LOCK_WAIT_TIMEOUT_MS = 15_000
const LOCK_STALE_MS = 60_000
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

/**
 * Sleep synchronously without spinning while waiting for the audit file lock.
 * @param ms - milliseconds to wait.
 */
function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms)
}

/**
 * Check whether an existing lock file belongs to a dead or stale process.
 * @param lockPath - lock file path.
 * @returns true when the lock can be reclaimed.
 */
function staleLock(lockPath: string): boolean {
  try {
    const raw = readFileSync(lockPath, 'utf8').trim().split('\n')
    const pid = Number.parseInt(raw[0] ?? '', 10)
    const createdAt = Number.parseInt(raw[1] ?? '', 10)
    const age = Date.now() - (Number.isFinite(createdAt) ? createdAt : statSync(lockPath).mtimeMs)
    if (age > LOCK_STALE_MS) return true
    if (!Number.isSafeInteger(pid) || pid <= 0) return false
    try {
      process.kill(pid, 0)
      return false
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH'
    }
  } catch {
    return false
  }
}

/**
 * Acquire an exclusive sibling lock around one audit file read/append.
 * @param filePath - audit.jsonl path.
 * @returns lock file path; caller must release it in a finally block.
 */
function acquireLock(filePath: string): string {
  const lockPath = `${filePath}.lock`
  const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx')
      try {
        writeSync(fd, `${process.pid}\n${Date.now()}\n`)
      } finally {
        closeSync(fd)
      }
      return lockPath
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') throw error
      if (staleLock(lockPath)) {
        try {
          unlinkSync(lockPath)
        } catch (_error) {
          // Another process may have released the stale lock first.
        }
        continue
      }
      if (Date.now() >= deadline) {
        throw new AgentOsError('AGENTOS_AUDIT_LOCK_TIMEOUT', `Audit file lock timed out: ${lockPath}`)
      }
      sleepSync(5)
    }
  }
}

/**
 * Release a sibling lock file, ignoring one already removed by stale recovery.
 * @param lockPath - lock file path.
 */
function releaseLock(lockPath: string): void {
  try {
    unlinkSync(lockPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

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
  private persistedStamp: string | undefined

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
        const lockPath = acquireLock(this.filePath)
        try {
          this.refreshFromDisk(true)
        } finally {
          releaseLock(lockPath)
        }
      }
    }
  }

  /**
   * Reload entries when another process changed the persisted audit file, or on first open.
   * @param force - reload even when the file stamp looks unchanged.
   */
  private refreshFromDisk(force = false): void {
    if (this.filePath === undefined) return
    let stat: ReturnType<typeof statSync> | undefined
    try {
      stat = statSync(this.filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const stamp = stat === undefined ? undefined : `${stat.size}:${stat.mtimeMs}`
    if (!force && stamp === this.persistedStamp) return
    if (stat === undefined) {
      this.entries.splice(0)
      this.persistedStamp = undefined
      return
    }
    const text = readFileSync(this.filePath, 'utf8')
    const lines = text.split('\n').filter(line => line.trim().length > 0)
    const loaded: AuditEntry[] = []
    for (const line of lines) {
      loaded.push(parseStoredEntry(JSON.parse(line)))
    }
    this.entries.splice(0, this.entries.length, ...loaded)
    const check = this.verifyChain()
    if (!check.ok) {
      throw new AgentOsError('AGENTOS_AUDIT_CHAIN_BROKEN', `Audit chain verification failed: ${check.error ?? 'unknown'}`, { failedSeq: check.failedSeq })
    }
    this.persistedStamp = stamp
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
    const redacted = redactSecrets(payload)
    const redactedPayload = isRecord(redacted) ? redacted : {}
    const writeEntry = (): AuditEntry => {
      const prev = this.entries.at(-1)
      const prevHash = prev !== undefined ? prev.hash : GENESIS_HASH
      const seq = prev !== undefined ? prev.seq + 1 : 1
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
        const stat = statSync(this.filePath)
        this.persistedStamp = `${stat.size}:${stat.mtimeMs}`
      }
      this.entries.push(entry)
      return entry
    }
    if (this.filePath === undefined) return writeEntry()
    const lockPath = acquireLock(this.filePath)
    try {
      this.refreshFromDisk()
      return writeEntry()
    } finally {
      releaseLock(lockPath)
    }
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
