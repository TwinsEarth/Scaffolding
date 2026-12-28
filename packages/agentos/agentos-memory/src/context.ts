/**
 * Context engineering: assemble task, instructions, working memory, retrieved
 * long-term memories and tool results into a deterministic token-bounded
 * prompt with source-attribution markers and budget accounting.
 *
 * @module @deepseek-ai/dsh-agentos-memory/context
 */

import { AgentOsError } from '@deepseek-ai/dsh-agentos-core'
import type { MemoryRetriever } from './retrieval.ts'
import { estimateTokens, truncateToTokens } from './text.ts'
import type { WorkingMemory } from './working.ts'
import type {
  MemoryAccessContext,
  MemoryContextBlock,
  MemoryContextRequest,
  MemoryContextResult,
  MemoryPolicy,
  MemoryQuery,
  MemoryRetrievalHit,
} from './types.ts'

/** Options for `ContextAssembler`. */
export interface ContextAssemblerOptions {
  /** Memory retriever. */
  readonly retriever: MemoryRetriever
  /** Session working-memory store. */
  readonly working: WorkingMemory
  /** Memory policy. */
  readonly policy: MemoryPolicy
}

function renderWorking(workingText: string): string {
  return `Working memory:\n${workingText}`
}

function renderMemory(hit: MemoryRetrievalHit): string {
  const verified = hit.memory.verified ? 'verified' : 'unverified'
  return `- [memory:${hit.memory.id}] (${hit.memory.kind}/${hit.memory.retention}, score=${hit.score.toFixed(3)}, ${verified}) ${hit.memory.content}`
}

function renderToolResult(name: string, content: string, ref: string | undefined): string {
  const header = ref === undefined ? `Tool ${name}:` : `Tool ${name} (ref: ${ref}):`
  return `${header}\n${content}`
}

/**
 * Token-budgeted context assembler over task content, memories and tool output.
 */
export class ContextAssembler {
  private readonly retriever: MemoryRetriever
  private readonly working: WorkingMemory
  private readonly policy: MemoryPolicy

  /**
   * @param options - retriever, working memory and policy.
   */
  constructor(options: ContextAssemblerOptions) {
    this.retriever = options.retriever
    this.working = options.working
    this.policy = options.policy
  }

  /**
   * Assemble a deterministic prompt within the requested token budget.
   * @param request - task, instructions, optional tool results and budget.
   * @param access - caller identity.
   * @returns blocks, prompt text and budget accounting.
   */
  assemble(request: MemoryContextRequest, access: MemoryAccessContext): MemoryContextResult {
    if (!Number.isInteger(request.tokenBudget) || request.tokenBudget < 1) {
      throw new AgentOsError('AGENTOS_MEMORY_BUDGET_EXCEEDED', 'context tokenBudget 必须为正整数', { tokenBudget: request.tokenBudget })
    }
    const reserve = request.reserveForResponse ?? 0
    if (!Number.isInteger(reserve) || reserve < 0 || reserve >= request.tokenBudget) {
      throw new AgentOsError('AGENTOS_MEMORY_BUDGET_EXCEEDED', 'response 预留 token 必须为非负整数且小于总预算', {
        tokenBudget: request.tokenBudget,
        reserveForResponse: reserve,
      })
    }
    const task = request.task.trim()
    if (task.length === 0) throw new AgentOsError('AGENTOS_MEMORY_INVALID', 'context task 不能为空')
    const available = request.tokenBudget - reserve
    const taskTokens = estimateTokens(task)
    if (taskTokens > available) {
      throw new AgentOsError('AGENTOS_MEMORY_BUDGET_EXCEEDED', '任务文本超过可用上下文预算', {
        taskTokens,
        available,
      })
    }
    const blocks: MemoryContextBlock[] = []
    let usedTokens = 0
    const instructionsRaw = request.instructions?.trim() ?? ''
    if (instructionsRaw.length > 0) {
      const remainingBeforeTask = available - taskTokens
      const instructionTokens = estimateTokens(instructionsRaw)
      if (remainingBeforeTask > 0) {
        const truncated = instructionTokens > remainingBeforeTask
        const text = truncated ? truncateToTokens(instructionsRaw, remainingBeforeTask) : instructionsRaw
        const tokens = estimateTokens(text)
        if (text.length > 0 && tokens <= remainingBeforeTask) {
          blocks.push({ kind: 'instructions', text, tokens, truncated })
          usedTokens += tokens
        }
      }
    }
    blocks.push({ kind: 'task', text: task, tokens: taskTokens, truncated: false })
    usedTokens += taskTokens

    const queryText = (request.query ?? `${request.task} ${request.instructions ?? ''}`).trim()
    const queryOptions: Partial<Omit<MemoryQuery, 'scope' | 'text'>> = request.retrieval ?? {}
    const query: MemoryQuery = {
      ...queryOptions,
      scope: request.scope,
      text: queryText,
      topK: queryOptions.topK ?? this.policy.defaultTopK,
      tokenBudget: queryOptions.tokenBudget ?? this.policy.defaultRetrievalTokenBudget,
      recordAccess: queryOptions.recordAccess ?? false,
    }
    const retrieval = this.retriever.retrieve(query, access)
    const droppedMemoryIds: string[] = []
    let memoryTokens = 0

    if (request.includeWorking !== false) {
      const snapshot = this.working.get(request.scope)
      if (snapshot.items.length > 0 || snapshot.summary.length > 0) {
        const parts: string[] = []
        if (snapshot.summary.length > 0) parts.push(`Summary: ${snapshot.summary}`)
        if (snapshot.items.length > 0) {
          parts.push(`Recent:\n${snapshot.items.map(item => `- [${item.role}] ${item.content}`).join('\n')}`)
        }
        const rendered = renderWorking(parts.join('\n'))
        const remaining = available - usedTokens
        if (remaining > 0) {
          const renderedTokens = estimateTokens(rendered)
          const text = renderedTokens > remaining ? truncateToTokens(rendered, remaining) : rendered
          const tokens = estimateTokens(text)
          if (text.length > 0 && tokens <= remaining) {
            blocks.push({ kind: 'memory', text, tokens, memoryId: 'working-memory', truncated: renderedTokens > remaining })
            usedTokens += tokens
            memoryTokens += tokens
          }
        }
      }
    }

    for (const hit of retrieval.hits) {
      const remaining = available - usedTokens
      if (remaining <= 0) {
        droppedMemoryIds.push(hit.memory.id)
        continue
      }
      const line = renderMemory(hit)
      const lineTokens = estimateTokens(line)
      if (lineTokens <= remaining) {
        blocks.push({
          kind: 'memory',
          text: line,
          tokens: lineTokens,
          memoryId: hit.memory.id,
          score: hit.score,
          truncated: false,
        })
        usedTokens += lineTokens
        memoryTokens += lineTokens
        continue
      }
      if (remaining >= 16) {
        const clipped = truncateToTokens(line, remaining)
        const clippedTokens = estimateTokens(clipped)
        if (clipped.length > 0 && clippedTokens <= remaining) {
          blocks.push({
            kind: 'memory',
            text: clipped,
            tokens: clippedTokens,
            memoryId: hit.memory.id,
            score: hit.score,
            truncated: true,
          })
          usedTokens += clippedTokens
          memoryTokens += clippedTokens
          break
        }
      }
      droppedMemoryIds.push(hit.memory.id)
    }

    for (const toolResult of request.toolResults ?? []) {
      const remaining = available - usedTokens
      if (remaining <= 0) break
      const rendered = renderToolResult(toolResult.name, toolResult.content, toolResult.ref)
      const renderedTokens = estimateTokens(rendered)
      const text = renderedTokens > remaining ? truncateToTokens(rendered, remaining) : rendered
      const tokens = estimateTokens(text)
      if (text.length === 0 || tokens > remaining) break
      blocks.push({ kind: 'tool_result', text, tokens, truncated: renderedTokens > remaining })
      usedTokens += tokens
      if (tokens >= remaining) break
    }

    const sections: string[] = []
    const instructionBlocks = blocks.filter(block => block.kind === 'instructions')
    const taskBlocks = blocks.filter(block => block.kind === 'task')
    const memoryBlocks = blocks.filter(block => block.kind === 'memory')
    const toolBlocks = blocks.filter(block => block.kind === 'tool_result')
    if (instructionBlocks.length > 0) {
      sections.push(`## Instructions\n${instructionBlocks.map(block => block.text).join('\n')}`)
    }
    sections.push(`## Task\n${taskBlocks.map(block => block.text).join('\n')}`)
    if (memoryBlocks.length > 0) {
      sections.push(`## Relevant Memory\n${memoryBlocks.map(block => block.text).join('\n')}`)
    }
    if (toolBlocks.length > 0) {
      sections.push(`## Tool Results\n${toolBlocks.map(block => block.text).join('\n\n')}`)
    }
    return {
      blocks,
      prompt: sections.join('\n\n'),
      usedTokens,
      budgetTokens: request.tokenBudget,
      responseReserve: reserve,
      memoryTokens,
      droppedMemoryIds,
      retrieval,
    }
  }
}
