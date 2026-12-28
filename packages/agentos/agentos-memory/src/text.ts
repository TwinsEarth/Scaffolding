/**
 * Deterministic text utilities shared by extraction, indexing, security and
 * context budgeting: normalization, bilingual tokenization, token estimation,
 * truncation, sentence splitting and similarity.
 *
 * @module @deepseek-ai/dsh-agentos-memory/text
 */

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'for', 'from', 'has', 'have', 'he', 'her', 'his',
  'i', 'in', 'into', 'is', 'it', 'its', 'me', 'my', 'of', 'on', 'or', 'our', 'she', 'so', 'that', 'the', 'their',
  'them', 'there', 'they', 'this', 'to', 'was', 'we', 'were', 'will', 'with', 'you', 'your',
  '的', '了', '是', '在', '我', '你', '他', '她', '它', '和', '与', '就', '都', '也', '很', '吗', '呢', '吧', '啊',
  '这', '那', '一个', '我们', '你们', '他们', '以及', '或者', '但是', '因为', '所以',
])

const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u
const CJK_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/gu
const LATIN_TOKEN = /[a-z0-9][a-z0-9_.:/-]*/g

/**
 * Collapse whitespace runs and trim the text.
 * @param text - input text.
 * @returns normalized single-line text.
 */
export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

/**
 * Clamp a numeric value into `[0, 1]`, mapping non-finite values to 0.
 * @param value - candidate score.
 * @returns clamped score.
 */
export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

/**
 * Remove duplicate strings while preserving first-seen order.
 * @param values - input strings.
 * @returns unique trimmed non-empty strings.
 */
export function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values) {
    const value = normalizeWhitespace(raw)
    if (value.length === 0) continue
    const key = value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(value)
  }
  return out
}

/**
 * Normalize an entity name for graph indexing.
 * @param value - raw entity text.
 * @returns lowercase trimmed entity or an empty string.
 */
export function normalizeEntity(value: string): string {
  return normalizeWhitespace(value).toLowerCase().replace(/^["'`]+|["'`]+$/gu, '').slice(0, 80)
}

/**
 * Tokenize mixed English/Chinese text deterministically.
 *
 * Latin runs become lowercased word/subword tokens split on punctuation; CJK
 * runs become overlapping bigrams so short Chinese queries match without a
 * dictionary.
 * @param text - input text.
 * @returns ordered tokens, including repeats for term frequencies.
 */
export function tokenize(text: string): string[] {
  const normalized = text.normalize('NFKC').toLowerCase()
  const tokens: string[] = []
  for (const match of normalized.matchAll(LATIN_TOKEN)) {
    const full = match[0].replace(/^[._:/-]+|[._:/-]+$/gu, '')
    if (full.length === 0) continue
    for (const part of full.split(/[._:/-]+/u)) {
      if (part.length === 0) continue
      if (STOP_WORDS.has(part)) continue
      if (part.length === 1 && !/\d/u.test(part)) continue
      if (part.length > 64) continue
      tokens.push(part)
    }
  }
  for (const match of normalized.matchAll(CJK_RUN)) {
    const run = Array.from(match[0])
    if (run.length === 1) {
      if (!STOP_WORDS.has(run[0] ?? '')) tokens.push(run[0] ?? '')
      continue
    }
    for (let index = 0; index < run.length - 1; index += 1) {
      const bigram = `${run[index] ?? ''}${run[index + 1] ?? ''}`
      if (STOP_WORDS.has(bigram)) continue
      tokens.push(bigram)
    }
  }
  return tokens
}

/**
 * Return sorted unique tokens for similarity and overlap calculations.
 * @param text - input text.
 * @returns sorted unique token list.
 */
export function uniqueTokens(text: string): string[] {
  return Array.from(new Set(tokenize(text))).sort()
}

/**
 * Count term frequencies in tokenized text.
 * @param text - input text.
 * @returns token-to-frequency map.
 */
export function termFrequencies(text: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (const token of tokenize(text)) {
    counts.set(token, (counts.get(token) ?? 0) + 1)
  }
  return counts
}

/**
 * Estimate model tokens with a deterministic bilingual heuristic.
 *
 * Each CJK character counts as one token and every four remaining characters
 * count as one token; empty strings count as zero.
 * @param text - input text.
 * @returns non-negative estimated token count.
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0
  let cjk = 0
  for (const char of text) {
    if (CJK_CHAR.test(char)) cjk += 1
  }
  const other = text.length - cjk
  return Math.max(1, Math.ceil(cjk + other / 4))
}

/**
 * Truncate text so its estimated token count fits a budget.
 * @param text - input text.
 * @param maxTokens - non-negative token budget.
 * @returns the original text when it fits, otherwise a prefix ending with an ellipsis.
 */
export function truncateToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return ''
  if (estimateTokens(text) <= maxTokens) return text
  const chars = Array.from(text)
  const marker = '…'
  if (maxTokens <= 1) return marker
  if (estimateTokens(marker) > maxTokens) return ''
  let low = 0
  let high = chars.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const candidate = `${chars.slice(0, mid).join('')}${marker}`
    if (estimateTokens(candidate) <= maxTokens) low = mid
    else high = mid - 1
  }
  if (low === 0) return marker
  return `${chars.slice(0, low).join('')}${marker}`
}

/**
 * Truncate text to a character limit, appending an ellipsis when shortened.
 * @param text - input text.
 * @param maxChars - maximum character length.
 * @returns truncated text.
 */
export function truncateToChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars === 1) return '…'
  return `${text.slice(0, maxChars - 1)}…`
}

/**
 * Split text into sentence and line segments without splitting decimal numbers or versions.
 * @param text - input text.
 * @returns trimmed non-empty segments.
 */
export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[。！？!?；;])\s*|\n+|(?<=\.)\s+/u)
    .map(segment => segment.trim())
    .filter(segment => segment.length > 0)
}

/**
 * Compute cosine similarity over token frequency vectors.
 * @param left - first text.
 * @param right - second text.
 * @returns similarity in `[0, 1]`.
 */
export function textSimilarity(left: string, right: string): number {
  if (normalizeWhitespace(left).toLowerCase() === normalizeWhitespace(right).toLowerCase()) return 1
  const leftCounts = termFrequencies(left)
  const rightCounts = termFrequencies(right)
  if (leftCounts.size === 0 || rightCounts.size === 0) return 0
  let dot = 0
  let leftNorm = 0
  let rightNorm = 0
  for (const [token, count] of leftCounts) {
    leftNorm += count * count
    const other = rightCounts.get(token)
    if (other !== undefined) dot += count * other
  }
  for (const count of rightCounts.values()) {
    rightNorm += count * count
  }
  if (leftNorm === 0 || rightNorm === 0) return 0
  return clamp01(dot / Math.sqrt(leftNorm * rightNorm))
}

/**
 * Compute Jaccard similarity over unique token sets.
 * @param left - first text.
 * @param right - second text.
 * @returns similarity in `[0, 1]`.
 */
export function tokenJaccard(left: string, right: string): number {
  const leftTokens = new Set(tokenize(left))
  const rightTokens = new Set(tokenize(right))
  if (leftTokens.size === 0 || rightTokens.size === 0) return 0
  let intersection = 0
  for (const token of leftTokens) {
    if (rightTokens.has(token)) intersection += 1
  }
  const union = leftTokens.size + rightTokens.size - intersection
  if (union === 0) return 0
  return intersection / union
}
