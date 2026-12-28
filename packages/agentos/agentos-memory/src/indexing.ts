/**
 * Rebuildable memory indexes: TF-IDF keyword index, deterministic local
 * concept-hash vector index and entity/relation graph index. Structured records
 * remain the source of truth; every index can be discarded and rebuilt.
 *
 * @module @deepseek-ai/dsh-agentos-memory/indexing
 */

import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentOsError, canonicalJson, isRecord, sha256Hex } from '@deepseek-ai/dsh-agentos-core'
import { clamp01, normalizeEntity, normalizeWhitespace, termFrequencies, tokenize } from './text.ts'
import { isIndexableStatus } from './record.ts'
import { writeTextAtomic } from './io.ts'
import {
  MEMORY_PROTOCOL_VERSION,
  type MemoryIndexStatus,
  type MemoryRecord,
  type MemoryRelation,
  type MemoryRetrievalStrategy,
} from './types.ts'

const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['prefer', 'prefers', 'preference', 'like', 'likes', 'favorite', '偏好', '喜欢', '习惯'],
  ['use', 'uses', 'using', 'adopt', 'adopts', '采用', '使用', '选用'],
  ['fix', 'fixed', 'repair', 'resolve', 'resolved', '修复', '解决', '修正'],
  ['fail', 'failed', 'failure', 'error', 'errors', 'bug', '失败', '报错', '错误', '故障'],
  ['rule', 'rules', 'policy', 'convention', '规范', '规则', '约定', '策略'],
  ['deploy', 'deployment', 'release', 'publish', '发布', '部署', '上线'],
  ['build', 'compile', '构建', '编译', '打包'],
  ['test', 'tests', 'testing', 'verify', '验证', '测试', '验收'],
  ['memory', 'memories', 'remember', '记忆', '记住'],
  ['workflow', 'procedure', 'step', 'steps', '流程', '步骤', '工序'],
]

const SYNONYM_MAP = new Map<string, string>()
for (let groupIndex = 0; groupIndex < SYNONYM_GROUPS.length; groupIndex += 1) {
  for (const word of SYNONYM_GROUPS[groupIndex] ?? []) {
    SYNONYM_MAP.set(word.toLowerCase(), `concept${groupIndex}`)
  }
}

/** Pluggable text embedder for semantic retrieval; the default is a local deterministic hash embedder. */
export interface MemoryEmbedder {
  /** Vector dimension produced by `embed`. */
  readonly dimensions: number
  /**
   * Embed text into an L2-normalized vector.
   * @param text - input text.
   * @returns numeric vector of `dimensions` entries.
   */
  embed(text: string): readonly number[]
}

function fnv1a(input: string): number {
  let hash = 2166136261
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function embeddingFeatures(text: string): string[] {
  const tokens = tokenize(text)
  const features: string[] = []
  for (const token of tokens) {
    features.push(token)
    const concept = SYNONYM_MAP.get(token)
    if (concept !== undefined) features.push(concept)
    if (token.length >= 4 && /^[a-z0-9]+$/u.test(token)) {
      for (let index = 0; index <= token.length - 3; index += 1) features.push(`g:${token.slice(index, index + 3)}`)
    }
  }
  return features
}

/**
 * Deterministic local embedder using hashed lexical/concept features.
 *
 * It provides stable offline semantic-ish similarity for memory retrieval and
 * testing; callers can replace it with a provider-backed embedder.
 */
export class HashConceptEmbedder implements MemoryEmbedder {
  /** Vector dimension. */
  readonly dimensions: number

  /**
   * @param dimensions - positive vector dimension.
   */
  constructor(dimensions: number) {
    if (!Number.isInteger(dimensions) || dimensions < 1) {
      throw new AgentOsError('AGENTOS_MEMORY_INVALID', '向量维度必须为正整数', { dimensions })
    }
    this.dimensions = dimensions
  }

  /**
   * Embed text by hashing token, synonym-concept and character-trigram features into signed buckets.
   * @param text - input text.
   * @returns L2-normalized vector.
   */
  embed(text: string): readonly number[] {
    const vector = new Array<number>(this.dimensions).fill(0)
    for (const feature of embeddingFeatures(text)) {
      const hash = fnv1a(feature)
      const bucket = hash % this.dimensions
      const sign = (hash & 0x80000000) === 0 ? 1 : -1
      vector[bucket] = (vector[bucket] ?? 0) + sign
    }
    let norm = 0
    for (const value of vector) norm += value * value
    if (norm === 0) return vector
    const scale = 1 / Math.sqrt(norm)
    return vector.map(value => value * scale)
  }
}

interface KeywordDoc {
  readonly tf: ReadonlyMap<string, number>
  readonly norm: number
  readonly length: number
}

/** TF-IDF keyword index over stored memory text. */
export class KeywordIndex {
  private readonly docs = new Map<string, KeywordDoc>()
  private readonly df = new Map<string, number>()

  /** Number of indexed documents. */
  get size(): number {
    return this.docs.size
  }

  /**
   * Add or replace one document.
   * @param id - record id.
   * @param text - indexed text.
   */
  add(id: string, text: string): void {
    this.remove(id)
    const tf = termFrequencies(text)
    let length = 0
    for (const [term, count] of tf) {
      length += count
      this.df.set(term, (this.df.get(term) ?? 0) + 1)
    }
    if (tf.size === 0) {
      this.docs.set(id, { tf, norm: 0, length: 0 })
      return
    }
    let weightSquared = 0
    for (const [term, count] of tf) {
      const weight = (1 + Math.log(count)) * this.idf(term)
      weightSquared += weight * weight
    }
    this.docs.set(id, { tf, norm: Math.sqrt(weightSquared), length })
  }

  /**
   * Remove one document.
   * @param id - record id.
   */
  remove(id: string): void {
    const existing = this.docs.get(id)
    if (existing === undefined) return
    for (const term of existing.tf.keys()) {
      const next = (this.df.get(term) ?? 0) - 1
      if (next <= 0) this.df.delete(term)
      else this.df.set(term, next)
    }
    this.docs.delete(id)
  }

  /** Clear the index. */
  clear(): void {
    this.docs.clear()
    this.df.clear()
  }

  private idf(term: string): number {
    const total = this.docs.size
    const df = this.df.get(term) ?? 0
    return Math.log((total + 1) / (df + 1)) + 1
  }

  /**
   * Search documents and return cosine similarity plus matched query terms.
   * @param text - query text.
   * @returns per-document scores and matched terms.
   */
  search(text: string): { readonly scores: Map<string, number>; readonly matched: Map<string, readonly string[]> } {
    const scores = new Map<string, number>()
    const matched = new Map<string, readonly string[]>()
    const queryCounts = termFrequencies(text)
    if (queryCounts.size === 0 || this.docs.size === 0) return { scores, matched }
    const queryWeights = new Map<string, number>()
    let queryNormSquared = 0
    for (const [term, count] of queryCounts) {
      if (!this.df.has(term)) continue
      const weight = (1 + Math.log(count)) * this.idf(term)
      queryWeights.set(term, weight)
      queryNormSquared += weight * weight
    }
    if (queryNormSquared === 0) return { scores, matched }
    const queryNorm = Math.sqrt(queryNormSquared)
    for (const [id, doc] of this.docs) {
      if (doc.norm === 0) continue
      let dot = 0
      const hits: string[] = []
      for (const [term, queryWeight] of queryWeights) {
        const tf = doc.tf.get(term)
        if (tf === undefined) continue
        const docWeight = (1 + Math.log(tf)) * this.idf(term)
        dot += queryWeight * docWeight
        hits.push(term)
      }
      if (hits.length === 0) continue
      scores.set(id, clamp01(dot / (queryNorm * doc.norm)))
      matched.set(id, hits.sort())
    }
    return { scores, matched }
  }

  /**
   * Serialize the index to JSON-compatible data.
   * @returns serializable object.
   */
  serialize(): Record<string, unknown> {
    const docs: Array<{ id: string; tf: Array<[string, number]>; norm: number; length: number }> = []
    for (const [id, doc] of this.docs) {
      docs.push({ id, tf: Array.from(doc.tf.entries()), norm: doc.norm, length: doc.length })
    }
    return { docs, df: Array.from(this.df.entries()) }
  }

  /**
   * Load serialized index data, replacing current contents.
   * @param data - parsed JSON value.
   * @returns true when the data was valid and loaded.
   */
  load(data: unknown): boolean {
    if (!isRecord(data) || !Array.isArray(data['docs']) || !Array.isArray(data['df'])) return false
    const nextDocs = new Map<string, KeywordDoc>()
    const nextDf = new Map<string, number>()
    for (const rawDoc of data['docs']) {
      if (!isRecord(rawDoc) || typeof rawDoc['id'] !== 'string' || !Array.isArray(rawDoc['tf'])) return false
      if (typeof rawDoc['norm'] !== 'number' || typeof rawDoc['length'] !== 'number') return false
      const tf = new Map<string, number>()
      for (const pair of rawDoc['tf']) {
        if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1] !== 'number') return false
        tf.set(pair[0], pair[1])
      }
      nextDocs.set(rawDoc['id'], { tf, norm: rawDoc['norm'], length: rawDoc['length'] })
    }
    for (const pair of data['df']) {
      if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1] !== 'number') return false
      nextDf.set(pair[0], pair[1])
    }
    this.docs.clear()
    this.df.clear()
    for (const [id, doc] of nextDocs) this.docs.set(id, doc)
    for (const [term, count] of nextDf) this.df.set(term, count)
    return true
  }
}

/** Cosine vector index over pluggable embedder outputs. */
export class VectorIndex {
  private readonly embedder: MemoryEmbedder
  private readonly vectors = new Map<string, readonly number[]>()

  /**
   * @param embedder - text embedder.
   */
  constructor(embedder: MemoryEmbedder) {
    this.embedder = embedder
  }

  /** Number of indexed vectors. */
  get size(): number {
    return this.vectors.size
  }

  /**
   * Add or replace one vector.
   * @param id - record id.
   * @param text - indexed text.
   */
  add(id: string, text: string): void {
    this.vectors.set(id, this.embedder.embed(text))
  }

  /**
   * Remove one vector.
   * @param id - record id.
   */
  remove(id: string): void {
    this.vectors.delete(id)
  }

  /** Clear all vectors. */
  clear(): void {
    this.vectors.clear()
  }

  /**
   * Search nearest vectors by cosine similarity.
   * @param text - query text.
   * @returns per-document similarities.
   */
  search(text: string): Map<string, number> {
    const scores = new Map<string, number>()
    if (this.vectors.size === 0) return scores
    const query = this.embedder.embed(text)
    for (const [id, vector] of this.vectors) {
      if (vector.length !== query.length) continue
      let dot = 0
      for (let index = 0; index < query.length; index += 1) {
        dot += (query[index] ?? 0) * (vector[index] ?? 0)
      }
      if (dot > 0) scores.set(id, clamp01(dot))
    }
    return scores
  }

  /**
   * Serialize the vector index.
   * @returns serializable object.
   */
  serialize(): Record<string, unknown> {
    return {
      dimensions: this.embedder.dimensions,
      vectors: Array.from(this.vectors.entries()),
    }
  }

  /**
   * Load serialized vectors when dimensions match.
   * @param data - parsed JSON value.
   * @returns true when valid and loaded.
   */
  load(data: unknown): boolean {
    if (!isRecord(data) || data['dimensions'] !== this.embedder.dimensions || !Array.isArray(data['vectors'])) return false
    const next = new Map<string, readonly number[]>()
    for (const entry of data['vectors']) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Array.isArray(entry[1])) return false
      if (entry[1].length !== this.embedder.dimensions) return false
      const vector: number[] = []
      for (const value of entry[1]) {
        if (typeof value !== 'number' || !Number.isFinite(value)) return false
        vector.push(value)
      }
      next.set(entry[0], vector)
    }
    this.vectors.clear()
    for (const [id, vector] of next) this.vectors.set(id, vector)
    return true
  }
}

/** Entity and relation graph index with one-hop relation expansion. */
export class GraphIndex {
  private readonly docsByEntity = new Map<string, Set<string>>()
  private readonly docsByRelation = new Map<string, Set<string>>()
  private readonly entitiesByDoc = new Map<string, readonly string[]>()
  private readonly relationsByDoc = new Map<string, readonly MemoryRelation[]>()

  /** Number of indexed documents. */
  get size(): number {
    return this.entitiesByDoc.size
  }

  private relationKey(relation: MemoryRelation): string {
    return `${relation.subject}|${relation.predicate}|${relation.object}`
  }

  /**
   * Add or replace one document's entities and relations.
   * @param id - record id.
   * @param entities - normalized entities.
   * @param relations - normalized relation triples.
   */
  add(id: string, entities: readonly string[], relations: readonly MemoryRelation[]): void {
    this.remove(id)
    const normalizedEntities = new Set<string>()
    for (const raw of entities) {
      const entity = normalizeEntity(raw)
      if (entity.length === 0) continue
      normalizedEntities.add(entity)
      const bucket = this.docsByEntity.get(entity) ?? new Set<string>()
      bucket.add(id)
      this.docsByEntity.set(entity, bucket)
    }
    const storedRelations: MemoryRelation[] = []
    for (const relation of relations) {
      const normalized: MemoryRelation = {
        subject: normalizeEntity(relation.subject),
        predicate: normalizeEntity(relation.predicate),
        object: normalizeEntity(relation.object),
      }
      if (normalized.subject.length === 0 || normalized.predicate.length === 0 || normalized.object.length === 0) continue
      storedRelations.push(normalized)
      for (const entity of [normalized.subject, normalized.object]) {
        const bucket = this.docsByEntity.get(entity) ?? new Set<string>()
        bucket.add(id)
        this.docsByEntity.set(entity, bucket)
      }
      const key = this.relationKey(normalized)
      const bucket = this.docsByRelation.get(key) ?? new Set<string>()
      bucket.add(id)
      this.docsByRelation.set(key, bucket)
    }
    this.entitiesByDoc.set(id, Array.from(normalizedEntities))
    this.relationsByDoc.set(id, storedRelations)
  }

  /**
   * Remove one document.
   * @param id - record id.
   */
  remove(id: string): void {
    const entities = this.entitiesByDoc.get(id)
    if (entities === undefined) return
    for (const entity of entities) {
      const bucket = this.docsByEntity.get(entity)
      if (bucket === undefined) continue
      bucket.delete(id)
      if (bucket.size === 0) this.docsByEntity.delete(entity)
    }
    for (const relation of this.relationsByDoc.get(id) ?? []) {
      const key = this.relationKey(relation)
      const bucket = this.docsByRelation.get(key)
      if (bucket === undefined) continue
      bucket.delete(id)
      if (bucket.size === 0) this.docsByRelation.delete(key)
    }
    this.entitiesByDoc.delete(id)
    this.relationsByDoc.delete(id)
  }

  /** Clear the graph index. */
  clear(): void {
    this.docsByEntity.clear()
    this.docsByRelation.clear()
    this.entitiesByDoc.clear()
    this.relationsByDoc.clear()
  }

  /**
   * Search by query entities and expand one hop through stored relations.
   * @param text - query text.
   * @returns per-document graph scores.
   */
  search(text: string): Map<string, number> {
    const scores = new Map<string, number>()
    if (this.entitiesByDoc.size === 0) return scores
    const lower = normalizeWhitespace(text).toLowerCase()
    const queryTokens = new Set(tokenize(text))
    const queryEntities = new Set<string>()
    for (const token of queryTokens) queryEntities.add(normalizeEntity(token))
    for (const entity of this.docsByEntity.keys()) {
      if (entity.length >= 2 && lower.includes(entity)) queryEntities.add(entity)
    }
    if (queryEntities.size === 0) return scores
    const matchedByDoc = new Map<string, number>()
    const expandedByDoc = new Map<string, number>()
    for (const entity of queryEntities) {
      for (const id of this.docsByEntity.get(entity) ?? []) {
        matchedByDoc.set(id, (matchedByDoc.get(id) ?? 0) + 1)
      }
    }
    for (const [key, bucket] of this.docsByRelation) {
      const [subject = '', , object = ''] = key.split('|')
      if (!queryEntities.has(subject) && !queryEntities.has(object)) continue
      for (const id of bucket) expandedByDoc.set(id, (expandedByDoc.get(id) ?? 0) + 1)
    }
    const denominator = Math.max(1, queryEntities.size)
    const ids = new Set<string>([...matchedByDoc.keys(), ...expandedByDoc.keys()])
    for (const id of ids) {
      const direct = (matchedByDoc.get(id) ?? 0) / denominator
      const expanded = Math.min(0.25, (expandedByDoc.get(id) ?? 0) * 0.1)
      scores.set(id, clamp01(direct + expanded))
    }
    return scores
  }

  /**
   * Serialize the graph index from per-document entity and relation lists.
   * @returns serializable object.
   */
  serialize(): Record<string, unknown> {
    return {
      entitiesByDoc: Array.from(this.entitiesByDoc.entries()),
      relationsByDoc: Array.from(this.relationsByDoc.entries()),
    }
  }

  /**
   * Load serialized graph data, rebuilding adjacency maps.
   * @param data - parsed JSON value.
   * @returns true when valid and loaded.
   */
  load(data: unknown): boolean {
    if (!isRecord(data) || !Array.isArray(data['entitiesByDoc']) || !Array.isArray(data['relationsByDoc'])) return false
    const visited = new Set<string>()
    for (const entry of data['entitiesByDoc']) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Array.isArray(entry[1])) return false
      visited.add(entry[0])
    }
    for (const entry of data['relationsByDoc']) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Array.isArray(entry[1])) return false
      if (!visited.has(entry[0])) return false
    }
    this.clear()
    for (const entry of data['entitiesByDoc']) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Array.isArray(entry[1])) return false
      const id = entry[0]
      const entities: string[] = []
      for (const raw of entry[1]) {
        if (typeof raw !== 'string') return false
        entities.push(raw)
      }
      this.entitiesByDoc.set(id, entities)
      for (const raw of entities) {
        const bucket = this.docsByEntity.get(raw) ?? new Set<string>()
        bucket.add(id)
        this.docsByEntity.set(raw, bucket)
      }
    }
    for (const entry of data['relationsByDoc']) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Array.isArray(entry[1])) return false
      const id = entry[0]
      const relations: MemoryRelation[] = []
      for (const raw of entry[1]) {
        if (!isRecord(raw)) return false
        if (typeof raw['subject'] !== 'string' || typeof raw['predicate'] !== 'string' || typeof raw['object'] !== 'string') return false
        const relation: MemoryRelation = { subject: raw['subject'], predicate: raw['predicate'], object: raw['object'] }
        relations.push(relation)
        const key = this.relationKey(relation)
        const bucket = this.docsByRelation.get(key) ?? new Set<string>()
        bucket.add(id)
        this.docsByRelation.set(key, bucket)
      }
      this.relationsByDoc.set(id, relations)
    }
    return true
  }
}

/** Index component scores for one document. */
export interface MemoryIndexScore {
  readonly keyword: number
  readonly semantic: number
  readonly graph: number
  readonly matchedTerms: readonly string[]
}

/** Options for `MemoryIndexes`. */
export interface MemoryIndexesOptions {
  /** Embedder used by the vector index. */
  readonly embedder: MemoryEmbedder
  /** Persistent index directory; omitted keeps indexes purely in memory. */
  readonly indexDir?: string
  /** Clock function. */
  readonly now: () => number
}

function indexedText(record: MemoryRecord): string {
  return `${record.content} ${record.summary ?? ''} ${record.tags.join(' ')}`
}

function writeJsonAtomic(path: string, value: unknown): void {
  writeTextAtomic(path, JSON.stringify(value))
}

function readJson(path: string): unknown {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  return parsed
}

/**
 * Composite index over keyword, vector and graph signals with generation-gated persistence.
 */
export class MemoryIndexes {
  private readonly keyword = new KeywordIndex()
  private readonly vector: VectorIndex
  private readonly graph = new GraphIndex()
  private readonly embedder: MemoryEmbedder
  private readonly indexDir: string | undefined
  private readonly now: () => number
  private readonly digests = new Map<string, string>()
  private generation = ''
  private loadResult: MemoryIndexStatus = { source: 'fresh', generation: '', indexed: 0 }

  /**
   * @param options - embedder, optional index directory and clock.
   */
  constructor(options: MemoryIndexesOptions) {
    this.embedder = options.embedder
    this.indexDir = options.indexDir
    this.now = options.now
    this.vector = new VectorIndex(this.embedder)
  }

  /** Current load status. */
  get status(): MemoryIndexStatus {
    return this.loadResult
  }

  /** Number of indexed documents. */
  get size(): number {
    return this.digests.size
  }

  private computeGeneration(digests: ReadonlyMap<string, string>): string {
    const parts = Array.from(digests.entries()).sort(([left], [right]) => left.localeCompare(right)).map(([id, digest]) => `${id}:${digest}`)
    return sha256Hex(canonicalJson(parts))
  }

  private currentGeneration(): string {
    if (this.generation === '' && this.digests.size > 0) this.generation = this.computeGeneration(this.digests)
    return this.generation
  }

  private indexRecord(record: MemoryRecord): void {
    if (!isIndexableStatus(record.status)) return
    const text = indexedText(record)
    this.keyword.add(record.id, text)
    this.vector.add(record.id, text)
    this.graph.add(record.id, record.entities, record.relations)
    this.digests.set(record.id, record.contentDigest)
  }

  private removeRecord(id: string): void {
    this.keyword.remove(id)
    this.vector.remove(id)
    this.graph.remove(id)
    this.digests.delete(id)
  }

  private refreshStatus(source: MemoryIndexStatus['source']): void {
    this.generation = this.computeGeneration(this.digests)
    this.loadResult = { source, generation: this.generation, indexed: this.digests.size }
  }

  /**
   * Add or update one record in every index, or remove it when it is no longer indexable.
   * @param record - stored record.
   */
  upsert(record: MemoryRecord): void {
    this.removeRecord(record.id)
    this.indexRecord(record)
    this.refreshStatus(this.loadResult.source === 'fresh' ? 'fresh' : this.loadResult.source)
    this.persist()
  }

  /**
   * Remove one record from every index.
   * @param id - record id.
   */
  remove(id: string): void {
    this.removeRecord(id)
    this.refreshStatus(this.loadResult.source === 'fresh' ? 'fresh' : this.loadResult.source)
    this.persist()
  }

  /**
   * Rebuild every index from structured records.
   * @param records - complete record list.
   * @param source - status source label.
   * @returns number of indexed records.
   */
  rebuild(records: readonly MemoryRecord[], source: MemoryIndexStatus['source'] = 'rebuilt'): number {
    this.keyword.clear()
    this.vector.clear()
    this.graph.clear()
    this.digests.clear()
    for (const record of records) this.indexRecord(record)
    this.refreshStatus(source)
    this.persist()
    return this.digests.size
  }

  /**
   * Load persisted indexes when their generation matches the current records; otherwise rebuild.
   * @param records - complete record list.
   * @returns index status after loading or rebuilding.
   */
  loadOrRebuild(records: readonly MemoryRecord[]): MemoryIndexStatus {
    const expectedDigests = new Map<string, string>()
    for (const record of records) {
      if (isIndexableStatus(record.status)) expectedDigests.set(record.id, record.contentDigest)
    }
    const expectedGeneration = this.computeGeneration(expectedDigests)
    this.generation = expectedGeneration
    if (this.indexDir !== undefined && this.tryLoad(expectedGeneration, expectedDigests)) {
      this.loadResult = { source: 'loaded', generation: expectedGeneration, indexed: expectedDigests.size }
      return this.loadResult
    }
    if (this.indexDir === undefined) {
      this.rebuild(records, 'fresh')
      return this.loadResult
    }
    this.rebuild(records, records.length > 0 ? 'rebuilt' : 'fresh')
    return this.loadResult
  }

  private tryLoad(expectedGeneration: string, expectedDigests: ReadonlyMap<string, string>): boolean {
    if (this.indexDir === undefined) return false
    try {
      const meta = readJson(join(this.indexDir, 'meta.json'))
      if (!isRecord(meta)) return false
      if (meta['protocolVersion'] !== MEMORY_PROTOCOL_VERSION) return false
      if (meta['generation'] !== expectedGeneration || meta['indexed'] !== expectedDigests.size) return false
      const keyword = readJson(join(this.indexDir, 'keyword.json'))
      const vector = readJson(join(this.indexDir, 'vectors.json'))
      const graph = readJson(join(this.indexDir, 'graph.json'))
      const loaded = this.keyword.load(keyword) && this.vector.load(vector) && this.graph.load(graph)
      if (!loaded) return false
      this.digests.clear()
      for (const [id, digest] of expectedDigests) this.digests.set(id, digest)
      return true
    } catch (_corruptIndex) {
      return false
    }
  }

  /**
   * Persist all indexes and a generation manifest; no-op for in-memory indexes.
   */
  persist(): void {
    if (this.indexDir === undefined) return
    mkdirSync(this.indexDir, { recursive: true })
    writeJsonAtomic(join(this.indexDir, 'keyword.json'), this.keyword.serialize())
    writeJsonAtomic(join(this.indexDir, 'vectors.json'), this.vector.serialize())
    writeJsonAtomic(join(this.indexDir, 'graph.json'), this.graph.serialize())
    writeJsonAtomic(join(this.indexDir, 'meta.json'), {
      protocolVersion: MEMORY_PROTOCOL_VERSION,
      generation: this.currentGeneration(),
      indexed: this.digests.size,
      builtAt: new Date(this.now()).toISOString(),
    })
  }

  /**
   * Query every index and return component scores.
   * @param text - query text.
   * @param strategy - retrieval strategy.
   * @returns scores keyed by record id.
   */
  search(text: string, strategy: MemoryRetrievalStrategy): Map<string, MemoryIndexScore> {
    const out = new Map<string, MemoryIndexScore>()
    const keywordResult = strategy === 'semantic' ? { scores: new Map<string, number>(), matched: new Map<string, readonly string[]>() } : this.keyword.search(text)
    const semanticScores = strategy === 'keyword' ? new Map<string, number>() : this.vector.search(text)
    const graphScores = strategy === 'hybrid' ? this.graph.search(text) : new Map<string, number>()
    const ids = new Set<string>([
      ...keywordResult.scores.keys(),
      ...semanticScores.keys(),
      ...graphScores.keys(),
    ])
    for (const id of ids) {
      const keyword = keywordResult.scores.get(id) ?? 0
      const semantic = semanticScores.get(id) ?? 0
      const graph = graphScores.get(id) ?? 0
      out.set(id, {
        keyword,
        semantic,
        graph,
        matchedTerms: keywordResult.matched.get(id) ?? [],
      })
    }
    return out
  }

  /**
   * Combine weighted index scores for a document.
   * @param score - component scores.
   * @param strategy - retrieval strategy.
   * @param weights - hybrid weights.
   * @returns relevance in `[0, 1]`.
   */
  static combine(
    score: MemoryIndexScore,
    strategy: MemoryRetrievalStrategy,
    weights: { readonly keyword: number; readonly semantic: number; readonly graph: number },
  ): number {
    if (strategy === 'keyword') return score.keyword
    if (strategy === 'semantic') return score.semantic
    const sum = weights.keyword + weights.semantic + weights.graph
    if (sum <= 0) return 0
    return clamp01((score.keyword * weights.keyword + score.semantic * weights.semantic + score.graph * weights.graph) / sum)
  }

  /**
   * Check whether persisted in-memory index state matches a fresh rebuild of the records.
   * @param records - stored records.
   * @returns true when generation and indexed id set match.
   */
  matches(records: readonly MemoryRecord[]): boolean {
    const expected = new Map<string, string>()
    for (const record of records) {
      if (isIndexableStatus(record.status)) expected.set(record.id, record.contentDigest)
    }
    const expectedGeneration = this.computeGeneration(expected)
    if (expectedGeneration !== this.currentGeneration()) return false
    if (expected.size !== this.digests.size) return false
    for (const [id, digest] of expected) {
      if (this.digests.get(id) !== digest) return false
    }
    return true
  }

  /**
   * Expose indexed document ids for diagnostics.
   * @returns sorted record ids.
   */
  indexedIds(): string[] {
    return Array.from(this.digests.keys()).sort()
  }
}
