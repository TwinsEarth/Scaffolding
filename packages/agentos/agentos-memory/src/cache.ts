/**
 * Small LRU cache for ranked memory retrieval results, invalidated by every
 * memory mutation, index rebuild and forget operation.
 *
 * @module @deepseek-ai/dsh-agentos-memory/cache
 */

import type { MemoryCacheStats, MemoryRetrievalResult } from './types.ts'

/**
 * Bounded serialized retrieval-result cache keyed by scope, query and index generation.
 */
export class MemoryRetrievalCache {
  private readonly maxEntries: number
  private readonly entries = new Map<string, string>()
  private hits = 0
  private misses = 0

  /**
   * @param maxEntries - positive maximum entry count.
   */
  constructor(maxEntries: number) {
    this.maxEntries = Math.max(1, maxEntries)
  }

  /**
   * Read one cached result and refresh its LRU position.
   * @param key - cache key.
   * @returns parsed retrieval result or null on a miss.
   */
  get(key: string): MemoryRetrievalResult | null {
    const stored = this.entries.get(key)
    if (stored === undefined) {
      this.misses += 1
      return null
    }
    this.entries.delete(key)
    this.entries.set(key, stored)
    this.hits += 1
    const parsed: unknown = JSON.parse(stored)
    return parsed as MemoryRetrievalResult
  }

  /**
   * Store one retrieval result and evict the least recently used entry when full.
   * @param key - cache key.
   * @param result - retrieval result to serialize.
   */
  set(key: string, result: MemoryRetrievalResult): void {
    if (this.entries.has(key)) this.entries.delete(key)
    this.entries.set(key, JSON.stringify(result))
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next()
      if (oldest.done === true) break
      this.entries.delete(oldest.value)
    }
  }

  /** Remove every cached result. */
  clear(): void {
    this.entries.clear()
  }

  /**
   * Return cache statistics.
   * @returns current entries plus cumulative hits and misses.
   */
  stats(): MemoryCacheStats {
    return { entries: this.entries.size, hits: this.hits, misses: this.misses }
  }
}
