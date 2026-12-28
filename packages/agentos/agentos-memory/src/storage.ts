/**
 * Durable memory storage: structured JSON record snapshot plus an append-only
 * hash-chained raw archive that preserves every saved version and supports
 * integrity verification, recovery and physical purge compaction.
 *
 * @module @deepseek-ai/dsh-agentos-memory/storage
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentOsError, canonicalJson, isRecord, sha256Hex, toIso } from '@deepseek-ai/dsh-agentos-core'
import { writeTextAtomic } from './io.ts'
import { computeContentDigest } from './record.ts'
import {
  MEMORY_PROTOCOL_VERSION,
  isFlatMemoryMetadata,
  type MemoryDeletion,
  type MemoryEvidence,
  type MemoryRecord,
  type MemoryRelation,
  type MemoryScope,
  type MemorySource,
} from './types.ts'

const GENESIS_DIGEST = '0'.repeat(64)

const RETENTIONS = ['short_term', 'long_term'] as const
const KINDS = ['working', 'semantic', 'episodic', 'procedural'] as const
const REPRESENTATIONS = ['explicit', 'parametric', 'latent'] as const
const TIERS = ['hot', 'warm', 'cold'] as const
const STATUSES = ['active', 'archived', 'superseded', 'deleted', 'quarantined'] as const
const VISIBILITIES = ['private', 'shared'] as const
const SOURCE_TYPES = ['user_interaction', 'tool_result', 'task_info', 'reflection', 'system', 'imported'] as const
const EVIDENCE_TYPES = ['user_interaction', 'tool_result', 'task_info', 'reflection', 'system', 'imported', 'memory'] as const
const TRUSTS = ['trusted', 'untrusted'] as const

/** One immutable entry in the raw evidence archive. */
export interface RawArchiveEntry {
  /** Monotonic archive sequence. */
  readonly seq: number
  /** Record identifier. */
  readonly recordId: string
  /** Record content version at save time. */
  readonly version: number
  /** Record revision at save time. */
  readonly revision: number
  /** ISO save timestamp. */
  readonly savedAt: string
  /** Save reason such as `create`, `update`, `compress` or `delete`. */
  readonly reason: string
  /** Full record snapshot at save time. */
  readonly record: MemoryRecord
  /** Previous entry digest or the genesis digest. */
  readonly prevDigest: string
  /** SHA-256 digest over the entry fields. */
  readonly digest: string
}

/** Result of checking structured storage and the raw archive against disk. */
export interface MemoryStoreVerification {
  /** Number of structured records checked. */
  readonly recordsChecked: number
  /** Number of records whose content digest matched. */
  readonly recordsOk: number
  /** Whether the raw archive chain and entry digests are valid. */
  readonly archiveOk: boolean
  /** Human-readable issues. */
  readonly issues: readonly string[]
}

/** Options for `MemoryStore`. */
export interface MemoryStoreOptions {
  /** Directory holding `records.json` and `raw.jsonl`. */
  readonly dataDir: string
  /** Clock function returning epoch milliseconds. */
  readonly now: () => number
}

interface CommitEntry {
  readonly record: MemoryRecord
  readonly reason: string
  readonly archive: boolean
}

function corrupt(message: string, details: Record<string, unknown> = {}): AgentOsError {
  return new AgentOsError('AGENTOS_MEMORY_STORAGE_CORRUPT', message, details)
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string'
}

function isOneOf(value: unknown, options: readonly string[]): value is string {
  return typeof value === 'string' && options.includes(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function isScopeValue(value: unknown): value is MemoryScope {
  if (!isRecord(value)) return false
  if (typeof value['userId'] !== 'string' || typeof value['projectId'] !== 'string') return false
  if (!isOptionalString(value['sessionId']) || !isOptionalString(value['agentId'])) return false
  if (!isOneOf(value['visibility'], VISIBILITIES)) return false
  return isOptionalString(value['sharedNamespace'])
}

function isSourceValue(value: unknown): value is MemorySource {
  if (!isRecord(value)) return false
  if (!isOneOf(value['type'], SOURCE_TYPES) || !isOneOf(value['trust'], TRUSTS)) return false
  return isOptionalString(value['ref']) && typeof value['verified'] === 'boolean'
}

function isRelationValue(value: unknown): value is MemoryRelation {
  if (!isRecord(value)) return false
  return typeof value['subject'] === 'string' && typeof value['predicate'] === 'string' && typeof value['object'] === 'string'
}

function isEvidenceValue(value: unknown): value is MemoryEvidence {
  if (!isRecord(value)) return false
  if (typeof value['id'] !== 'string' || !isOneOf(value['type'], EVIDENCE_TYPES)) return false
  if (!isStringOrNull(value['ref']) || !isStringOrNull(value['excerpt']) || !isStringOrNull(value['digest'])) return false
  return typeof value['observedAt'] === 'string'
}

function isDeletionValue(value: unknown): value is MemoryDeletion | null {
  if (value === null) return true
  if (!isRecord(value)) return false
  if (value['mode'] !== 'logical' && value['mode'] !== 'physical') return false
  return typeof value['at'] === 'string' && typeof value['reason'] === 'string' && isOneOf(value['previousStatus'], STATUSES)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isMemoryRecordValue(value: unknown): value is MemoryRecord {
  if (!isRecord(value)) return false
  if (typeof value['id'] !== 'string' || typeof value['namespace'] !== 'string') return false
  if (!isScopeValue(value['scope'])) return false
  if (typeof value['content'] !== 'string' || !isStringOrNull(value['summary'])) return false
  if (!isOneOf(value['retention'], RETENTIONS) || !isOneOf(value['kind'], KINDS)) return false
  if (!isOneOf(value['representation'], REPRESENTATIONS) || !isOneOf(value['tier'], TIERS)) return false
  if (!isOneOf(value['status'], STATUSES) || !isOneOf(value['visibility'], VISIBILITIES)) return false
  if (!isSourceValue(value['source'])) return false
  if (!isStringArray(value['tags']) || !isStringArray(value['entities']) || !isStringArray(value['supersedes'])) return false
  if (!Array.isArray(value['relations']) || !value['relations'].every(isRelationValue)) return false
  if (!Array.isArray(value['evidence']) || !value['evidence'].every(isEvidenceValue)) return false
  if (!isFiniteNumber(value['importance']) || !isFiniteNumber(value['confidence'])) return false
  if (typeof value['verified'] !== 'boolean') return false
  if (!isFiniteNumber(value['version']) || !isFiniteNumber(value['revision']) || !isFiniteNumber(value['accessCount'])) return false
  if (typeof value['createdAt'] !== 'string' || typeof value['updatedAt'] !== 'string' || typeof value['effectiveAt'] !== 'string') return false
  if (!isStringOrNull(value['expiresAt']) || !isStringOrNull(value['lastAccessedAt'])) return false
  if (typeof value['contentDigest'] !== 'string' || !isStringOrNull(value['supersededBy']) || !isStringOrNull(value['quarantineReason'])) return false
  if (!isDeletionValue(value['deletion'])) return false
  return isFlatMemoryMetadata(value['metadata'])
}

function isRawArchiveEntryValue(value: unknown): value is RawArchiveEntry {
  if (!isRecord(value)) return false
  if (!isFiniteNumber(value['seq']) || typeof value['recordId'] !== 'string') return false
  if (!isFiniteNumber(value['version']) || !isFiniteNumber(value['revision'])) return false
  if (typeof value['savedAt'] !== 'string' || typeof value['reason'] !== 'string') return false
  if (!isMemoryRecordValue(value['record'])) return false
  return typeof value['prevDigest'] === 'string' && typeof value['digest'] === 'string'
}

function computeArchiveDigest(entry: Omit<RawArchiveEntry, 'digest'>): string {
  return sha256Hex(canonicalJson({
    seq: entry.seq,
    recordId: entry.recordId,
    version: entry.version,
    revision: entry.revision,
    savedAt: entry.savedAt,
    reason: entry.reason,
    record: entry.record,
    prevDigest: entry.prevDigest,
  }))
}

function parseRawArchiveText(text: string, path: string): RawArchiveEntry[] {
  const entries: RawArchiveEntry[] = []
  let previousDigest = GENESIS_DIGEST
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]?.trim() ?? ''
    if (line.length === 0) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (_invalidJson) {
      throw corrupt('原始记忆归档 JSON 损坏', { path, line: index + 1 })
    }
    if (!isRawArchiveEntryValue(parsed)) throw corrupt('原始记忆归档条目结构非法', { path, line: index + 1 })
    if (parsed.seq !== entries.length + 1) throw corrupt('原始记忆归档序号不连续', { path, line: index + 1 })
    if (parsed.prevDigest !== previousDigest) throw corrupt('原始记忆归档哈希链断裂', { path, line: index + 1 })
    const expectedDigest = computeArchiveDigest({
      seq: parsed.seq,
      recordId: parsed.recordId,
      version: parsed.version,
      revision: parsed.revision,
      savedAt: parsed.savedAt,
      reason: parsed.reason,
      record: parsed.record,
      prevDigest: parsed.prevDigest,
    })
    if (parsed.digest !== expectedDigest) throw corrupt('原始记忆归档摘要不匹配', { path, line: index + 1 })
    if (parsed.record.id !== parsed.recordId) throw corrupt('原始记忆归档记录标识不一致', { path, line: index + 1 })
    previousDigest = parsed.digest
    entries.push(parsed)
  }
  return entries
}

function parseRecordsSnapshot(text: string, path: string): MemoryRecord[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (_invalidJson) {
    throw corrupt('记忆结构化快照 JSON 损坏', { path })
  }
  if (!isRecord(parsed) || parsed['protocolVersion'] !== MEMORY_PROTOCOL_VERSION || !Array.isArray(parsed['records'])) {
    throw corrupt('记忆结构化快照结构非法', { path })
  }
  const records: MemoryRecord[] = []
  for (const raw of parsed['records']) {
    if (!isMemoryRecordValue(raw)) throw corrupt('记忆记录结构非法', { path, recordId: isRecord(raw) ? String(raw['id']) : null })
    const expected = computeContentDigest(raw)
    if (raw.contentDigest !== expected) throw corrupt('记忆记录内容摘要不匹配', { path, recordId: raw.id })
    records.push(raw)
  }
  return records
}

/**
 * File-backed memory store with atomic structured snapshots and a hash-chained raw archive.
 */
export class MemoryStore {
  /** Directory holding storage files. */
  readonly dataDir: string
  private readonly recordsPath: string
  private readonly rawPath: string
  private readonly now: () => number
  private readonly records = new Map<string, MemoryRecord>()
  private rawEntries: RawArchiveEntry[] = []

  /**
   * Open a store, validating snapshots and the raw archive and recovering the
   * structured snapshot from the raw archive when the snapshot file is absent.
   * @param options - data directory and clock.
   */
  constructor(options: MemoryStoreOptions) {
    this.dataDir = options.dataDir
    this.recordsPath = join(options.dataDir, 'records.json')
    this.rawPath = join(options.dataDir, 'raw.jsonl')
    this.now = options.now
    mkdirSync(this.dataDir, { recursive: true })
    this.load()
  }

  private load(): void {
    if (existsSync(this.rawPath)) {
      this.rawEntries = parseRawArchiveText(readFileSync(this.rawPath, 'utf8'), this.rawPath)
    }
    if (existsSync(this.recordsPath)) {
      const records = parseRecordsSnapshot(readFileSync(this.recordsPath, 'utf8'), this.recordsPath)
      for (const record of records) {
        if (this.records.has(record.id)) throw corrupt('记忆结构化快照包含重复标识', { recordId: record.id })
        this.records.set(record.id, record)
      }
      return
    }
    if (this.rawEntries.length === 0) return
    for (const entry of this.rawEntries) this.records.set(entry.record.id, entry.record)
    this.writeSnapshot()
  }

  private writeSnapshot(): void {
    const records = Array.from(this.records.values()).sort((left, right) => left.id.localeCompare(right.id))
    writeTextAtomic(this.recordsPath, JSON.stringify({
      protocolVersion: MEMORY_PROTOCOL_VERSION,
      updatedAt: toIso(this.now()),
      records,
    }))
  }

  private assertRecordIntegrity(record: MemoryRecord): void {
    const expected = computeContentDigest(record)
    if (record.contentDigest !== expected) {
      throw corrupt('拒绝保存摘要不匹配的记忆记录', { recordId: record.id })
    }
  }

  private buildArchiveEntry(record: MemoryRecord, reason: string): RawArchiveEntry {
    const previousDigest = this.rawEntries.length === 0
      ? GENESIS_DIGEST
      : (this.rawEntries[this.rawEntries.length - 1]?.digest ?? GENESIS_DIGEST)
    const body: Omit<RawArchiveEntry, 'digest'> = {
      seq: this.rawEntries.length + 1,
      recordId: record.id,
      version: record.version,
      revision: record.revision,
      savedAt: toIso(this.now()),
      reason,
      record,
      prevDigest: previousDigest,
    }
    return { ...body, digest: computeArchiveDigest(body) }
  }

  private commit(entries: readonly CommitEntry[]): readonly MemoryRecord[] {
    const staged = new Map<string, MemoryRecord>()
    for (const entry of entries) {
      const record = entry.record
      this.assertRecordIntegrity(record)
      const existing = staged.get(record.id) ?? this.records.get(record.id)
      if (existing !== undefined) {
        if (existing.namespace !== record.namespace) {
          throw new AgentOsError('AGENTOS_MEMORY_INVALID', '记忆命名空间不可变', { recordId: record.id })
        }
        if (record.revision <= existing.revision) {
          throw new AgentOsError('AGENTOS_MEMORY_VERSION_CONFLICT', '记忆版本冲突：revision 必须递增', {
            recordId: record.id,
            existingRevision: existing.revision,
            incomingRevision: record.revision,
          })
        }
      }
      staged.set(record.id, record)
    }
    for (const entry of entries) {
      if (!entry.archive) continue
      const archiveEntry = this.buildArchiveEntry(entry.record, entry.reason)
      appendFileSync(this.rawPath, `${JSON.stringify(archiveEntry)}\n`, 'utf8')
      this.rawEntries.push(archiveEntry)
    }
    for (const [id, record] of staged) this.records.set(id, record)
    this.writeSnapshot()
    return entries.map(entry => entry.record)
  }

  /**
   * Save one record revision, optionally skipping the raw archive for access-statistics updates.
   * @param record - next record revision.
   * @param reason - save reason recorded in the raw archive.
   * @param options - `archive: false` skips raw archive append.
   * @returns saved record.
   */
  save(record: MemoryRecord, reason: string, options: { readonly archive?: boolean } = {}): MemoryRecord {
    this.commit([{ record, reason, archive: options.archive !== false }])
    return record
  }

  /**
   * Save several records in one snapshot write, preserving per-record revision checks.
   * @param records - record revisions.
   * @param reason - save reason.
   * @returns saved records.
   */
  saveMany(records: readonly MemoryRecord[], reason: string): readonly MemoryRecord[] {
    return this.commit(records.map(record => ({ record, reason, archive: true })))
  }

  /**
   * Look up a record by id.
   * @param id - record id.
   * @returns stored record or undefined.
   */
  get(id: string): MemoryRecord | undefined {
    return this.records.get(id)
  }

  /**
   * List all records sorted by id.
   * @returns all stored records.
   */
  listAll(): readonly MemoryRecord[] {
    return Array.from(this.records.values()).sort((left, right) => left.id.localeCompare(right.id))
  }

  /**
   * List records whose namespace matches.
   * @param namespace - derived namespace key.
   * @returns matching records sorted by id.
   */
  listByNamespace(namespace: string): readonly MemoryRecord[] {
    return this.listAll().filter(record => record.namespace === namespace)
  }

  /**
   * Read raw archive entries for a record id (in-memory view).
   * @param recordId - record id.
   * @returns archive entries in sequence order.
   */
  rawEntriesFor(recordId: string): readonly RawArchiveEntry[] {
    return this.rawEntries.filter(entry => entry.recordId === recordId)
  }

  /**
   * Physically remove records from the structured store and re-chain the raw
   * archive without entries belonging to the purged ids.
   * @param ids - record ids to purge.
   * @returns number of records removed.
   */
  deletePhysical(ids: readonly string[]): number {
    const idSet = new Set(ids)
    let removed = 0
    for (const id of idSet) {
      if (this.records.delete(id)) removed += 1
    }
    if (removed === 0) return 0
    let previousDigest = GENESIS_DIGEST
    const compacted: RawArchiveEntry[] = []
    for (const entry of this.rawEntries) {
      if (idSet.has(entry.recordId)) continue
      const body: Omit<RawArchiveEntry, 'digest'> = {
        ...entry,
        seq: compacted.length + 1,
        prevDigest: previousDigest,
        reason: entry.reason,
      }
      const digest = computeArchiveDigest(body)
      const next: RawArchiveEntry = { ...body, digest }
      compacted.push(next)
      previousDigest = digest
    }
    this.rawEntries = compacted
    writeTextAtomic(this.rawPath, compacted.map(entry => `${JSON.stringify(entry)}\n`).join(''))
    this.writeSnapshot()
    return removed
  }

  /**
   * Verify structured records and the on-disk raw archive hash chain.
   * @returns verification report; disk corruption is reported as issues, not thrown.
   */
  verify(): MemoryStoreVerification {
    const issues: string[] = []
    let recordsChecked = 0
    let recordsOk = 0
    if (existsSync(this.recordsPath)) {
      try {
        const records = parseRecordsSnapshot(readFileSync(this.recordsPath, 'utf8'), this.recordsPath)
        recordsChecked = records.length
        recordsOk = records.length
      } catch (error) {
        issues.push(error instanceof Error ? error.message : String(error))
        recordsChecked = this.records.size
      }
    } else if (this.records.size > 0) {
      issues.push('records.json is missing')
      recordsChecked = this.records.size
    }
    let archiveOk = true
    if (existsSync(this.rawPath)) {
      try {
        parseRawArchiveText(readFileSync(this.rawPath, 'utf8'), this.rawPath)
      } catch (error) {
        archiveOk = false
        issues.push(error instanceof Error ? error.message : String(error))
      }
    } else if (this.rawEntries.length > 0) {
      archiveOk = false
      issues.push('raw.jsonl is missing')
    }
    for (const record of this.records.values()) {
      if (record.contentDigest !== computeContentDigest(record)) {
        issues.push(`record ${record.id} content digest mismatch`)
        if (recordsOk > 0) recordsOk -= 1
      }
    }
    return {
      recordsChecked,
      recordsOk,
      archiveOk,
      issues,
    }
  }

}
