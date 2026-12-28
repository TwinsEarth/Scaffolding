/**
 * Deterministic memory candidate extraction: segments task input into facts,
 * events, workflows and temporary state, scores value, classifies cognitive
 * kind/retention, extracts tags, entities and relations, and builds redacted
 * evidence references.
 *
 * @module @deepseek-ai/dsh-agentos-memory/extract
 */

import { canonicalJson, redactSecrets, sha256Hex, toIso } from '@deepseek-ai/dsh-agentos-core'
import { clamp01, normalizeEntity, normalizeWhitespace, splitSentences, tokenize, truncateToChars, uniqueStrings, uniqueTokens } from './text.ts'
import type {
  MemoryCandidate,
  MemoryEvidence,
  MemoryInput,
  MemoryKind,
  MemoryPolicy,
  MemoryRelation,
  MemoryRetention,
  MemorySourceType,
  MemoryToolResultInput,
  MemoryTrust,
} from './types.ts'

const GREETING_ONLY = /^(?:hi|hello|hey|ok|okay|thanks|thank you|thx|你好|您好|好的|谢谢|嗯|收到|明白|行)[!！。.,，\s]*$/iu
const MEMORY_CUE = /\b(?:remember|from now on|always|never|prefer|prefers|my name is|default is)\b|记住|以后都?|从现在起|偏好|喜欢|默认|不要再|必须/u
const PROCEDURAL_CUE = /\b(?:steps?|how to|workflow|procedure|command|run|then)\b|步骤|流程|命令|怎么做|先.*再|规范|规则|必须/u
const SEMANTIC_CUE = /\b(?:prefer|prefers|like|likes|uses?|is a|are a|default|project|decision|decided)\b|偏好|喜欢|默认|采用|使用|属于|事实|决定|配置/u
const EPISODIC_CUE = /\b(?:done|completed|failed|fixed|deployed|tested|ran|happened|error|passed|success)\b|完成|失败|报错|修复|部署|运行|测试通过|通过|发生/u
const TEMP_CUE = /\b(?:now|currently|current|todo|next|temporary)\b|当前|现在|暂时|待办|下一步|本轮/u
const PREFERENCE_TAG = /\b(?:prefer|prefers|like|likes|default|favorite)\b|偏好|喜欢|默认/u
const INCIDENT_TAG = /\b(?:failed|failure|error|bug|broken)\b|失败|报错|错误|故障|异常/u
const HASHTAG = /#([\p{L}\p{N}_-]{1,32})/gu
const ENGLISH_RELATION = new RegExp(
  '\\b([A-Za-z][A-Za-z0-9_.:-]{1,31})\\s+(uses?|depends on|requires?|prefers?|owns?|adopts?)\\s+'
  + '([A-Za-z][A-Za-z0-9_.:-]{1,31})\\b',
  'gu',
)
const CHINESE_RELATION = /([\u4e00-\u9fffA-Za-z0-9_.:-]{1,24}?)(使用|采用|依赖|偏好|属于|位于)([\u4e00-\u9fffA-Za-z0-9_.:-]{1,24})/gu

const PREDICATE_MAP: Readonly<Record<string, string>> = {
  use: 'uses',
  uses: 'uses',
  adopt: 'adopts',
  adopts: 'adopts',
  'depends on': 'depends_on',
  require: 'requires',
  requires: 'requires',
  prefer: 'prefers',
  prefers: 'prefers',
  own: 'owns',
  owns: 'owns',
  使用: 'uses',
  采用: 'uses',
  依赖: 'depends_on',
  偏好: 'prefers',
  属于: 'belongs_to',
  位于: 'located_in',
}

/** Classification result derived from candidate text and source type. */
export interface MemoryClassification {
  /** Cognitive memory kind. */
  readonly kind: MemoryKind
  /** Retention horizon. */
  readonly retention: MemoryRetention
  /** Suggested importance in `[0, 1]`. */
  readonly importance: number
  /** Suggested confidence in `[0, 1]`. */
  readonly confidence: number
  /** Suggested topic tags. */
  readonly tags: readonly string[]
}

function extractHashtags(text: string): string[] {
  const tags: string[] = []
  for (const match of text.matchAll(HASHTAG)) {
    if (match[1] !== undefined) tags.push(match[1])
  }
  return tags
}

/**
 * Extract normalized relation triples from English and Chinese sentences.
 * @param text - candidate text.
 * @returns unique relation triples, capped at eight.
 */
export function extractRelations(text: string): MemoryRelation[] {
  const seen = new Set<string>()
  const relations: MemoryRelation[] = []
  for (const match of text.matchAll(ENGLISH_RELATION)) {
    const subject = normalizeEntity(match[1] ?? '')
    const rawPredicate = (match[2] ?? '').toLowerCase()
    const predicate = PREDICATE_MAP[rawPredicate] ?? normalizeEntity(rawPredicate)
    const object = normalizeEntity(match[3] ?? '')
    if (subject.length === 0 || predicate.length === 0 || object.length === 0 || subject === object) continue
    const key = `${subject}|${predicate}|${object}`
    if (seen.has(key)) continue
    seen.add(key)
    relations.push({ subject, predicate, object })
    if (relations.length >= 8) return relations
  }
  for (const match of text.matchAll(CHINESE_RELATION)) {
    const subject = normalizeEntity(match[1] ?? '')
    const predicate = PREDICATE_MAP[match[2] ?? ''] ?? normalizeEntity(match[2] ?? '')
    const object = normalizeEntity(match[3] ?? '')
    if (subject.length === 0 || predicate.length === 0 || object.length === 0 || subject === object) continue
    const key = `${subject}|${predicate}|${object}`
    if (seen.has(key)) continue
    seen.add(key)
    relations.push({ subject, predicate, object })
    if (relations.length >= 8) return relations
  }
  return relations
}

/**
 * Extract graph entities from relations and salient tokens.
 * @param text - candidate text.
 * @param relations - extracted relation triples.
 * @returns sorted unique entities, capped at 24.
 */
export function extractEntities(text: string, relations: readonly MemoryRelation[]): string[] {
  const entities = new Set<string>()
  for (const relation of relations) {
    if (relation.subject.length > 0) entities.add(relation.subject)
    if (relation.object.length > 0) entities.add(relation.object)
  }
  for (const token of uniqueTokens(text)) {
    if (token.length < 2) continue
    if (/^\d+$/u.test(token)) continue
    entities.add(normalizeEntity(token))
    if (entities.size >= 24) break
  }
  return Array.from(entities).filter(entity => entity.length > 0).sort().slice(0, 24)
}

/**
 * Decide whether text carries enough information value to store.
 * @param text - normalized candidate text.
 * @returns true for greetings, punctuation-only and too-short fragments.
 */
export function isLowValueText(text: string): boolean {
  const normalized = normalizeWhitespace(text)
  if (normalized.length < 4) return true
  if (GREETING_ONLY.test(normalized)) return true
  if (!/\p{L}/u.test(normalized)) return true
  if (!/\p{L}{2,}/u.test(normalized) && normalized.length < 8) return true
  return false
}

const FALLBACK_CLASSIFICATION: Readonly<Record<MemorySourceType, { readonly kind: MemoryKind; readonly retention: MemoryRetention }>> = {
  tool_result: { kind: 'episodic', retention: 'short_term' },
  task_info: { kind: 'working', retention: 'short_term' },
  reflection: { kind: 'episodic', retention: 'long_term' },
  user_interaction: { kind: 'semantic', retention: 'long_term' },
  system: { kind: 'episodic', retention: 'short_term' },
  imported: { kind: 'episodic', retention: 'short_term' },
}

/**
 * Resolve default memory kind and retention from source type and text cues.
 * @param input - source type and cue flags.
 * @returns chosen kind and retention.
 */
function classifyKind(input: {
  readonly sourceType: MemorySourceType
  readonly tempCue: boolean
  readonly proceduralCue: boolean
  readonly semanticCue: boolean
  readonly episodicCue: boolean
}): { readonly kind: MemoryKind; readonly retention: MemoryRetention } {
  if (input.sourceType === 'tool_result') return { kind: 'episodic', retention: 'short_term' }
  if (input.tempCue) return { kind: 'working', retention: 'short_term' }
  if (input.proceduralCue) return { kind: 'procedural', retention: 'long_term' }
  if (input.semanticCue) return { kind: 'semantic', retention: 'long_term' }
  if (input.episodicCue) return { kind: 'episodic', retention: 'long_term' }
  return FALLBACK_CLASSIFICATION[input.sourceType]
}

/**
 * Classify candidate text along kind, retention, importance, confidence and tags.
 * @param text - normalized candidate text.
 * @param sourceType - source category.
 * @param trust - source trust tier.
 * @returns classification fields.
 */
export function classifyMemoryText(
  text: string,
  sourceType: MemorySourceType,
  trust: MemoryTrust,
): MemoryClassification {
  const trimmed = normalizeWhitespace(text)
  const memoryCue = MEMORY_CUE.test(trimmed)
  const proceduralCue = PROCEDURAL_CUE.test(trimmed)
  const semanticCue = SEMANTIC_CUE.test(trimmed)
  const episodicCue = EPISODIC_CUE.test(trimmed)
  const tempCue = TEMP_CUE.test(trimmed)
  const { kind, retention } = classifyKind({
    sourceType,
    tempCue: tempCue && trimmed.length < 200,
    proceduralCue,
    semanticCue,
    episodicCue,
  })
  const baseImportance: Readonly<Record<MemoryKind, number>> = {
    working: 0.32,
    episodic: 0.45,
    semantic: 0.62,
    procedural: 0.7,
  }
  let importance = baseImportance[kind]
  if (memoryCue) importance += 0.2
  if (trimmed.length >= 24) importance += 0.06
  if (sourceType === 'tool_result') importance = Math.min(importance, 0.42)
  const baseConfidence = trust === 'trusted' ? 0.75 : 0.4
  const confidence = clamp01(baseConfidence + (memoryCue ? 0.1 : 0))
  const tags = new Set<string>([kind, retention])
  if (PREFERENCE_TAG.test(trimmed)) tags.add('preference')
  if (proceduralCue) tags.add('procedure')
  if (INCIDENT_TAG.test(trimmed)) tags.add('incident')
  if (sourceType === 'tool_result') tags.add('tool_result')
  if (sourceType === 'reflection') tags.add('reflection')
  if (trust === 'untrusted') tags.add('unverified')
  for (const tag of extractHashtags(trimmed)) tags.add(tag.toLowerCase())
  return { kind, retention, importance: clamp01(importance), confidence, tags: Array.from(tags).sort() }
}

/**
 * Create a redacted evidence reference for raw text.
 * @param params - evidence fields.
 * @returns evidence with digest and bounded excerpt.
 */
export function buildEvidence(params: {
  readonly type: MemoryEvidence['type']
  readonly ref?: string | null
  readonly text: string
  readonly observedAt: string
  readonly maxExcerptChars: number
}): MemoryEvidence {
  const redacted = redactSecrets(params.text)
  const safe = typeof redacted === 'string' ? redacted : ''
  return {
    id: `ev_${sha256Hex(canonicalJson({ text: params.text, ref: params.ref ?? null })).slice(0, 12)}`,
    type: params.type,
    ref: params.ref ?? null,
    excerpt: truncateToChars(normalizeWhitespace(safe), params.maxExcerptChars),
    digest: sha256Hex(params.text),
    observedAt: params.observedAt,
  }
}

function addSegments(params: {
  readonly text: string
  readonly sourceType: MemorySourceType
  readonly trust: MemoryTrust
  readonly ref: string
  readonly observedAt: string
  readonly input: MemoryInput
  readonly policy: MemoryPolicy
  readonly extraTags: readonly string[]
  readonly metadata?: Readonly<Record<string, string | number | boolean | null>>
  readonly out: MemoryCandidate[]
}): void {
  const bounded = truncateToChars(params.text, params.policy.maxContentChars)
  for (const segment of splitSentences(bounded)) {
    if (isLowValueText(segment)) continue
    const classification = classifyMemoryText(segment, params.sourceType, params.trust)
    const importanceFloor = params.input.importance ?? 0
    const importance = clamp01(Math.max(classification.importance, importanceFloor))
    if (importance < params.policy.minWriteImportance) continue
    const relations = extractRelations(segment)
    const entities = extractEntities(segment, relations)
    const evidence = buildEvidence({
      type: params.sourceType,
      ref: params.ref,
      text: segment,
      observedAt: params.observedAt,
      maxExcerptChars: params.policy.maxEvidenceExcerptChars,
    })
    const tags = uniqueStrings([
      ...classification.tags,
      ...params.extraTags,
      ...(params.input.tags ?? []),
    ]).map(tag => tag.toLowerCase())
    params.out.push({
      scope: params.input.scope,
      content: segment,
      summary: null,
      kind: classification.kind,
      retention: classification.retention,
      representation: 'explicit',
      source: {
        type: params.sourceType,
        ref: params.ref,
        trust: params.trust,
        verified: params.trust === 'trusted',
      },
      importance,
      confidence: classification.confidence,
      tags,
      entities,
      relations,
      evidence: [evidence],
      metadata: { ...(params.metadata ?? {}), ...(params.input.metadata ?? {}) },
    })
  }
}

function addToolResult(params: {
  readonly result: MemoryToolResultInput
  readonly index: number
  readonly input: MemoryInput
  readonly policy: MemoryPolicy
  readonly observedAt: string
  readonly out: MemoryCandidate[]
}): void {
  const content = params.result.content.trim()
  if (content.length === 0) return
  const bounded = truncateToChars(content, params.policy.maxContentChars)
  if (isLowValueText(bounded)) return
  const relations = extractRelations(bounded)
  const entities = extractEntities(bounded, relations)
  const ref = params.result.ref ?? `tool:${params.result.name}:${params.index}`
  const evidence = buildEvidence({
    type: 'tool_result',
    ref,
    text: content,
    observedAt: params.observedAt,
    maxExcerptChars: params.policy.maxEvidenceExcerptChars,
  })
  const summary = normalizeWhitespace(bounded).slice(0, 240)
  const tags = uniqueStrings(['episodic', 'short_term', 'tool_result', 'unverified', ...(params.input.tags ?? [])]).map(tag => tag.toLowerCase())
  params.out.push({
    scope: params.input.scope,
    content: `Tool ${params.result.name} result: ${summary}`,
    summary: null,
    kind: 'episodic',
    retention: 'short_term',
    representation: 'explicit',
    source: { type: 'tool_result', ref, trust: 'untrusted', verified: false },
    importance: clamp01(Math.min(0.42, params.input.importance ?? 0.35)),
    confidence: 0.4,
    tags,
    entities,
    relations,
    evidence: [evidence],
    metadata: {
      ...(params.input.metadata ?? {}),
      toolName: params.result.name,
      toolSuccess: params.result.success ?? null,
    },
  })
}

/**
 * Extract all memory candidates from one task input.
 * @param input - user interaction, task info and tool results.
 * @param policy - memory policy controlling bounds and thresholds.
 * @param nowMs - current epoch milliseconds for default evidence timestamps.
 * @returns candidate list in source order.
 */
export function extractCandidates(input: MemoryInput, policy: MemoryPolicy, nowMs: number): MemoryCandidate[] {
  const observedAt = input.occurredAt ?? toIso(nowMs)
  const userTrust = input.trust ?? 'trusted'
  const out: MemoryCandidate[] = []
  if (input.userText !== undefined && input.userText.trim().length > 0) {
    addSegments({
      text: input.userText,
      sourceType: 'user_interaction',
      trust: userTrust,
      ref: 'user_interaction',
      observedAt,
      input,
      policy,
      extraTags: [],
      out,
    })
  }
  if (input.taskInfo !== undefined && input.taskInfo.trim().length > 0) {
    addSegments({
      text: input.taskInfo,
      sourceType: 'task_info',
      trust: userTrust,
      ref: input.taskRef ?? 'task_info',
      observedAt,
      input,
      policy,
      extraTags: [],
      out,
    })
  }
  for (let index = 0; index < (input.toolResults ?? []).length; index += 1) {
    const result = input.toolResults?.[index]
    if (result === undefined) continue
    addToolResult({ result, index, input, policy, observedAt, out })
  }
  return out
}

/**
 * Derive normalized entity list without relations for a bare text candidate.
 * @param text - candidate content.
 * @returns sorted entities.
 */
export function entitiesForText(text: string): string[] {
  return extractEntities(text, extractRelations(text))
}

/**
 * Derive token set for callers that need content fingerprints.
 * @param text - candidate text.
 * @returns token list including frequencies.
 */
export function tokensForText(text: string): string[] {
  return tokenize(text)
}
