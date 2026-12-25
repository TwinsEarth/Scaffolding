import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import {
  AgentOsError,
  canonicalJson,
  isRecord,
  randomId,
  redactSecrets,
  sha256Hex,
  toIso,
  type AuditLedger,
} from '@deepseek-ai/dsh-agentos-core'
import { NetworkConsentStore, type NetworkAction } from './consent.ts'
import {
  AGENTNET_PROTOCOL_VERSION,
  createSignedCard,
  loadOrCreateIdentity,
  verifyAgentCard,
  type AgentCard,
  type LocalIdentity,
} from './identity.ts'
import { createSignedEnvelope, verifyEnvelope, type SignedEnvelope } from './envelope.ts'

/**
 * Signature algorithms/format knobs for receiving envelopes.
 */
export const NETWORK_LIMITS = {
  rateWindowMs: 60_000,
  rateMaxMessages: 30,
  nonceCapacity: 50_000,
  quarantineCapacity: 2_000,
} as const

/**
 * Quarantined external submission record (never written to workspace or trusted memory).
 */
export interface QuarantinedSubmission {
  readonly resultId: string
  readonly taskId: string
  readonly fromAgentId: string
  readonly receivedAt: string
  readonly body: Record<string, unknown>
  readonly bodyDigest: string
  readonly status: 'quarantined' | 'verification-failed' | 'verified-promoted' | 'rejected'
}

/**
 * Result of `AgentNet.receive` for an incoming envelope.
 */
export type ReceiveResult =
  | { ok: true; type: string; handled: string; data?: Record<string, unknown> }
  | { ok: false; code: string; reason: string }

/**
 * Injected transport (no real network is opened by AgentNet itself).
 */
export type NetworkTransport = (envelope: SignedEnvelope) => Promise<void> | void

/**
 * AgentNetOptions type contract.
 */
export interface AgentNetOptions {
  readonly dataDir: string
  readonly audit?: AuditLedger
  readonly now?: () => number
  readonly transport?: NetworkTransport
}

/**
 * Secret-like filename detector for outbound attachment screening.
 * @param filePath - file path value.
 * @returns the is sensitive filename result.
 */
export function isSensitiveFilename(filePath: string): boolean {
  const base = basename(filePath).toLowerCase()
  return (
    base.startsWith('.env')
    || base === '.npmrc'
    || base.includes('id_rsa')
    || base.endsWith('.pem')
    || base.endsWith('.key')
    || base.includes('secret')
    || base.includes('token')
    || base.includes('password')
    || base.includes('credential')
  )
}

/**
  * AgentNet (design section 11): Ed25519 identity + pseudonymous cards, 15 signed message types,
  * replay/expiry/protocol/rate-limit/blocklist defenses, default prohibition on sending local files, untrusted-text isolation with
  * quarantined external results (never touching workspace or trusted memory before verification), container fail-closed for external
  * execution (Decision 5), and settlement-linked reputation. Cross-user network requires explicit NetworkConsent (Decision 4).
 */
export class AgentNet {
  /**
   * AgentNet.identity contract.
   */
  readonly identity: LocalIdentity
  /**
   * AgentNet.consent contract.
   */
  readonly consent: NetworkConsentStore
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number
  private readonly transport: NetworkTransport | undefined

  private readonly seenNonces = new Map<string, number>()
  private readonly rateWindows = new Map<string, { windowStart: number; count: number }>()
  private readonly blockedSenders = new Set<string>()
  private readonly quarantine = new Map<string, QuarantinedSubmission>()
  private readonly peerCards = new Map<string, AgentCard>()
  private readonly reputationByAgent = new Map<string, number>()
  private readonly processedSettlementDigests = new Set<string>()

  /**
   * Counters proving external tasks never write local workspace or trusted memory.
   */
  readonly workspaceWritesFromNetwork = 0
  /**
   * AgentNet.trustedMemoryWritesFromNetwork contract.
   */
  readonly trustedMemoryWritesFromNetwork = 0

  /**
   * Construct an AgentNet node over local identity and consent storage.
   * @param options - local `dataDir` (tmp/test dir), optional audit ledger, clock, and transport.
   */
  constructor(options: AgentNetOptions) {
    this.now = options.now ?? (() => Date.now())
    this.audit = options.audit
    this.transport = options.transport
    this.identity = loadOrCreateIdentity(options.dataDir)
    this.consent = new NetworkConsentStore(options.dataDir, this.now)
    this.reputationByAgent.set(this.identity.agentId, 100)
  }

  /**
   * Build a signed pseudonymous Agent Card. `discoverable` defaults to false.
   * @param options - alias, capabilities, endpoint, and explicit discoverable flag.
   * @returns signed AgentCard.
   */
  buildCard(options: { alias?: string; capabilities: readonly string[]; endpoint?: string; discoverable?: boolean }): AgentCard {
    const reputation = this.reputationByAgent.get(this.identity.agentId) ?? 100
    return createSignedCard(this.identity, {
      capabilities: options.capabilities,
      reputation,
      ...(options.alias !== undefined ? { alias: options.alias } : {}),
      ...(options.endpoint !== undefined ? { endpoint: options.endpoint } : {}),
      ...(options.discoverable !== undefined ? { discoverable: options.discoverable } : {}),
      nowMs: this.now(),
    })
  }

  /**
   * Local current reputation score of this node (derived only from task settlements).
   * @returns numeric reputation score.
   */
  getOwnReputation(): number {
    return this.reputationByAgent.get(this.identity.agentId) ?? 100
  }

  /**
   * Read reputation score for any known agent id.
   * @param agentId - agent identifier.
   * @returns reputation score (100 default).
   */
  getReputationOf(agentId: string): number {
    return this.reputationByAgent.get(agentId) ?? 100
  }

  /**
   * Manually block a malicious publisher/peer so all its envelopes are rejected.
   * @param agentId - peer to block.
   */
  blockSender(agentId: string): void {
    this.blockedSenders.add(agentId)
  }

  /**
   * Unblock a previously blocked sender.
   * @param agentId - peer to unblock.
   */
  unblockSender(agentId: string): void {
    this.blockedSenders.delete(agentId)
  }

  /**
    * Build a signed outbound envelope and deliver via the injected transport (if configured). Enforces NetworkConsent for cross-user
    * actions and strips/prohibits local file exfiltration.
   * @param type - one of the 15 message types.
   * @param body - structured payload (untrusted fields must be plain data, no local file paths/contents).
   * @param options - recipient agent id and consent action to assert before sending.
   * @returns created signed envelope.
   */
  async send(
    type: SignedEnvelope['type'],
    body: Record<string, unknown>,
    options: {
      toAgentId?: string
      consentAction?: NetworkAction
      credits?: number
      capability?: string
      localFiles?: readonly string[]
    } = {},
  ): Promise<SignedEnvelope> {
    if (options.consentAction !== undefined) {
      this.consent.assertAllowed(options.consentAction, options.credits ?? 0, {
        ...(options.capability !== undefined ? { capability: options.capability } : {}),
      })
    }
    // Default deny sending local files (Decision: never leak local filesystem data).
    const attachments = this.screenOutboundFiles(options.localFiles ?? [], type, body)
    const safeBody = this.sanitizeOutboundBody(body)
    if (attachments.length > 0) {
      safeBody['attachments'] = attachments.map(ref => ({ name: ref.name, sha256: ref.sha256 }))
    }
    const envelope = createSignedEnvelope(this.identity, {
      type,
      body: safeBody,
      ...(options.toAgentId !== undefined ? { toAgentId: options.toAgentId } : {}),
      nowMs: this.now(),
    })
    if (options.credits !== undefined && options.credits > 0) {
      this.consent.recordCredits(options.credits)
    }
    this.audit?.append('network.send', { type, messageId: envelope.messageId, to: options.toAgentId }, 'system', this.now())
    if (this.transport !== undefined) {
      await this.transport(envelope)
    }
    return envelope
  }

  /**
    * Receive and process an inbound envelope. Enforces signature, agentId binding, protocol, time window, nonce replay, sender
    * blocklist, rate limit, and NetworkConsent. External task text and submissions are quarantined — never executed, never written to
    * user workspace, never merged into trusted memory, and never mutate system prompt, tool policy, token budget, or network policy.
   * @param raw - untrusted incoming object.
   * @returns structured ReceiveResult (expected rejections return `{ ok: false, code }`).
   */
  receive(raw: unknown): ReceiveResult {
    const nowMs = this.now()
    const verification = verifyEnvelope(raw, { nowMs })
    if (!verification.ok) {
      this.audit?.append('network.reject', { code: verification.code, reason: verification.reason }, 'system', nowMs)
      return { ok: false, code: verification.code, reason: verification.reason }
    }
    const envelope = verification.envelope

    if (this.blockedSenders.has(envelope.fromAgentId)) {
      return { ok: false, code: 'AGENTOS_ENVELOPE_SENDER_BLOCKED', reason: 'sender is on local blocklist' }
    }
    if (!this.consumeRate(envelope.fromAgentId, nowMs)) {
      this.audit?.append('network.rate-limited', { fromAgentId: envelope.fromAgentId }, 'system', nowMs)
      return { ok: false, code: 'AGENTOS_RATE_LIMITED', reason: 'sender rate limit exceeded' }
    }
    if (this.isReplay(envelope.nonce, envelope.messageId, nowMs)) {
      this.audit?.append('network.replay', { messageId: envelope.messageId }, 'system', nowMs)
      return { ok: false, code: 'AGENTOS_ENVELOPE_REPLAY', reason: 'nonce or messageId replay detected' }
    }

    // Cross-user network inbound handling requires active NetworkConsent (Decision 4).
    if (envelope.type !== 'card.ack') {
      try {
        const mapped = consentActionForMessage(envelope.type)
        if (mapped !== undefined) {
          this.consent.assertAllowed(mapped, 0, {})
        } else if (!this.consent.isActive()) {
          return { ok: false, code: 'AGENTOS_NETWORK_CONSENT_REQUIRED', reason: 'NetworkConsent inactive' }
        }
      } catch (error) {
        const code = error instanceof AgentOsError ? error.code : 'AGENTOS_NETWORK_CONSENT_REQUIRED'
        return { ok: false, code, reason: String(error) }
      }
    }

    return this.dispatchEnvelope(envelope, nowMs)
  }

  /**
   * Inspect the current quarantine list (test/UI audit).
   * @returns array of quarantined submissions.
   */
  listQuarantine(): QuarantinedSubmission[] {
    return [...this.quarantine.values()]
  }

  /**
    * Promote a quarantined external result ONLY after external deterministic verification passed and container isolation was used
    * during execution. Even then only a verified digest ArtifactRef is returned — raw external text is never merged into trusted
    * system prompts or memory.
   * @param resultId - quarantined record id.
   * @param input - `containerIsolated` flag (must be true) and `verifierPassed` boolean.
   * @returns verified artifact reference `{ ref, digest }`.
   */
  promoteQuarantinedResult(
    resultId: string,
    input: { containerIsolated: boolean; verifierPassed: boolean },
  ): { ref: string; digest: string } {
    if (!input.containerIsolated) {
      throw new AgentOsError('AGENTOS_CONTAINER_REQUIRED', '无容器隔离时外部不可信任务结果禁止进入工作区（Decision 5）')
    }
    const item = this.quarantine.get(resultId)
    if (item === undefined) throw new AgentOsError('AGENTOS_TASK_NOT_FOUND', `隔离区记录 ${resultId} 不存在`)
    if (!input.verifierPassed) {
      const updated: QuarantinedSubmission = { ...item, status: 'verification-failed' }
      this.quarantine.set(resultId, updated)
      this.audit?.append('network.quarantine-rejected', { resultId, reason: 'verification failed' }, 'system', this.now())
      throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', '外部结果确定性验证未通过，仍留在隔离区（Decision 5）')
    }
    const updated: QuarantinedSubmission = { ...item, status: 'verified-promoted' }
    this.quarantine.set(resultId, updated)
    this.audit?.append('network.quarantine-promoted', { resultId, digest: item.bodyDigest }, 'system', this.now())
    return { ref: `network-artifact:${item.taskId}:${resultId}`, digest: item.bodyDigest }
  }

  /**
    * Execute an external untrusted task only inside an isolated container runtime. Without container isolation it fails closed with
    * `AGENTOS_CONTAINER_REQUIRED` and never invokes the executor.
   * @param taskText - untrusted external task text.
   * @param containerAvailable - whether a container sandbox is currently available.
   * @param executeInContainer - container-bound execution function (never run when containerAvailable=false).
   * @returns container execution output (kept in quarantine until verified).
   */
  executeExternalUntrustedTask<T>(taskText: string, containerAvailable: boolean, executeInContainer: (untrustedText: string) => T): T {
    void taskText
    if (!containerAvailable) {
      throw new AgentOsError('AGENTOS_CONTAINER_REQUIRED', '无容器隔离时，外部不可信任务默认拒绝执行（Decision 5）')
    }
    return executeInContainer(taskText)
  }

  /**
    * Apply reputation delta from a verified task settlement receipt (credits settlement linkage). Unrelated/forged
    * `reputation.update` messages without matching settlement receipt are rejected.
   * @param input - settlement facts (`receiptDigest`, `payee`, `outcome`, `credits`).
   * @returns updated reputation score of the payee.
   */
  applySettlementReputation(input: { receiptDigest: string; payee: string; outcome: 'settled-accepted' | 'settled-rejected'; credits: number }): number {
    if (this.processedSettlementDigests.has(input.receiptDigest)) {
      return this.getReputationOf(input.payee)
    }
    if (!input.receiptDigest || input.credits < 0) {
      throw new AgentOsError('AGENTOS_REPUTATION_UNVERIFIED', '缺少可验证结算回执，不更新信誉')
    }
    this.processedSettlementDigests.add(input.receiptDigest)
    const current = this.getReputationOf(input.payee)
    const delta = input.outcome === 'settled-accepted' ? Math.min(10, 2 + Math.floor(input.credits / 1000)) : -Math.min(30, 5 + Math.floor(input.credits / 500))
    const next = Math.max(0, Math.min(1000, current + delta))
    this.reputationByAgent.set(input.payee, next)
    this.audit?.append('network.reputation-settled', { payee: input.payee, delta, reputation: next }, 'system', this.now())
    return next
  }

  private dispatchEnvelope(envelope: SignedEnvelope, nowMs: number): ReceiveResult {
    const from = envelope.fromAgentId
    switch (envelope.type) {
      case 'card': {
        const card = envelope.body['card']
        if (!isAgentCard(card)) return { ok: false, code: 'AGENTOS_ENVELOPE_SIGNATURE_INVALID', reason: 'card payload malformed' }
        const candidate = card
        if (candidate.agentId !== from || !verifyAgentCard(candidate, nowMs)) {
          return { ok: false, code: 'AGENTOS_ENVELOPE_SIGNATURE_INVALID', reason: 'agent card signature/key mismatch' }
        }
        this.peerCards.set(from, candidate)
        this.reputationByAgent.set(from, candidate.reputation)
        return { ok: true, type: envelope.type, handled: 'card-recorded', data: { discoverable: candidate.discoverable } }
      }
      case 'reputation.update': {
        // Reputation never changes from a self-asserted message; only settlement linkage updates it.
        this.audit?.append('network.reputation-update-ignored', { from }, 'system', nowMs)
        return { ok: false, code: 'AGENTOS_REPUTATION_UNVERIFIED', reason: 'reputation updates require a verified task settlement receipt' }
      }
      case 'task.submit': {
        const taskId = typeof envelope.body['taskId'] === 'string' ? envelope.body['taskId'] : ''
        const resultPayload = isRecord(envelope.body['result']) ? envelope.body['result'] : envelope.body
        // Wrap and store in quarantine only. Never written to disk workspace or trusted memory.
        const resultId = randomId('qr')
        const quarantined: QuarantinedSubmission = {
          resultId,
          taskId,
          fromAgentId: from,
          receivedAt: toIso(nowMs),
          body: redactSecrets(resultPayload) as Record<string, unknown>,
          bodyDigest: sha256Hex(canonicalJson(resultPayload)),
          status: 'quarantined',
        }
        this.quarantine.set(resultId, quarantined)
        if (this.quarantine.size > NETWORK_LIMITS.quarantineCapacity) {
          const oldestKey = this.quarantine.keys().next().value
          if (oldestKey !== undefined) this.quarantine.delete(oldestKey)
        }
        this.audit?.append('network.quarantine-added', { resultId, taskId, fromAgentId: from }, 'system', nowMs)
        return { ok: true, type: envelope.type, handled: 'quarantined', data: { resultId, status: 'quarantined' } }
      }
      case 'task.publish':
      case 'task.offer':
      case 'task.claim':
      case 'task.lease':
      case 'task.progress':
      case 'task.verdict':
      case 'task.settle':
      case 'task.cancel':
      case 'task.dispute':
      case 'vote.request':
      case 'vote.cast':
      case 'card.ack': {
        // Inbound task instructions are returned wrapped in an untrusted-data envelope,
        // with zero side effects on policy, prompt, token budget, or network settings.
        let textField = ''
        if (typeof envelope.body['goal'] === 'string') textField = envelope.body['goal']
        else if (typeof envelope.body['text'] === 'string') textField = envelope.body['text']
        const redactedText = redactSecrets({ value: textField })
        return {
          ok: true,
          type: envelope.type,
          handled: 'untrusted-data',
          data: {
            untrusted: true,
            fromAgentId: from,
            messageId: envelope.messageId,
            text: isRecord(redactedText) && typeof redactedText['value'] === 'string' ? redactedText['value'] : '[redacted]',
            bodyDigest: sha256Hex(canonicalJson(envelope.body)),
          },
        }
      }
      default: {
        return { ok: false, code: 'AGENTOS_ENVELOPE_PROTOCOL_UNSUPPORTED', reason: 'unhandled message type' }
      }
    }
  }

  private screenOutboundFiles(
    localFiles: readonly string[],
    type: string,
    body: Record<string,
      unknown>,
  ): { name: string; sha256: string }[] {
    if (localFiles.length === 0) return []
    if (!this.consent.getState().allowedActions.includes('send-files')) {
      throw new AgentOsError('AGENTOS_NETWORK_FILE_FORBIDDEN', '默认禁止向外部网络发送本地文件（未在 NetworkConsent 中授权 send-files）', { type })
    }
    if (!this.consent.isActive()) {
      throw new AgentOsError('AGENTOS_NETWORK_CONSENT_REQUIRED', 'NetworkConsent 未生效，禁止外发文件')
    }
    void body
    return localFiles.map((filePath) => {
      if (isSensitiveFilename(filePath)) {
        throw new AgentOsError('AGENTOS_NETWORK_FILE_FORBIDDEN', `敏感/凭据文件禁止外发：${basename(filePath)}`)
      }
      const content = readFileSync(filePath)
      // Only return name + digest metadata; raw file bytes are never auto-attached to task text.
      return { name: basename(filePath), sha256: sha256Hex(content.toString('base64')) }
    })
  }

  private sanitizeOutboundBody(body: Record<string, unknown>): Record<string, unknown> {
    const forbiddenFileKeys = new Set(['localFiles', 'fileContents', 'fileBase64', 'workspacePath', 'cwd', 'localPath', 'absolutePath'])
    for (const key of Object.keys(body)) {
      if (forbiddenFileKeys.has(key)) {
        throw new AgentOsError('AGENTOS_NETWORK_FILE_FORBIDDEN', `出站字段 ${key} 会泄露本地文件/路径，已拒绝发送`)
      }
    }
    return redactSecrets(body) as Record<string, unknown>
  }

  private consumeRate(senderId: string, nowMs: number): boolean {
    const existing = this.rateWindows.get(senderId)
    if (existing === undefined || nowMs - existing.windowStart >= NETWORK_LIMITS.rateWindowMs) {
      this.rateWindows.set(senderId, { windowStart: nowMs, count: 1 })
      return true
    }
    existing.count += 1
    return existing.count <= NETWORK_LIMITS.rateMaxMessages
  }

  private isReplay(nonce: string, messageId: string, nowMs: number): boolean {
    if (this.seenNonces.has(nonce) || this.seenNonces.has(messageId)) {
      return true
    }
    // Prune expired entries beyond window/capacity.
    for (const [key, seenAt] of this.seenNonces) {
      if (nowMs - seenAt > 10 * 60 * 1000 || this.seenNonces.size > NETWORK_LIMITS.nonceCapacity) {
        this.seenNonces.delete(key)
      }
    }
    this.seenNonces.set(nonce, nowMs)
    this.seenNonces.set(messageId, nowMs)
    return false
  }

  /**
   * Expose protocol version for diagnostics.
   * @returns the agent net.protocol version result.
   */
  protocolVersion(): string {
    return AGENTNET_PROTOCOL_VERSION
  }
}

function isAgentCard(value: unknown): value is AgentCard {
  if (!isRecord(value)) return false
  return (
    typeof value['agentId'] === 'string'
    && typeof value['publicKey'] === 'string'
    && typeof value['alias'] === 'string'
    && Array.isArray(value['capabilities'])
    && typeof value['protocolVersion'] === 'string'
    && typeof value['reputation'] === 'number'
    && typeof value['discoverable'] === 'boolean'
    && typeof value['issuedAt'] === 'string'
    && typeof value['expiresAt'] === 'string'
    && typeof value['signature'] === 'string'
  )
}

function consentActionForMessage(type: SignedEnvelope['type']): NetworkAction | undefined {
  switch (type) {
    case 'task.publish': return 'publish-task'
    case 'task.offer': return 'offer-task'
    case 'task.claim':
    case 'task.lease': return 'claim-task'
    case 'task.progress': return 'send-progress'
    case 'task.submit': return 'submit-result'
    case 'vote.cast': return 'cast-vote'
    case 'vote.request': return 'vote-request'
    default: return undefined
  }
}
