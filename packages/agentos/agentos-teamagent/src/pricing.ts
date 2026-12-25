/**
 * Public list-price model table used for TeamAgent token and cost accounting.
 * Prices are USD per one million tokens and are intentionally injectable/snapshot-based.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/pricing
 */

import type { TeamUsage } from './artifacts.ts'

/** Public list price for one model. */
export interface TeamModelPrice {
  /** USD per one million input/prompt tokens. */
  readonly inputPerMillionUsd: number
  /** USD per one million output/completion tokens. */
  readonly outputPerMillionUsd: number
}

/** Snapshot of common public model list prices (USD / 1M tokens). */
export const DEFAULT_TEAM_MODEL_PRICES: Readonly<Record<string, TeamModelPrice>> = {
  'claude-sonnet-4': { inputPerMillionUsd: 3, outputPerMillionUsd: 15 },
  'claude-opus-4': { inputPerMillionUsd: 15, outputPerMillionUsd: 75 },
  'gpt-5': { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10 },
  'gpt-4.1': { inputPerMillionUsd: 2, outputPerMillionUsd: 8 },
  'deepseek-chat': { inputPerMillionUsd: 0.27, outputPerMillionUsd: 1.1 },
  'deepseek-reasoner': { inputPerMillionUsd: 0.55, outputPerMillionUsd: 2.19 },
  'gemini-2.5-pro': { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10 },
  'kimi-k2': { inputPerMillionUsd: 0.6, outputPerMillionUsd: 2.5 },
  'qwen3-coder': { inputPerMillionUsd: 0.3, outputPerMillionUsd: 1.2 },
}

/** Fallback price when a model is not present in the table. */
export const FALLBACK_TEAM_MODEL_PRICE: TeamModelPrice = { inputPerMillionUsd: 1, outputPerMillionUsd: 4 }

/**
 * Resolve the public list price for a model identifier.
 * @param model - model identifier.
 * @param table - optional custom price table.
 * @returns resolved price.
 */
export function resolveTeamModelPrice(
  model: string,
  table: Readonly<Record<string, TeamModelPrice>> = DEFAULT_TEAM_MODEL_PRICES,
): TeamModelPrice {
  const normalized = model.trim().toLowerCase()
  const direct = table[normalized]
  if (direct !== undefined) return direct
  for (const [key, price] of Object.entries(table)) {
    if (normalized.startsWith(key.toLowerCase())) return price
  }
  return FALLBACK_TEAM_MODEL_PRICE
}

/**
 * Compute token cost in USD using public list prices.
 * @param model - model identifier.
 * @param inputTokens - prompt token count.
 * @param outputTokens - completion token count.
 * @param table - optional custom price table.
 * @returns usage record.
 */
export function computeTeamUsage(
  model: string,
  inputTokens: number,
  outputTokens: number,
  table: Readonly<Record<string, TeamModelPrice>> = DEFAULT_TEAM_MODEL_PRICES,
): TeamUsage {
  const price = resolveTeamModelPrice(model, table)
  const safeInput = Math.max(0, Math.ceil(inputTokens))
  const safeOutput = Math.max(0, Math.ceil(outputTokens))
  const costUsd = (safeInput / 1_000_000) * price.inputPerMillionUsd + (safeOutput / 1_000_000) * price.outputPerMillionUsd
  return { inputTokens: safeInput, outputTokens: safeOutput, costUsd: Math.round(costUsd * 1_000_000) / 1_000_000 }
}
