/**
 * Session working memory: a bounded recent-item window plus a deterministic
 * rolling summary of compressed older items, optionally persisted per data
 * directory for restart continuity.
 *
 * @module @deepseek-ai/dsh-agentos-memory/working
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentOsError, isRecord, randomId, toIso } from '@deepseek-ai/dsh-agentos-core'
import { writeTextAtomic } from './io.ts'
import type { MemorySecurityGuard } from './security.ts'
import { estimateTokens, truncateToChars, truncateToTokens, uniqueStrings } from './text.ts'
import {
  MEMORY_PROTOCOL_VERSION,
  type MemoryPolicy,
  type MemoryScope,
  type WorkingMemoryItem,
  type WorkingMemoryRole,
  type WorkingMemorySnapshot,
} from './types.ts'

interface WorkingState {
  readonly key: string
  readonly namespace: string
  readonly items: readonly WorkingMemoryItem[]
  readonly summary: string
  readonly summaryEvidenceIds: readonly string[]
  readonly totalItems: number
  readonly compressedCount: number
  readonly updatedAt: string
}

interface WorkingFile {
  readonly protocolVersion: string
  readonly sessions: Readonly<Record<string, WorkingState>>
}

/** Options for `WorkingMemory`. */
export interface WorkingMemoryOptions {
  /** Optional directory to persist `working-memory.json`. */
  readonly dataDir?: string
  /** Security guard used for redaction and namespace derivation. */
  readonly security: MemorySecurityGuard
  /** Memory policy controlling window size and token budgets. */
  readonly policy: MemoryPolicy
  /** Clock function. */
  readonly now: () => number
}

function isWorkingItem(value: unknown): value is WorkingMemoryItem {
  if (!isRecord(value)) return false
  if (typeof value['id'] !== 'string' || typeof value['content'] !== 'string') return false
  if (typeof value['tokens'] !== 'number' || typeof value['createdAt'] !== 'string') return false
  if (value['role'] !== 'user' && value['role'] !== 'tool' && value['role'] !== 'task' && value['role'] !== 'assistant') return false
  return value['evidenceId'] === null || typeof value['evidenceId'] === 'string'
}

function isWorkingState(value: unknown): value is WorkingState {
  if (!isRecord(value)) return false
  if (typeof value['key'] !== 'string' || typeof value['namespace'] !== 'string') return false
  if (!Array.isArray(value['items']) || !value['items'].every(isWorkingItem)) return false
  if (typeof value['summary'] !== 'string' || typeof value['updatedAt'] !== 'string') return false
  if (!Array.isArray(value['summaryEvidenceIds']) || !value['summaryEvidenceIds'].every(item => typeof item === 'string')) return false
  return typeof value['totalItems'] === 'number' && typeof value['compressedCount'] === 'number'
}

function emptySnapshot(key: string, namespace: string, updatedAt: string): WorkingMemorySnapshot {
  return {
    key,
    namespace,
    items: [],
    summary: '',
    summaryEvidenceIds: [],
    totalItems: 0,
    compressedCount: 0,
    updatedAt,
  }
}

/**
 * Bounded working-memory store with rolling summary compression.
 */
export class WorkingMemory {
  private readonly security: MemorySecurityGuard
  private readonly policy: MemoryPolicy
  private readonly now: () => number
  private readonly filePath: string | undefined
  private readonly sessions = new Map<string, WorkingState>()

  /**
   * @param options - optional data directory, security guard, policy and clock.
   */
  constructor(options: WorkingMemoryOptions) {
    this.security = options.security
    this.policy = options.policy
    this.now = options.now
    if (options.dataDir !== undefined) {
      mkdirSync(options.dataDir, { recursive: true })
      this.filePath = join(options.dataDir, 'working-memory.json')
      this.load()
    }
  }

  private load(): void {
    if (this.filePath === undefined || !existsSync(this.filePath)) return
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.filePath, 'utf8'))
    } catch (_invalidJson) {
      throw new AgentOsError('AGENTOS_MEMORY_STORAGE_CORRUPT', '工作记忆文件 JSON 损坏', { path: this.filePath })
    }
    if (!isRecord(parsed) || parsed['protocolVersion'] !== MEMORY_PROTOCOL_VERSION || !isRecord(parsed['sessions'])) {
      throw new AgentOsError('AGENTOS_MEMORY_STORAGE_CORRUPT', '工作记忆文件结构非法', { path: this.filePath })
    }
    for (const [key, state] of Object.entries(parsed['sessions'])) {
      if (!isWorkingState(state) || state.key !== key) {
        throw new AgentOsError('AGENTOS_MEMORY_STORAGE_CORRUPT', '工作记忆会话结构非法', { key })
      }
      this.sessions.set(key, state)
    }
  }

  private persist(): void {
    if (this.filePath === undefined) return
    const sessions: Record<string, WorkingState> = {}
    for (const key of Array.from(this.sessions.keys()).sort()) {
      const state = this.sessions.get(key)
      if (state !== undefined) sessions[key] = state
    }
    const file: WorkingFile = { protocolVersion: MEMORY_PROTOCOL_VERSION, sessions }
    writeTextAtomic(this.filePath, JSON.stringify(file))
  }

  private summarize(existing: WorkingState, dropped: readonly WorkingMemoryItem[], nowIso: string): WorkingState {
    const snippets = dropped.map(item => `[${item.evidenceId ?? item.id}] ${truncateToChars(item.content, 80)}`)
    const merged = uniqueStrings([existing.summary, ...snippets]).join('；')
    const summary = truncateToTokens(merged, this.policy.summaryTokenBudget)
    const evidenceIds = uniqueStrings([
      ...existing.summaryEvidenceIds,
      ...dropped.map(item => item.evidenceId ?? item.id),
    ]).slice(-24)
    return {
      ...existing,
      summary,
      summaryEvidenceIds: evidenceIds,
      compressedCount: existing.compressedCount + dropped.length,
      updatedAt: nowIso,
    }
  }

  /**
   * Append one item to a session window, compressing oldest items into the rolling summary as needed.
   * @param scope - session scope.
   * @param role - item role.
   * @param content - raw text (redacted and bounded before storage).
   * @param evidenceId - optional evidence id.
   * @returns updated working-memory snapshot.
   */
  append(scope: MemoryScope, role: WorkingMemoryRole, content: string, evidenceId: string | null = null): WorkingMemorySnapshot {
    const normalizedScope = this.security.normalizeScope(scope)
    const key = this.security.workingKeyOf(normalizedScope)
    const namespace = this.security.namespaceOf(normalizedScope)
    const nowMs = this.now()
    const nowIso = toIso(nowMs)
    const clean = this.security.sanitizeText(content, this.policy.maxContentChars)
    if (clean.length === 0) return this.get(normalizedScope)
    const bounded = truncateToTokens(clean, this.policy.workingTokenBudget)
    const item: WorkingMemoryItem = {
      id: randomId('wm'),
      role,
      content: bounded,
      tokens: estimateTokens(bounded),
      createdAt: nowIso,
      evidenceId,
    }
    let state = this.sessions.get(key) ?? {
      key,
      namespace,
      items: [],
      summary: '',
      summaryEvidenceIds: [],
      totalItems: 0,
      compressedCount: 0,
      updatedAt: nowIso,
    }
    const items = [...state.items, item]
    state = { ...state, items, totalItems: state.totalItems + 1, updatedAt: nowIso }
    let totalTokens = items.reduce((sum, entry) => sum + entry.tokens, 0)
    while (state.items.length > this.policy.workingWindowSize || (state.items.length > 1 && totalTokens > this.policy.workingTokenBudget)) {
      const overflow = state.items.length > this.policy.workingWindowSize
        ? state.items.length - this.policy.workingWindowSize
        : 1
      const dropped = state.items.slice(0, overflow)
      const kept = state.items.slice(overflow)
      const summarized = this.summarize(state, dropped, nowIso)
      state = { ...summarized, items: kept }
      totalTokens = kept.reduce((sum, entry) => sum + entry.tokens, 0)
    }
    this.sessions.set(key, state)
    this.persist()
    return this.toSnapshot(state)
  }

  /**
   * Read the current working-memory snapshot for a scope.
   * @param scope - session scope.
   * @returns snapshot, empty when no items were appended.
   */
  get(scope: MemoryScope): WorkingMemorySnapshot {
    const normalizedScope = this.security.normalizeScope(scope)
    const key = this.security.workingKeyOf(normalizedScope)
    const namespace = this.security.namespaceOf(normalizedScope)
    const state = this.sessions.get(key)
    if (state === undefined) return emptySnapshot(key, namespace, toIso(this.now()))
    return this.toSnapshot(state)
  }

  /**
   * Clear working memory for a scope.
   * @param scope - session scope.
   * @returns true when a stored session was removed.
   */
  clear(scope: MemoryScope): boolean {
    const normalizedScope = this.security.normalizeScope(scope)
    const key = this.security.workingKeyOf(normalizedScope)
    const existed = this.sessions.delete(key)
    if (existed) this.persist()
    return existed
  }

  private toSnapshot(state: WorkingState): WorkingMemorySnapshot {
    return {
      key: state.key,
      namespace: state.namespace,
      items: state.items,
      summary: state.summary,
      summaryEvidenceIds: state.summaryEvidenceIds,
      totalItems: state.totalItems,
      compressedCount: state.compressedCount,
      updatedAt: state.updatedAt,
    }
  }
}
