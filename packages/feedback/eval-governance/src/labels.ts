/**
 * Feedback labels are evaluation-only signals. This module enforces that rule
 * both at label ingestion (rejecting free-text fields) and on the model-context
 * boundary (`agent/pre-step` filtering of feedback-labelled messages).
 *
 * @module @deepseek-ai/dsh-eval-governance/labels
 */

import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import {
  type EvalLabelAnnotation,
  EvalGovernanceError,
  type FeedbackLabel,
  type FeedbackPolarity,
} from './types.ts'

/**
 * Message `source.kind` values treated as feedback labels and never forwarded
 * to model context by the isolation filter.
 */
export const DEFAULT_FEEDBACK_SOURCE_KINDS: readonly string[] = [
  'feedback',
  'user-feedback',
  'feedback-label',
  'message-feedback',
  'command-feedback',
  'feedback-notes',
  'outcome-eval-label',
  'eval-label',
]

/**
 * Field names that would smuggle free-text feedback (user text, comments, notes
 * or prompt snippets) into evaluation labels. Rejected on ingestion.
 */
export const FORBIDDEN_LABEL_TEXT_FIELDS: readonly string[] = [
  'text',
  'note',
  'notes',
  'comment',
  'comments',
  'content',
  'body',
  'prompt',
  'message',
  'userText',
  'lastUserText',
  'feedbackNotes',
  'rawFeedback',
  'transcript',
]

const ALLOWED_LABEL_INPUT_FIELDS = new Set<string>([
  'id',
  'sessionId',
  'turn',
  'polarity',
  'category',
  'tags',
  'messageRef',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isPolarity(value: unknown): value is FeedbackPolarity {
  return value === 'positive' || value === 'negative' || value === 'neutral'
}

/**
 * Validate an untrusted label input and convert it into a strict `FeedbackLabel`.
 * Rejects any free-text field (known smuggling keys or unknown extra keys) so
 * user feedback text cannot leak into downstream evaluation pipelines.
 * @param input - untrusted label object.
 * @param idFactory - generates a unique id when `input.id` is absent.
 * @param now - optional ISO timestamp factory.
 * @returns Validated immutable-style feedback label.
 */
export function parseFeedbackLabelInput(
  input: unknown,
  idFactory: () => string,
  now: () => string = () => new Date().toISOString(),
): FeedbackLabel {
  if (!isRecord(input)) {
    throw new EvalGovernanceError('Feedback label input must be a plain object', 'LABEL_INVALID')
  }
  for (const key of Object.keys(input)) {
    if (FORBIDDEN_LABEL_TEXT_FIELDS.includes(key)) {
      throw new EvalGovernanceError(
        `Feedback label must not carry free-text field "${key}"; store labels only (feedback never enters model input)`,
        'LABEL_FREE_TEXT_FORBIDDEN',
      )
    }
    if (!ALLOWED_LABEL_INPUT_FIELDS.has(key)) {
      throw new EvalGovernanceError(`Unknown feedback label field "${key}" (labels accept structured fields only)`, 'LABEL_INVALID')
    }
  }
  const sessionId = input['sessionId']
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    throw new EvalGovernanceError('Feedback label sessionId must be a non-empty string', 'LABEL_INVALID')
  }
  const turn = input['turn']
  if (typeof turn !== 'number' || !Number.isInteger(turn) || turn < 0) {
    throw new EvalGovernanceError('Feedback label turn must be a non-negative integer', 'LABEL_INVALID')
  }
  const polarity = input['polarity']
  if (!isPolarity(polarity)) {
    throw new EvalGovernanceError('Feedback label polarity must be positive, negative or neutral', 'LABEL_INVALID')
  }
  const category = input['category']
  if (category !== undefined && (typeof category !== 'string' || category.length > 64)) {
    throw new EvalGovernanceError('Feedback label category must be a short category string (<=64 chars)', 'LABEL_INVALID')
  }
  const messageRef = input['messageRef']
  if (messageRef !== undefined && typeof messageRef !== 'string') {
    throw new EvalGovernanceError('Feedback label messageRef must be a message identifier string', 'LABEL_INVALID')
  }
  const rawTags = input['tags']
  const tags: string[] = []
  if (rawTags !== undefined) {
    if (!Array.isArray(rawTags)) {
      throw new EvalGovernanceError('Feedback label tags must be a string array', 'LABEL_INVALID')
    }
    for (const tag of rawTags as unknown[]) {
      if (typeof tag !== 'string' || tag.trim() === '' || tag.length > 64) {
        throw new EvalGovernanceError('Each feedback label tag must be a non-empty string <=64 chars', 'LABEL_INVALID')
      }
      tags.push(tag)
    }
  }
  const id = input['id'] === undefined ? idFactory() : input['id']
  if (typeof id !== 'string' || id.trim() === '') {
    throw new EvalGovernanceError('Feedback label id must be a non-empty string', 'LABEL_INVALID')
  }
  return {
    id,
    sessionId,
    turn,
    polarity,
    category: typeof category === 'string' && category.trim() !== '' ? category : null,
    tags: [...new Set(tags)],
    messageRef: typeof messageRef === 'string' ? messageRef : null,
    createdAt: now(),
  }
}

/**
 * Convert labels into outcome-eval annotations containing ONLY ids, counts and
 * boolean flags — never free-text feedback notes or prompts.
 * @param sessionId - session these labels belong to.
 * @param labels - labels to summarize.
 * @returns Numeric/boolean/id-only outcome annotations.
 */
export function labelsToEvalAnnotations(sessionId: string, labels: readonly FeedbackLabel[]): EvalLabelAnnotation {
  let positiveCount = 0
  let negativeCount = 0
  let neutralCount = 0
  for (const label of labels) {
    if (label.polarity === 'positive') positiveCount += 1
    else if (label.polarity === 'negative') negativeCount += 1
    else neutralCount += 1
  }
  return {
    sessionId,
    labelIds: labels.map(label => label.id),
    positiveCount,
    negativeCount,
    neutralCount,
    positiveFeedback: positiveCount > 0,
    negativeFeedback: negativeCount > 0,
  }
}

function sourceKindOf(message: Record<string, unknown>): string | undefined {
  const source: unknown = message['source']
  if (!isRecord(source)) return undefined
  const kind: unknown = source['kind']
  return typeof kind === 'string' ? kind : undefined
}

/**
 * Determine whether a message carries feedback-label provenance and must not
 * be admitted into model input.
 * @param message - candidate message object (structurally inspected).
 * @param extraKinds - additional `source.kind` strings treated as feedback labels.
 * @returns true when the message must be stripped from model context.
 */
export function isFeedbackLabelMessage(message: unknown, extraKinds: Iterable<string> = []): boolean {
  if (!isRecord(message)) return false
  if (message['feedbackLabel'] === true) return true
  const source: unknown = message['source']
  if (isRecord(source)) {
    if (source['feedbackLabel'] === true || source['form'] === 'feedback-label') return true
  }
  const kind = sourceKindOf(message)
  if (kind === undefined) return false
  if (DEFAULT_FEEDBACK_SOURCE_KINDS.includes(kind)) return true
  for (const extra of extraKinds) {
    if (extra === kind) return true
  }
  return false
}

/**
 * Filter feedback-labelled messages out of an array while preserving ordinary
 * user, assistant, system and tool messages untouched.
 * @param messages - messages about to be sent to the model.
 * @param extraKinds - extra `source.kind` values treated as feedback labels.
 * @returns Filtered array plus removed count and distinct stripped kinds.
 */
export function stripFeedbackLabelMessages<T>(
  messages: readonly T[],
  extraKinds: Iterable<string> = [],
): { readonly messages: T[]; readonly strippedCount: number; readonly kinds: string[] } {
  const kept: T[] = []
  const kinds = new Set<string>()
  let strippedCount = 0
  for (const message of messages) {
    if (isFeedbackLabelMessage(message, extraKinds)) {
      strippedCount += 1
      if (isRecord(message)) {
        kinds.add(sourceKindOf(message) ?? 'feedback-label-marker')
      } else {
        kinds.add('feedback-label-marker')
      }
      continue
    }
    kept.push(message)
  }
  return { messages: kept, strippedCount, kinds: [...kinds] }
}

/**
 * Apply feedback-label filtering to a `PreStepDecision` produced by `next()` in
 * an `agent/pre-step` middleware. `reject` decisions are passed through intact.
 * @param base - decision returned by downstream middleware chain.
 * @param extraKinds - extra `source.kind` values treated as feedback labels.
 * @returns Possibly filtered `PreStepDecision` plus strip diagnostics.
 */
export function applyFeedbackFilterToDecision(
  base: PreStepDecision,
  extraKinds: readonly string[] = [],
): { readonly decision: PreStepDecision; readonly strippedCount: number; readonly kinds: string[] } {
  if (base.kind !== 'enter') {
    return { decision: base, strippedCount: 0, kinds: [] }
  }
  const result = stripFeedbackLabelMessages(base.messages, extraKinds)
  if (result.strippedCount === 0) {
    return { decision: base, strippedCount: 0, kinds: [] }
  }
  return {
    decision: { ...base, messages: result.messages },
    strippedCount: result.strippedCount,
    kinds: result.kinds,
  }
}
