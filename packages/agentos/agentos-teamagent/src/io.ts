/**
 * Atomic file helpers and validated JSON persistence for TeamAgent state slices.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/io
 */

import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isRecord } from '@deepseek-ai/dsh-agentos-core'
import { failTeam } from './errors.ts'

/** Persistence envelope for one TeamAgent state slice. */
export interface TeamStateEnvelope<T> {
  /** Envelope schema version. */
  readonly schemaVersion: 1
  /** Kind of state slice stored in this file. */
  readonly kind: string
  /** Slice payload. */
  readonly data: T
}

const LOCK_WAIT_TIMEOUT_MS = 15_000
const LOCK_STALE_MS = 60_000
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

/**
 * Sleep synchronously without a busy loop.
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
 * Acquire an exclusive sibling lock file for a state path.
 * @param targetPath - state file being mutated.
 * @returns lock file path; caller must release it in a finally block.
 */
function acquireLock(targetPath: string): string {
  const lockPath = `${targetPath}.lock`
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
      if (code !== 'EEXIST') {
        failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', `无法获取持久化锁：${lockPath}`, {
          detail: error instanceof Error ? error.message : String(error),
        })
      }
      if (staleLock(lockPath)) {
        try {
          unlinkSync(lockPath)
        } catch (_error) {
          // Another process may have released the stale lock first.
        }
        continue
      }
      if (Date.now() >= deadline) {
        failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', `持久化锁等待超时：${lockPath}`)
      }
      sleepSync(5)
    }
  }
}

/**
 * Release a sibling lock file, ignoring a lock already removed by stale recovery.
 * @param lockPath - lock file path.
 */
function releaseLock(lockPath: string): void {
  try {
    unlinkSync(lockPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/**
 * Write UTF-8 text through a sibling temp file and atomic rename.
 * @param path - destination file path.
 * @param content - complete file content.
 */
export function writeTextAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tempPath, content, 'utf8')
    renameSync(tempPath, path)
  } catch (error) {
    rmSync(tempPath, { force: true })
    throw error
  }
}

/**
 * Parse and validate a persisted state envelope.
 * @param filePath - state file path.
 * @param kind - expected state slice kind.
 * @returns envelope.
 */
function readEnvelope<T>(filePath: string, kind: string): TeamStateEnvelope<T> {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(filePath, 'utf8'))
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    failTeam('AGENTOS_TEAMAGENT_PERSISTENCE_CORRUPT', `TeamAgent 状态文件无法解析：${filePath}`, { detail })
  }
  if (!isRecord(raw) || raw['schemaVersion'] !== 1 || raw['kind'] !== kind || !('data' in raw)) {
    failTeam('AGENTOS_TEAMAGENT_PERSISTENCE_CORRUPT', `TeamAgent 状态文件格式无效：${filePath}`, { expectedKind: kind })
  }
  return { schemaVersion: 1, kind, data: raw['data'] as T }
}

/**
 * Merge one top-level array by element `id`, preserving concurrent additions and propagating this writer's deletes.
 * @param base - last state observed by this writer.
 * @param current - freshly loaded disk state.
 * @param incoming - complete state this writer wants to persist.
 * @returns merged array.
 */
function mergeArray(base: readonly unknown[], current: readonly unknown[], incoming: readonly unknown[]): unknown[] {
  const idOf = (item: unknown): string | undefined =>
    isRecord(item) && typeof item['id'] === 'string' ? item['id'] : undefined
  const baseIds = base.map(idOf)
  const currentIds = current.map(idOf)
  const incomingIds = incoming.map(idOf)
  if ([...baseIds, ...currentIds, ...incomingIds].some(id => id === undefined)) {
    return isDeepStrictEqual(incoming, base) ? [...current] : [...incoming]
  }
  const baseMap = new Map(base.map(item => [idOf(item) ?? '', item]))
  const currentMap = new Map(current.map(item => [idOf(item) ?? '', item]))
  const incomingMap = new Map(incoming.map(item => [idOf(item) ?? '', item]))
  const merged = new Map(currentMap)
  for (const [id, item] of incomingMap) {
    if (!baseMap.has(id) || !isDeepStrictEqual(item, baseMap.get(id))) merged.set(id, item)
  }
  for (const id of baseMap.keys()) {
    if (!incomingMap.has(id)) merged.delete(id)
  }
  return [...merged.values()]
}

/**
 * Three-way merge of one JSON state slice so concurrent writers do not drop each other's items.
 * @param base - state last observed by this writer.
 * @param current - state currently stored on disk.
 * @param incoming - state this writer wants to store.
 * @returns merged state.
 */
function mergeSlice(base: unknown, current: unknown, incoming: unknown): unknown {
  if (isRecord(base) && isRecord(current) && isRecord(incoming)) {
    const merged: Record<string, unknown> = {}
    const keys = new Set([...Object.keys(base), ...Object.keys(current), ...Object.keys(incoming)])
    for (const key of keys) {
      const baseValue = base[key]
      const currentValue = current[key]
      const incomingValue = incoming[key]
      if (Array.isArray(baseValue) && Array.isArray(currentValue) && Array.isArray(incomingValue)) {
        merged[key] = mergeArray(baseValue, currentValue, incomingValue)
      } else if (isDeepStrictEqual(incomingValue, baseValue)) {
        if (currentValue !== undefined) merged[key] = currentValue
      } else if (incomingValue !== undefined) {
        merged[key] = incomingValue
      }
    }
    return merged
  }
  return isDeepStrictEqual(incoming, base) ? current : incoming
}

/**
 * Stateless JSON state slice with locked read-merge-write persistence and envelope validation.
 */
export class TeamStateFile<T> {
  private readonly filePath: string
  private readonly kind: string
  private readonly fallback: () => T
  private baseJson: string | undefined

  /**
   * Create a state slice bound to one file.
   * @param filePath - absolute or project-local JSON file path.
   * @param kind - expected state slice kind stored in the envelope.
   * @param fallback - factory producing a fresh default when the file is absent.
   */
  constructor(filePath: string, kind: string, fallback: () => T) {
    this.filePath = filePath
    this.kind = kind
    this.fallback = fallback
  }

  /**
   * Load the slice from disk, throwing a typed corruption error on malformed data.
   * @returns persisted or fallback slice.
   */
  load(): T {
    const data = existsSync(this.filePath) ? readEnvelope<T>(this.filePath, this.kind).data : this.fallback()
    this.baseJson = JSON.stringify(data)
    return data
  }

  /**
   * Persist a slice atomically using the standard envelope and a cross-process lock.
   * Concurrent writers merge by element id so independent additions are preserved and deletes propagate.
   * @param data - complete slice value to persist.
   */
  save(data: T): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const lockPath = acquireLock(this.filePath)
    try {
      const base = this.baseJson === undefined ? this.fallback() : JSON.parse(this.baseJson) as unknown
      const current = existsSync(this.filePath) ? readEnvelope<T>(this.filePath, this.kind).data : this.fallback()
      const merged = mergeSlice(base, current, data) as T
      const envelope: TeamStateEnvelope<T> = { schemaVersion: 1, kind: this.kind, data: merged }
      writeTextAtomic(this.filePath, `${JSON.stringify(envelope, null, 2)}\n`)
      this.baseJson = JSON.stringify(data)
    } finally {
      releaseLock(lockPath)
    }
  }

  /**
   * Return the backing file path.
   * @returns persistent JSON file path.
   */
  path(): string {
    return this.filePath
  }
}

