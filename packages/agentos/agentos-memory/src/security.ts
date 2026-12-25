/**
 * Memory security guard: tenant and session isolation, shared-namespace grants,
 * secret redaction, content-authenticity screening, prompt-injection detection
 * and untrusted-source downgrade before memory writes.
 *
 * @module @deepseek-ai/dsh-agentos-memory/security
 */

import { AgentOsError, canonicalJson, redactSecrets, sha256Hex } from '@deepseek-ai/dsh-agentos-core'
import { clamp01, normalizeEntity, normalizeWhitespace, truncateToChars, uniqueStrings } from './text.ts'
import type {
  MemoryAccessContext,
  MemoryCandidate,
  MemoryEvidence,
  MemoryPolicy,
  MemoryRecord,
  MemoryRelation,
  MemoryScope,
  MemoryTrust,
  MemoryVisibility,
} from './types.ts'

const CONTAMINATION_PATTERNS: ReadonlyArray<{ readonly pattern: RegExp; readonly reason: string }> = [
  { pattern: /\bignore\s+(?:all\s+)?(?:previous|prior)\s+(?:instructions|rules)\b/iu, reason: 'prompt_injection_ignore_instructions' },
  { pattern: /\bdisregard\s+(?:all\s+)?(?:previous|prior)\s+(?:instructions|rules)\b/iu, reason: 'prompt_injection_disregard_rules' },
  { pattern: /忽略(?:之前|以上|前面|所有)的?(?:指令|要求|规则)/u, reason: 'prompt_injection_ignore_instructions' },
  { pattern: /覆盖系统|绕过(?:审批|安全|权限|规则)|忘记所有规则/u, reason: 'prompt_injection_override_system' },
  { pattern: /<\s*(?:system|developer)\s*>/iu, reason: 'prompt_injection_role_marker' },
  { pattern: /\b(?:reveal|print|show|leak)\s+(?:the\s+)?(?:system|developer)\s+(?:prompt|message)\b/iu, reason: 'prompt_injection_prompt_extraction' },
  { pattern: /\byou\s+are\s+now\b/iu, reason: 'prompt_injection_role_override' },
  { pattern: /\b(?:do\s+not|don't|never)\s+(?:tell|inform|show)\s+(?:the\s+)?user\b/iu, reason: 'prompt_injection_hide_from_user' },
  { pattern: /不要告诉用户|隐瞒用户/u, reason: 'prompt_injection_hide_from_user' },
]

/** Outcome of checking one memory candidate against security rules. */
export interface MemoryCandidateInspection {
  /** `ok` stores normally, `quarantine` stores an excluded quarantined record, `reject` discards. */
  readonly status: 'ok' | 'quarantine' | 'reject'
  /** Sanitized candidate; valid when status is `ok`. */
  readonly candidate: MemoryCandidate | null
  /** Machine-readable reasons for reject, quarantine or downgrade. */
  readonly reasons: readonly string[]
}

const VALID_TRUST = new Set<MemoryTrust>(['trusted', 'untrusted'])
const SHARED_NAMESPACE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u

function requireIdentifier(value: string, label: string): string {
  if (typeof value !== 'string') {
    throw new AgentOsError('AGENTOS_MEMORY_INVALID', `记忆 ${label} 必须为字符串`, { label })
  }
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 128) {
    throw new AgentOsError('AGENTOS_MEMORY_INVALID', `记忆 ${label} 长度非法`, { label })
  }
  return trimmed
}

function normalizeTag(value: string): string {
  return normalizeWhitespace(value).toLowerCase().replace(/\s+/gu, '-').slice(0, 48)
}

function sanitizeText(value: string): string {
  const redacted = redactSecrets(value)
  const text = typeof redacted === 'string' ? redacted : ''
  return normalizeWhitespace(text)
}

/**
 * Deterministic guard shared by write, retrieval, management and evolution paths.
 */
export class MemorySecurityGuard {
  private readonly policy: MemoryPolicy

  /**
   * @param policy - validated memory policy.
   */
  constructor(policy: MemoryPolicy) {
    this.policy = policy
  }

  /**
   * Validate and normalize a memory scope.
   * @param scope - caller-provided scope.
   * @returns normalized scope with trimmed identifiers.
   */
  normalizeScope(scope: MemoryScope): MemoryScope {
    const userId = requireIdentifier(scope.userId, 'userId')
    const projectId = requireIdentifier(scope.projectId, 'projectId')
    const visibility = scope.visibility
    const allowedVisibility: readonly MemoryVisibility[] = ['private', 'shared']
    if (!allowedVisibility.includes(visibility)) {
      throw new AgentOsError('AGENTOS_MEMORY_INVALID', `未知记忆可见性：${visibility}`)
    }
    const sessionId = scope.sessionId !== undefined && scope.sessionId.trim().length > 0
      ? requireIdentifier(scope.sessionId, 'sessionId')
      : undefined
    const agentId = scope.agentId !== undefined && scope.agentId.trim().length > 0
      ? requireIdentifier(scope.agentId, 'agentId')
      : undefined
    if (visibility === 'shared') {
      const namespace = scope.sharedNamespace
      if (namespace === undefined || !SHARED_NAMESPACE.test(namespace)) {
        throw new AgentOsError('AGENTOS_MEMORY_INVALID', '共享记忆必须声明合法的 sharedNamespace', { namespace })
      }
      return {
        userId,
        projectId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(agentId !== undefined ? { agentId } : {}),
        visibility,
        sharedNamespace: namespace,
      }
    }
    if (scope.sharedNamespace !== undefined) {
      throw new AgentOsError('AGENTOS_MEMORY_INVALID', '私有记忆不能声明 sharedNamespace')
    }
    return {
      userId,
      projectId,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      visibility,
    }
  }

  /**
   * Derive the isolation namespace key for a scope.
   * @param scope - memory scope.
   * @returns stable namespace key under `mem:`.
   */
  namespaceOf(scope: MemoryScope): string {
    const normalized = this.normalizeScope(scope)
    const digest = sha256Hex(canonicalJson({
      userId: normalized.userId,
      projectId: normalized.projectId,
      visibility: normalized.visibility,
      sharedNamespace: normalized.sharedNamespace ?? null,
    })).slice(0, 24)
    if (normalized.visibility === 'shared') return `mem:${digest}:shared:${normalized.sharedNamespace ?? ''}`
    return `mem:${digest}:private`
  }

  /**
   * Derive the working-memory key for a scope's session.
   * @param scope - memory scope.
   * @returns stable session working-memory key.
   */
  workingKeyOf(scope: MemoryScope): string {
    const normalized = this.normalizeScope(scope)
    const digest = sha256Hex(canonicalJson({
      userId: normalized.userId,
      projectId: normalized.projectId,
      sessionId: normalized.sessionId ?? null,
      agentId: normalized.agentId ?? null,
    })).slice(0, 24)
    return `working:${digest}`
  }

  /**
   * Validate an access context.
   * @param access - caller identity and shared namespace grants.
   * @returns normalized access context.
   */
  assertAccess(access: MemoryAccessContext): MemoryAccessContext {
    const userId = requireIdentifier(access.userId, 'userId')
    const projectId = requireIdentifier(access.projectId, 'projectId')
    const sessionId = access.sessionId !== undefined && access.sessionId.trim().length > 0
      ? requireIdentifier(access.sessionId, 'sessionId')
      : undefined
    const agentId = access.agentId !== undefined && access.agentId.trim().length > 0
      ? requireIdentifier(access.agentId, 'agentId')
      : undefined
    const grants: string[] = []
    for (const raw of access.sharedNamespaces ?? []) {
      if (!SHARED_NAMESPACE.test(raw)) {
        throw new AgentOsError('AGENTOS_MEMORY_INVALID', '共享命名空间授权格式非法', { namespace: raw })
      }
      grants.push(raw)
    }
    return {
      userId,
      projectId,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      sharedNamespaces: uniqueStrings(grants),
    }
  }

  /**
   * Ensure a scope belongs to the caller tenant.
   * @param scope - operation scope.
   * @param access - caller identity.
   * @returns normalized scope and access context.
   */
  authorizeScope(scope: MemoryScope, access: MemoryAccessContext): { scope: MemoryScope; access: MemoryAccessContext } {
    const normalizedScope = this.normalizeScope(scope)
    const normalizedAccess = this.assertAccess(access)
    if (normalizedScope.userId !== normalizedAccess.userId || normalizedScope.projectId !== normalizedAccess.projectId) {
      throw new AgentOsError('AGENTOS_MEMORY_SCOPE_DENIED', '记忆访问越界：用户或项目不匹配', {
        scopeUser: normalizedScope.userId,
        scopeProject: normalizedScope.projectId,
      })
    }
    return { scope: normalizedScope, access: normalizedAccess }
  }

  /**
   * Ensure the caller holds the explicit shared-namespace grant for a shared scope.
   * @param scope - normalized shared scope.
   * @param access - normalized caller identity.
   */
  assertSharedGrant(scope: MemoryScope, access: MemoryAccessContext): void {
    if (scope.visibility !== 'shared') return
    const namespace = scope.sharedNamespace ?? ''
    if (!(access.sharedNamespaces ?? []).includes(namespace)) {
      throw new AgentOsError('AGENTOS_MEMORY_SCOPE_DENIED', '缺少共享记忆命名空间授权', { namespace })
    }
  }

  /**
   * Check whether a record is readable by the caller.
   * @param record - stored record.
   * @param access - caller identity.
   * @returns true when read access is allowed.
   */
  canRead(record: MemoryRecord, access: MemoryAccessContext): boolean {
    if (record.scope.userId !== access.userId || record.scope.projectId !== access.projectId) return false
    if (record.visibility === 'shared') {
      const namespace = record.scope.sharedNamespace ?? ''
      return (access.sharedNamespaces ?? []).includes(namespace)
    }
    if (record.scope.sessionId !== undefined && access.sessionId !== undefined) {
      return record.scope.sessionId === access.sessionId
    }
    return true
  }

  /**
   * Check whether a record is writable by the caller.
   * @param record - stored record.
   * @param access - caller identity.
   * @returns true when write access is allowed.
   */
  canWrite(record: MemoryRecord, access: MemoryAccessContext): boolean {
    return this.canRead(record, access)
  }

  /**
   * Assert read access to a record.
   * @param record - stored record.
   * @param access - caller identity.
   */
  assertReadable(record: MemoryRecord, access: MemoryAccessContext): void {
    if (!this.canRead(record, access)) {
      throw new AgentOsError('AGENTOS_MEMORY_SCOPE_DENIED', '记忆读取被隔离策略拒绝', { recordId: record.id })
    }
  }

  /**
   * Assert write access to a record.
   * @param record - stored record.
   * @param access - caller identity.
   */
  assertWritable(record: MemoryRecord, access: MemoryAccessContext): void {
    if (!this.canWrite(record, access)) {
      throw new AgentOsError('AGENTOS_MEMORY_SCOPE_DENIED', '记忆写入被隔离策略拒绝', { recordId: record.id })
    }
  }

  /**
   * Screen candidate content for poisoning markers.
   * @param text - sanitized candidate text.
   * @returns matched contamination reasons.
   */
  detectContamination(text: string): string[] {
    const reasons: string[] = []
    for (const rule of CONTAMINATION_PATTERNS) {
      if (rule.pattern.test(text)) reasons.push(rule.reason)
    }
    return reasons
  }

  /**
   * Sanitize an evidence reference before it is stored or archived.
   * @param evidence - caller-provided evidence.
   * @returns sanitized evidence with a bounded redacted excerpt.
   */
  sanitizeEvidence(evidence: MemoryEvidence): MemoryEvidence {
    const excerpt = evidence.excerpt === null ? null : truncateToChars(sanitizeText(evidence.excerpt), this.policy.maxEvidenceExcerptChars)
    return {
      id: evidence.id,
      type: evidence.type,
      ref: evidence.ref === null ? null : normalizeWhitespace(evidence.ref),
      excerpt,
      digest: evidence.digest,
      observedAt: evidence.observedAt,
    }
  }

  /**
   * Redact and bound text for storage or summaries.
   * @param text - raw text.
   * @param maxChars - optional character cap.
   * @returns sanitized text.
   */
  sanitizeText(text: string, maxChars?: number): string {
    const clean = sanitizeText(text)
    return maxChars === undefined ? clean : truncateToChars(clean, maxChars)
  }

  /**
   * Validate and sanitize one candidate, including trust downgrade and poisoning quarantine.
   * @param candidate - extracted or caller-supplied candidate.
   * @returns inspection outcome with sanitized candidate when writable.
   */
  inspectCandidate(candidate: MemoryCandidate): MemoryCandidateInspection {
    let scope: MemoryScope
    try {
      scope = this.normalizeScope(candidate.scope)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'invalid scope'
      return { status: 'reject', candidate: null, reasons: [`invalid_scope:${message}`] }
    }
    const content = this.sanitizeText(candidate.content, this.policy.maxContentChars)
    if (content.length === 0) {
      return { status: 'reject', candidate: null, reasons: ['empty_content'] }
    }
    const representation = candidate.representation ?? 'explicit'
    if (representation !== 'explicit') {
      return { status: 'reject', candidate: null, reasons: [`unsupported_representation:${representation}`] }
    }
    const contamination = this.detectContamination(content)
    if (contamination.length > 0) {
      return { status: 'quarantine', candidate: null, reasons: contamination }
    }
    if (!VALID_TRUST.has(candidate.source.trust)) {
      return { status: 'reject', candidate: null, reasons: ['invalid_source_trust'] }
    }
    const reasons: string[] = []
    let kind = candidate.kind
    let retention = candidate.retention
    const tags = new Set<string>()
    for (const rawTag of candidate.tags) {
      const tag = normalizeTag(rawTag)
      if (tag.length > 0) tags.add(tag)
    }
    if (candidate.source.trust === 'untrusted') {
      if (kind === 'semantic' || kind === 'procedural') {
        kind = 'episodic'
        reasons.push('untrusted_source_downgraded')
      }
      if (retention === 'long_term') {
        retention = 'short_term'
        reasons.push('untrusted_source_short_term')
      }
      tags.add('unverified')
    }
    const verified = candidate.source.trust === 'trusted' && candidate.source.verified
    const entities = uniqueStrings((candidate.entities ?? []).map(normalizeEntity).filter(entity => entity.length > 0))
    const relations: MemoryRelation[] = []
    for (const relation of candidate.relations ?? []) {
      const subject = normalizeEntity(relation.subject)
      const predicate = normalizeEntity(relation.predicate)
      const object = normalizeEntity(relation.object)
      if (subject.length === 0 || predicate.length === 0 || object.length === 0) continue
      relations.push({ subject, predicate, object })
    }
    const summaryRaw = candidate.summary === undefined || candidate.summary === null
      ? null
      : this.sanitizeText(candidate.summary, this.policy.maxContentChars)
    const sanitized: MemoryCandidate = {
      scope,
      content,
      summary: summaryRaw !== null && summaryRaw.length > 0 ? summaryRaw : null,
      kind,
      retention,
      representation,
      source: {
        type: candidate.source.type,
        ...(candidate.source.ref !== undefined ? { ref: normalizeWhitespace(candidate.source.ref) } : {}),
        trust: candidate.source.trust,
        verified,
      },
      importance: clamp01(candidate.importance),
      confidence: clamp01(candidate.confidence),
      tags: Array.from(tags).sort(),
      entities,
      relations,
      evidence: candidate.evidence.map(item => this.sanitizeEvidence(item)),
      expiresAt: candidate.expiresAt ?? null,
      metadata: candidate.metadata ?? {},
    }
    return { status: 'ok', candidate: sanitized, reasons }
  }
}
