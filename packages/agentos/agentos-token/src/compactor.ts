import { isRecord } from '@deepseek-ai/dsh-agentos-core'

/**
 * Constraints and acceptance criteria that must survive context compaction.
 */
export interface CompactionPreserve {
  readonly constraints: readonly string[]
  readonly acceptanceCriteria: readonly string[]
  readonly pendingSteps: readonly string[]
}

/**
 * Result of a deterministic (non-LLM) context compaction.
 */
export interface CompactionResult {
  readonly messages: unknown[]
  readonly droppedMessageCount: number
  readonly summaryText: string
  readonly preservedVerified: boolean
}

/**
 * Function signature of a deterministic context compactor.
 */
export type Compactor = (input: {
  messages: readonly unknown[]
  preserve: CompactionPreserve
  targetTokens: number
  estimate: (messages: readonly unknown[]) => number
}) => CompactionResult

/**
 * Extract plain text from common message shapes for local estimation only.
 * @param message - message object or string.
 * @returns plain text representation.
 */
export function extractMessageText(message: unknown): string {
  if (typeof message === 'string') return message
  if (!isRecord(message)) return ''
  const content = message['content']
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const block of content) {
      if (isRecord(block) && typeof block['text'] === 'string') parts.push(block['text'])
      else parts.push(JSON.stringify(block))
    }
    return parts.join('\n')
  }
  return JSON.stringify(message)
}

/**
  * Deterministic offline token estimator (ceiling 4 chars/token + 8 overhead per message). Used only when `token-meter` is not
  * mounted on the host; host wiring injects `tokenMeter.estimate` whenever available.
 * @param messages - message list.
 * @returns estimated token count (excludes output reserve).
 */
export function heuristicEstimateTokens(messages: readonly unknown[]): number {
  let total = 0
  for (const message of messages) {
    total += Math.ceil(extractMessageText(message).length / 4) + 8
  }
  return total
}

/**
  * Build a deterministic local compactor that never makes an LLM call, keeps all system messages and recent turns, and emits a
  * summary block preserving every explicit constraint, acceptance criterion, and pending step verbatim.
 * @returns a `Compactor` implementation.
 */
export function createDeterministicCompactor(): Compactor {
  return (input) => {
    const systemMessages: unknown[] = []
    const conversational: unknown[] = []
    for (const message of input.messages) {
      const role = isRecord(message) ? message['role'] : undefined
      if (role === 'system') systemMessages.push(message)
      else conversational.push(message)
    }

    const constraintLines = input.preserve.constraints.map(item => `- 约束：${item}`)
    const criteriaLines = input.preserve.acceptanceCriteria.map(item => `- 验收标准：${item}`)
    const pendingLines = input.preserve.pendingSteps.map(item => `- 未完成步骤：${item}`)
    const summaryText = [
      '[AgentOS Token 智能上下文压缩摘要 — 保留关键约束与验收标准]',
      ...constraintLines,
      ...criteriaLines,
      ...pendingLines,
    ].join('\n')
    const summaryMessage = {
      role: 'user',
      content: [{ type: 'text', text: summaryText }],
      compacted: true,
    }

    // Greedily keep newest conversational turns that fit inside the target budget.
    const keptTail: unknown[] = []
    for (let index = conversational.length - 1; index >= 0; index -= 1) {
      const candidate = conversational[index]
      if (candidate === undefined) continue
      const nextEstimate = input.estimate([...systemMessages, summaryMessage, candidate, ...keptTail])
      if (nextEstimate > input.targetTokens && keptTail.length > 0) break
      keptTail.unshift(candidate)
    }

    const droppedCount = conversational.length - keptTail.length
    if (droppedCount <= 0) {
      return { messages: [...input.messages], droppedMessageCount: 0, summaryText, preservedVerified: true }
    }
    const messages: unknown[] = [...systemMessages, summaryMessage, ...keptTail]
    const joined = messages.map(extractMessageText).join('\n')
    const preservedVerified = [
      ...input.preserve.constraints,
      ...input.preserve.acceptanceCriteria,
      ...input.preserve.pendingSteps,
    ].every(required => joined.includes(required))
    return { messages, droppedMessageCount: droppedCount, summaryText, preservedVerified }
  }
}
