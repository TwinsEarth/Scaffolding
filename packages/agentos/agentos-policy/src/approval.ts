import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomTokenHex, sha256Hex, toIso } from '@deepseek-ai/dsh-agentos-core'
import { isRecord } from '@deepseek-ai/dsh-agentos-core'
import type { ApprovalVerification, PolicyDecision, StoredApprovalGrant } from './types.ts'
import type { NormalizedAction } from './normalize.ts'

/**
  * Single-use, parameter-bound approval store. Tokens are returned once to the human/UI caller and only their SHA-256 hashes are
  * persisted. Verification atomically consumes the token before execution so replay or double-use fails.
 */
export class ApprovalStore {
  private readonly filePath: string | undefined
  private readonly grants = new Map<string, StoredApprovalGrant>()
  private readonly now: () => number

  /**
   * Construct an approval store.
   * @param options - optional JSON persistence path and clock override.
   */
  constructor(options: { filePath?: string; now?: () => number } = {}) {
    this.filePath = options.filePath
    this.now = options.now ?? (() => Date.now())
    this.load()
  }

  /**
   * Issue a new single-use approval token for a `confirm` (G2) decision.
   * @param normalized - normalized action to bind to.
   * @param decision - G2 policy decision.
   * @param ttlMs - token lifetime in milliseconds (default 120,000 ms).
   * @returns bearer token (only returned once) and expiry time.
   */
  issue(normalized: NormalizedAction, decision: PolicyDecision, ttlMs = 120_000): { token: string; expiresAt: string } {
    const rawToken = `${randomTokenHex(16)}.${randomTokenHex(16)}`
    const tokenHash = sha256Hex(rawToken)
    const nowMs = this.now()
    const grant: StoredApprovalGrant = {
      tokenHash,
      digest: decision.digest,
      paramsHash: decision.paramsHash,
      cwdRealpath: decision.cwdRealpath,
      policyVersion: decision.policyVersion,
      sessionId: normalized.request.sessionId,
      invocationId: normalized.request.invocationId,
      leaseId: normalized.request.leaseId,
      issuedAt: toIso(nowMs),
      expiresAtMs: nowMs + Math.max(1000, ttlMs),
      usedAt: undefined,
      revokedAt: undefined,
    }
    this.grants.set(tokenHash, grant)
    this.persist()
    return { token: rawToken, expiresAt: toIso(grant.expiresAtMs) }
  }

  /**
    * Verify a presented token against the current normalized action and consume it atomically on success. Rejects unknown tokens,
    * reused tokens, revoked tokens, expired tokens, parameter changes, cwd realpath escapes, policy version changes, invocation
    * changes, and lease mismatches.
   * @param token - bearer token presented by caller.
   * @param normalized - current normalized action about to execute.
   * @param currentPolicyVersion - active policy version.
   * @returns verification result (`ok: true` only once).
   */
  verifyAndConsume(token: string, normalized: NormalizedAction, currentPolicyVersion: string): ApprovalVerification {
    const tokenHash = sha256Hex(token)
    const grant = this.grants.get(tokenHash)
    if (grant === undefined) {
      return { ok: false, code: 'AGENTOS_APPROVAL_INVALID', reason: '审批 token 不存在或来源非法' }
    }
    if (grant.revokedAt !== undefined) {
      return { ok: false, code: 'AGENTOS_APPROVAL_INVALID', reason: '审批 token 已撤销' }
    }
    if (grant.usedAt !== undefined) {
      return { ok: false, code: 'AGENTOS_APPROVAL_ALREADY_USED', reason: '审批 token 已被使用（单次有效，禁止重放）' }
    }
    if (this.now() >= grant.expiresAtMs) {
      return { ok: false, code: 'AGENTOS_APPROVAL_EXPIRED', reason: '审批 token 已过期' }
    }
    if (
      grant.policyVersion !== currentPolicyVersion
      || grant.digest !== normalized.digest
      || grant.paramsHash !== normalized.paramsHash
      || grant.cwdRealpath !== normalized.cwdRealpath
      || grant.sessionId !== normalized.request.sessionId
      || grant.invocationId !== normalized.request.invocationId
      || (grant.leaseId ?? undefined) !== (normalized.request.leaseId ?? undefined)
    ) {
      return { ok: false, code: 'AGENTOS_APPROVAL_PARAMS_MISMATCH', reason: '审批绑定的参数/cwd/realpath/策略版本/调用实例已变化，拒绝执行' }
    }
    // Atomic single-use consumption BEFORE any side effect executes.
    const consumed: StoredApprovalGrant = { ...grant, usedAt: toIso(this.now()) }
    this.grants.set(tokenHash, consumed)
    this.persist()
    return { ok: true, grant: consumed }
  }

  /**
   * Revoke an outstanding token without consuming its parameter budget.
   * @param token - bearer token to revoke.
   * @returns true when an active grant was revoked.
   */
  revoke(token: string): boolean {
    const tokenHash = sha256Hex(token)
    const grant = this.grants.get(tokenHash)
    if (grant === undefined || grant.revokedAt !== undefined) return false
    this.grants.set(tokenHash, { ...grant, revokedAt: toIso(this.now()) })
    this.persist()
    return true
  }

  /**
   * List outstanding (unused, unrevoked, unexpired) grants for UI inspection.
   * @returns copies of active grant records (contains token hash only, never bearer token).
   */
  listActive(): StoredApprovalGrant[] {
    const nowMs = this.now()
    return [...this.grants.values()]
      .filter(grant => grant.usedAt === undefined && grant.revokedAt === undefined && grant.expiresAtMs > nowMs)
      .map(grant => ({ ...grant }))
  }

  private load(): void {
    if (this.filePath === undefined || !existsSync(this.filePath)) return
    try {
      const raw: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'))
      if (!isRecord(raw) || !Array.isArray(raw['grants'])) return
      for (const item of raw['grants']) {
        if (!isRecord(item) || typeof item['tokenHash'] !== 'string' || typeof item['digest'] !== 'string') continue
        const grant: StoredApprovalGrant = {
          tokenHash: item['tokenHash'],
          digest: item['digest'],
          paramsHash: typeof item['paramsHash'] === 'string' ? item['paramsHash'] : '',
          cwdRealpath: typeof item['cwdRealpath'] === 'string' ? item['cwdRealpath'] : '',
          policyVersion: typeof item['policyVersion'] === 'string' ? item['policyVersion'] : '',
          sessionId: typeof item['sessionId'] === 'string' ? item['sessionId'] : '',
          invocationId: typeof item['invocationId'] === 'string' ? item['invocationId'] : '',
          leaseId: typeof item['leaseId'] === 'string' ? item['leaseId'] : undefined,
          issuedAt: typeof item['issuedAt'] === 'string' ? item['issuedAt'] : toIso(this.now()),
          expiresAtMs: typeof item['expiresAtMs'] === 'number' ? item['expiresAtMs'] : 0,
          usedAt: typeof item['usedAt'] === 'string' ? item['usedAt'] : undefined,
          revokedAt: typeof item['revokedAt'] === 'string' ? item['revokedAt'] : undefined,
        }
        this.grants.set(grant.tokenHash, grant)
      }
    } catch (_error) {
      // Unreadable approval store fails closed: no grants are trusted.
      this.grants.clear()
    }
  }

  private persist(): void {
    if (this.filePath === undefined) return
    mkdirSync(dirname(this.filePath), { recursive: true })
    const temp = `${this.filePath}.${String(process.pid)}.tmp`
    writeFileSync(temp, JSON.stringify({ grants: [...this.grants.values()] }, null, 2), 'utf8')
    renameSync(temp, this.filePath)
  }
}
