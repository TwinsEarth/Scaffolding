/**
 * Desktop filesystem/log watchers feeding the Personal Agent Mesh ProactiveEngine.
 * Watchers only produce ProactiveIntent decisions and audit/proactive stream entries;
 * they never execute tools, shell commands or write watched files.
 */

import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
  watch,
  type Dirent,
  type FSWatcher,
  type Stats,
} from 'node:fs'
import { basename, join, relative, resolve, sep } from 'node:path'
import {
  AgentOsError,
  sha256Hex,
  toIso,
  type AuditLedger,
} from '@deepseek-ai/dsh-agentos-core'
import type {
  MeshEvent,
  PersonalAgentMesh,
  ProactiveIntent,
  ProactiveRule,
} from '@deepseek-ai/dsh-agentos-mesh'

const IGNORED_BASENAMES = new Set(['.git', 'node_modules', 'personal-mesh'])
const MAX_WATCH_ROOTS = 32
const MAX_LOG_READ_BYTES = 64 * 1024
const QUEUE_FLUSH_MS = 10
const MAX_POLL_FILES = 2048
const MAX_POLL_DEPTH = 12
const ERROR_LINE_PATTERN = /\b(error|exception|failed|fatal)\b/iu

/**
 * Default proactive rules used when watch paths are configured without explicit rules.
 */
export const DEFAULT_MESH_WATCH_RULES: readonly ProactiveRule[] = [
  {
    ruleId: 'watch-fs-change',
    eventTypes: ['fs.changed'],
    sources: ['filesystem'],
    action: 'notify',
    requiresApproval: false,
  },
  {
    ruleId: 'watch-build-error',
    eventTypes: ['build.log.error'],
    sources: ['build'],
    action: 'notify',
    requiresApproval: false,
  },
]

/**
 * Options for constructing {@link MeshWatchers}.
 */
export interface MeshWatchersOptions {
  readonly mesh: PersonalAgentMesh
  readonly audit: AuditLedger
  readonly nodeId: string
  readonly paths: readonly string[]
  readonly debounceMs?: number
  readonly maxQueue?: number
  readonly pollIntervalMs?: number
  readonly onProactiveIntent?: (intent: ProactiveIntent) => void
}

/**
 * Diagnostic snapshot of the watcher runtime.
 */
export interface MeshWatchersSnapshot {
  readonly started: boolean
  readonly watchedRoots: number
  readonly queued: number
  readonly dropped: number
  readonly events: number
  readonly intents: number
  readonly debounceMs: number
  readonly maxQueue: number
}

interface QueuedWatchEvent {
  readonly kind: string
  readonly path: string
}

interface PolledFileState {
  readonly mtimeMs: number
  readonly size: number
}

function ignoredPath(root: string, absPath: string): boolean {
  const rel = relative(root, absPath)
  if (rel === '') return false
  if (rel === '..' || rel.startsWith(`..${sep}`)) return true
  return rel.split(sep).some(segment => IGNORED_BASENAMES.has(segment))
}

function errorCodeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') return error.code
  return 'UNKNOWN'
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function readBytes(filePath: string, start: number, length: number): Buffer {
  const fd = openSync(filePath, 'r')
  try {
    const buffer = Buffer.alloc(length)
    const read = readSync(fd, buffer, 0, length, start)
    return buffer.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

/**
 * Filesystem and build-log watcher that ingests environment events into the ProactiveEngine.
 */
export class MeshWatchers {
  private readonly mesh: PersonalAgentMesh
  private readonly audit: AuditLedger
  private readonly nodeId: string
  private readonly paths: string[]
  private readonly debounceMs: number
  private readonly maxQueue: number
  private readonly pollIntervalMs: number
  private readonly onProactiveIntent: ((intent: ProactiveIntent) => void) | undefined
  private readonly watchers: FSWatcher[] = []
  private readonly pollTimers: NodeJS.Timeout[] = []
  private readonly pollSnapshots = new Map<string, Map<string, PolledFileState>>()
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>()
  private readonly logOffsets = new Map<string, number>()
  private flushTimer: NodeJS.Timeout | undefined
  private pending: QueuedWatchEvent[] = []
  private pendingKeys = new Set<string>()
  private started = false
  private dropped = 0
  private events = 0
  private intents = 0

  /**
   * @param options - mesh, audit, node id, watch paths and debounce/queue limits.
   */
  constructor(options: MeshWatchersOptions) {
    const debounceMs = options.debounceMs ?? 250
    if (!Number.isFinite(debounceMs) || debounceMs < 50) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', 'meshWatchDebounceMs 必须为 >= 50 的数值', { debounceMs })
    }
    const maxQueue = options.maxQueue ?? 256
    if (!Number.isSafeInteger(maxQueue) || maxQueue < 1) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', 'meshWatchMaxQueue 必须为 >= 1 的整数', { maxQueue })
    }
    const pollIntervalMs = options.pollIntervalMs ?? 500
    if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 400) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', 'pollIntervalMs 必须为 >= 400 的数值', { pollIntervalMs })
    }
    this.mesh = options.mesh
    this.audit = options.audit
    this.nodeId = options.nodeId
    this.debounceMs = debounceMs
    this.maxQueue = maxQueue
    this.pollIntervalMs = pollIntervalMs
    this.onProactiveIntent = options.onProactiveIntent
    const normalized: string[] = []
    for (const raw of options.paths) {
      const abs = resolve(raw)
      if (!normalized.includes(abs)) normalized.push(abs)
    }
    if (normalized.length > MAX_WATCH_ROOTS) {
      this.audit.append('mesh.watch.paths_truncated', {
        configured: normalized.length,
        kept: MAX_WATCH_ROOTS,
      }, 'host')
    }
    this.paths = normalized.slice(0, MAX_WATCH_ROOTS)
  }

  /**
   * Start watching configured roots. Idempotent; empty paths leaves the watcher idle with no handles.
   * @returns disposer that stops all watchers and timers.
   */
  start(): () => void {
    if (this.started || this.paths.length === 0) return () => { this.stop() }
    this.started = true
    for (const root of this.paths) {
      if (IGNORED_BASENAMES.has(basename(root)) || !existsSync(root)) {
        this.audit.append('mesh.watch.path_skipped', {
          path: root,
          reason: !existsSync(root) ? 'missing' : 'ignored-basename',
        }, 'host')
        continue
      }
      try {
        const watcher = watch(root, { recursive: true }, (eventType, filename) => {
          if (filename === null) return
          const raw = filename
          if (raw.trim() === '') return
          const absPath = resolve(root, raw)
          if (ignoredPath(root, absPath)) return
          this.scheduleEvent(eventType === 'change' ? 'change' : 'rename', absPath)
        })
        watcher.on('error', (error) => {
          this.audit.append('mesh.watch.error', {
            path: root,
            code: errorCodeOf(error),
            message: errorMessageOf(error),
          }, 'host')
        })
        this.watchers.push(watcher)
      } catch (error) {
        this.audit.append('mesh.watch.polling_fallback', {
          path: root,
          code: errorCodeOf(error),
          message: errorMessageOf(error),
        }, 'host')
        this.startPolling(root)
      }
    }
    return () => { this.stop() }
  }

  /**
   * Stop all watchers/timers and clear pending events.
   */
  stop(): void {
    this.started = false
    for (const watcher of this.watchers.splice(0)) {
      try {
        watcher.close()
      } catch (error) {
        this.audit.append('mesh.watch.error', { phase: 'close', message: errorMessageOf(error) }, 'host')
      }
    }
    for (const timer of this.pollTimers.splice(0)) clearInterval(timer)
    for (const timer of this.debounceTimers.values()) clearTimeout(timer)
    this.debounceTimers.clear()
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    this.pending = []
    this.pendingKeys.clear()
    this.pollSnapshots.clear()
  }

  /**
   * Diagnostic snapshot.
   * @returns watched roots, queue, drop/event/intent counters.
   */
  snapshot(): MeshWatchersSnapshot {
    return {
      started: this.started,
      watchedRoots: this.paths.length,
      queued: this.pending.length,
      dropped: this.dropped,
      events: this.events,
      intents: this.intents,
      debounceMs: this.debounceMs,
      maxQueue: this.maxQueue,
    }
  }

  private startPolling(root: string): void {
    const scan = (): Map<string, PolledFileState> => {
      const files: string[] = []
      const visit = (dir: string, depth: number): void => {
        if (depth > MAX_POLL_DEPTH || files.length >= MAX_POLL_FILES) return
        let entries: Dirent[]
        try {
          entries = readdirSync(dir, { withFileTypes: true })
        } catch {
          return
        }
        for (const entry of entries) {
          if (IGNORED_BASENAMES.has(entry.name)) continue
          const full = join(dir, entry.name)
          if (entry.isDirectory()) {
            visit(full, depth + 1)
          } else if (entry.isFile()) {
            files.push(full)
            if (files.length >= MAX_POLL_FILES) return
          }
        }
      }
      visit(root, 0)
      const next = new Map<string, PolledFileState>()
      for (const file of files) {
        try {
          const stat = statSync(file)
          next.set(file, { mtimeMs: stat.mtimeMs, size: stat.size })
        } catch {
          // The file may have disappeared between readdir and stat; skip it safely.
        }
      }
      return next
    }
    this.pollSnapshots.set(root, scan())
    const timer = setInterval(() => {
      const previous = this.pollSnapshots.get(root) ?? new Map<string, PolledFileState>()
      const current = scan()
      this.pollSnapshots.set(root, current)
      for (const [file, state] of current) {
        const old = previous.get(file)
        if (old === undefined || old.mtimeMs !== state.mtimeMs || old.size !== state.size) {
          this.scheduleEvent(old === undefined ? 'rename' : 'change', file)
        }
      }
    }, this.pollIntervalMs)
    timer.unref()
    this.pollTimers.push(timer)
  }

  private scheduleEvent(kind: string, absPath: string): void {
    if (!this.started) return
    const key = `${kind}:${absPath}`
    const existing = this.debounceTimers.get(key)
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.debounceTimers.delete(key)
      if (!this.started) return
      this.enqueue({ kind, path: absPath })
    }, this.debounceMs)
    timer.unref()
    this.debounceTimers.set(key, timer)
  }

  private enqueue(event: QueuedWatchEvent): void {
    const key = `${event.kind}:${event.path}`
    if (this.pendingKeys.has(key)) return
    if (this.pending.length >= this.maxQueue) {
      this.dropped += 1
      this.audit.append('mesh.watch.dropped', {
        path: event.path,
        kind: event.kind,
        maxQueue: this.maxQueue,
      }, 'host')
      return
    }
    this.pending.push(event)
    this.pendingKeys.add(key)
    if (this.flushTimer === undefined) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined
        if (!this.started) return
        this.drain()
      }, QUEUE_FLUSH_MS)
      this.flushTimer.unref()
    }
  }

  private drain(): void {
    while (this.pending.length > 0) {
      const next = this.pending.shift()
      if (next === undefined) return
      this.pendingKeys.delete(`${next.kind}:${next.path}`)
      try {
        this.processEvent(next)
      } catch (error) {
        this.audit.append('mesh.watch.error', {
          path: next.path,
          kind: next.kind,
          code: errorCodeOf(error),
          message: errorMessageOf(error),
        }, 'host')
      }
    }
  }

  private processEvent(event: QueuedWatchEvent): void {
    let stat: Stats
    try {
      stat = statSync(event.path)
    } catch {
      return
    }
    if (!stat.isFile()) return
    if (event.path.toLowerCase().endsWith('.log')) {
      this.processLogChange(event, stat.mtimeMs, stat.size)
      return
    }
    const eventId = `watch:${sha256Hex(`${event.kind}:${event.path}:${String(stat.mtimeMs)}:${String(stat.size)}`)}`
    this.ingestEnvironmentEvent({
      eventId,
      source: 'filesystem',
      type: 'fs.changed',
      nodeId: this.nodeId,
      occurredAt: toIso(stat.mtimeMs),
      payload: { path: event.path, kind: event.kind },
    })
  }

  private processLogChange(event: QueuedWatchEvent, mtimeMs: number, size: number): void {
    const previousOffset = this.logOffsets.get(event.path)
    const start = previousOffset !== undefined && previousOffset <= size ? previousOffset : 0
    if (start >= size) return
    const length = Math.min(size - start, MAX_LOG_READ_BYTES)
    let chunk: Buffer
    try {
      chunk = readBytes(event.path, start, length)
    } catch {
      return
    }
    this.logOffsets.set(event.path, start + chunk.length)
    const lines = chunk.toString('utf8').split(/\r?\n/u)
    for (let index = 0; index < lines.length; index += 1) {
      const rawLine = lines[index] ?? ''
      const line = rawLine.trim()
      if (line === '' || !ERROR_LINE_PATTERN.test(line)) continue
      const preview = line.slice(0, 200)
      const eventId = `watch:${sha256Hex(`${event.kind}:${event.path}:${String(mtimeMs)}:${String(size)}:${String(index)}:${line}`)}`
      this.ingestEnvironmentEvent({
        eventId,
        source: 'build',
        type: 'build.log.error',
        nodeId: this.nodeId,
        occurredAt: toIso(mtimeMs),
        payload: { path: event.path, linePreview: preview, bytes: chunk.length },
      })
    }
  }

  private ingestEnvironmentEvent(event: MeshEvent): void {
    this.events += 1
    let decision
    try {
      decision = this.mesh.proactive.ingest(event)
    } catch (error) {
      this.audit.append('mesh.watch.ingest_failed', {
        eventId: event.eventId,
        code: errorCodeOf(error),
        message: errorMessageOf(error),
      }, 'host')
      return
    }
    for (const intent of decision.intents) {
      this.intents += 1
      try {
        this.mesh.appendAsLeader({
          streamId: 'proactive:local',
          type: 'mesh/proactive.intent',
          payload: {
            intentId: intent.intentId,
            ruleId: intent.ruleId,
            action: intent.action,
            eventId: intent.eventId,
            requiresApproval: intent.requiresApproval,
            nodeId: intent.nodeId,
          },
        })
      } catch (error) {
        this.audit.append('mesh.watch.leader_append_failed', {
          intentId: intent.intentId,
          code: errorCodeOf(error),
          message: errorMessageOf(error),
        }, 'host')
      }
      if (this.onProactiveIntent !== undefined) {
        try {
          this.onProactiveIntent(intent)
        } catch (error) {
          this.audit.append('mesh.watch.intent_callback_failed', {
            intentId: intent.intentId,
            message: errorMessageOf(error),
          }, 'host')
        }
      }
    }
  }
}
