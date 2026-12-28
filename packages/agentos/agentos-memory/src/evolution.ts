/**
 * Memory evolution loop: task outcome → deterministic feedback → reflection →
 * candidate memory extraction → write pipeline, feeding episodic outcomes,
 * procedural lessons and user preferences back into long-term memory.
 *
 * @module @deepseek-ai/dsh-agentos-memory/evolution
 */

import { AgentOsError, toIso, type AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import { buildEvidence } from './extract.ts'
import type { MemorySecurityGuard } from './security.ts'
import { clamp01, truncateToChars } from './text.ts'
import type { MemoryWriter } from './writer.ts'
import type {
  MemoryAccessContext,
  MemoryCandidate,
  MemoryEvidence,
  MemoryEvolutionResult,
  MemoryFeedback,
  MemoryOutcome,
  MemoryPolicy,
  MemoryWriteResult,
} from './types.ts'

/** Options for `MemoryEvolution`. */
export interface MemoryEvolutionOptions {
  /** Write pipeline receiving extracted candidates. */
  readonly writer: MemoryWriter
  /** Security guard for scope checks and text redaction. */
  readonly security: MemorySecurityGuard
  /** Optional shared audit ledger. */
  readonly audit: AuditLedger | undefined
  /** Memory policy. */
  readonly policy: MemoryPolicy
  /** Clock function. */
  readonly now: () => number
}

/**
 * Outcome evaluator and memory candidate producer.
 */
export class MemoryEvolution {
  private readonly writer: MemoryWriter
  private readonly security: MemorySecurityGuard
  private readonly audit: AuditLedger | undefined
  private readonly policy: MemoryPolicy
  private readonly now: () => number

  /**
   * @param options - writer, security guard, audit, policy and clock.
   */
  constructor(options: MemoryEvolutionOptions) {
    this.writer = options.writer
    this.security = options.security
    this.audit = options.audit
    this.policy = options.policy
    this.now = options.now
  }

  private feedbackFor(outcome: MemoryOutcome): MemoryFeedback {
    const configured = outcome.evaluation?.score
    let rawScore = configured ?? 0
    if (configured === undefined) rawScore = outcome.success ? 0.8 : 0.25
    const score = clamp01(Number.isFinite(rawScore) ? rawScore : 0)
    let label: MemoryFeedback['label'] = 'failure'
    if (score >= 0.7) label = 'success'
    else if (score >= 0.4) label = 'partial'
    const defaultNotes = outcome.success
      ? 'Task completed and outcome is available for reflection.'
      : 'Task did not succeed; capture the failure mode for later reasoning.'
    const notes = outcome.evaluation?.notes === undefined
      ? defaultNotes
      : this.security.sanitizeText(outcome.evaluation.notes, 400)
    return { score, label, notes }
  }

  /**
   * Evaluate an outcome, reflect on it and write extracted candidates.
   * @param outcome - task result, success flag and optional evaluation/lesson/preference.
   * @param access - caller identity.
   * @returns feedback, reflection and write results.
   */
  evolve(outcome: MemoryOutcome, access: MemoryAccessContext): MemoryEvolutionResult {
    const authorized = this.security.authorizeScope(outcome.scope, access)
    this.security.assertSharedGrant(authorized.scope, authorized.access)
    const task = this.security.sanitizeText(outcome.task, 800)
    const result = this.security.sanitizeText(outcome.result, this.policy.maxContentChars)
    if (task.length === 0) throw new AgentOsError('AGENTOS_MEMORY_INVALID', 'outcome.task 不能为空')
    const nowMs = this.now()
    const occurredAt = outcome.occurredAt ?? toIso(nowMs)
    const feedback = this.feedbackFor(outcome)
    const taskSnippet = truncateToChars(task, 160)
    const resultSnippet = truncateToChars(result, 200)
    const reflectionBase = outcome.success
      ? `Task "${taskSnippet}" succeeded: ${resultSnippet}.`
      : `Task "${taskSnippet}" did not succeed: ${resultSnippet}. Verify inputs and adjust the workflow before retrying.`
    const reflection = truncateToChars(`${reflectionBase} ${feedback.notes}`.trim(), 480)
    const baseEvidence: MemoryEvidence[] = [
      buildEvidence({
        type: 'task_info',
        ref: 'evolution:task',
        text: task,
        observedAt: occurredAt,
        maxExcerptChars: this.policy.maxEvidenceExcerptChars,
      }),
      buildEvidence({
        type: 'task_info',
        ref: 'evolution:result',
        text: result,
        observedAt: occurredAt,
        maxExcerptChars: this.policy.maxEvidenceExcerptChars,
      }),
      ...(outcome.evidence ?? []).map(item => this.security.sanitizeEvidence(item)),
    ]
    const sharedTags = (outcome.tags ?? []).map(tag => tag.toLowerCase())
    const candidates: MemoryCandidate[] = []
    candidates.push({
      scope: authorized.scope,
      content: reflection,
      summary: null,
      kind: 'episodic',
      retention: 'long_term',
      representation: 'explicit',
      source: {
        type: 'reflection',
        ref: 'evolution:reflection',
        trust: 'trusted',
        verified: outcome.evaluation?.verified ?? true,
      },
      importance: clamp01(0.4 + feedback.score * 0.2),
      confidence: clamp01(0.55 + feedback.score * 0.3),
      tags: [...new Set(['evolution', 'outcome', feedback.label, ...sharedTags])].sort(),
      entities: [],
      relations: [],
      evidence: baseEvidence,
      metadata: {
        outcomeSuccess: outcome.success,
        outcomeLabel: feedback.label,
        outcomeScore: feedback.score,
      },
    })
    const lessonSource = outcome.lesson ?? (outcome.evaluation?.notes === undefined ? undefined : `Lesson: ${outcome.evaluation.notes}`)
    if (lessonSource !== undefined) {
      const lesson = this.security.sanitizeText(lessonSource, this.policy.maxContentChars)
      if (lesson.length > 0) {
        candidates.push({
          scope: authorized.scope,
          content: lesson,
          summary: null,
          kind: 'procedural',
          retention: 'long_term',
          representation: 'explicit',
          source: {
            type: 'reflection',
            ref: 'evolution:lesson',
            trust: 'trusted',
            verified: outcome.evaluation?.verified ?? true,
          },
          importance: 0.74,
          confidence: clamp01(0.6 + feedback.score * 0.25),
          tags: [...new Set(['evolution', 'lesson', 'procedure', ...sharedTags])].sort(),
          entities: [],
          relations: [],
          evidence: baseEvidence,
          metadata: {
            outcomeLabel: feedback.label,
            outcomeScore: feedback.score,
          },
        })
      }
    }
    if (outcome.preference !== undefined) {
      const preference = this.security.sanitizeText(outcome.preference, this.policy.maxContentChars)
      if (preference.length > 0) {
        candidates.push({
          scope: authorized.scope,
          content: preference,
          summary: null,
          kind: 'semantic',
          retention: 'long_term',
          representation: 'explicit',
          source: {
            type: 'reflection',
            ref: 'evolution:preference',
            trust: 'trusted',
            verified: true,
          },
          importance: 0.8,
          confidence: 0.8,
          tags: [...new Set(['evolution', 'preference', 'user_center', ...sharedTags])].sort(),
          entities: [],
          relations: [],
          evidence: baseEvidence,
          metadata: {
            outcomeLabel: feedback.label,
            outcomeScore: feedback.score,
          },
        })
      }
    }
    const writes: MemoryWriteResult[] = []
    for (const candidate of candidates) {
      writes.push(this.writer.writeCandidate(candidate, authorized.access))
    }
    this.audit?.append('memory.evolution', {
      label: feedback.label,
      score: feedback.score,
      candidates: candidates.length,
      writes: writes.map(result => result.decision),
    }, 'host', nowMs)
    return { feedback, reflection, writes }
  }
}
