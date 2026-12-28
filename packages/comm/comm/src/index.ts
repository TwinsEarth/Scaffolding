/**
 * Scaffold Main Communication Layer (MCL) — Cordis service entry.
 *
 * Mounting this plugin provides `ctx.comm`, which owns:
 * - an in-process {@link CommHub} for direct lead <-> subagent and
 *   subagent <-> subagent envelopes (protocol `scaffold.comm/1`);
 * - an {@link ExternalGateway} exposing a bounded, tier-graded SDK surface;
 * - the default external catalog (`comm.ping`, `comm.peers.list`,
 *   `comm.audit.tail`, `comm.inbox.read`, `comm.message.send`);
 * - a shared SHA-256 hash-chained {@link AuditLog};
 * - a real subprocess Rattle/AnTT/x86-model provider registered as
 *   `rattle_contract` / `rattle_compile` / `antt_check` / `x86_model_check` /
 *   `rattle_prove` tools, plus `tools/*` and `agent/*` verification gates;
 * - runtime bridges from `subagent/start`/`subagent/end` and `agent/disposed`
 *   to comm peers, with `comm_send` routed through the real DSH messaging
 *   surface (`ctx.subagents.sendMessage` / `agent.steer`).
 *
 * @module @deepseek-ai/dsh-comm
 */
/* oxlint-disable typescript/no-explicit-any -- Cordis host hooks are untyped at this boundary. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- Cordis hook payloads are runtime-guarded. */
/* oxlint-disable typescript/no-unsafe-return -- Cordis hook callbacks preserve host return values. */
/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-call -- Cordis runtime services are dynamically typed. */
/* oxlint-disable typescript/no-base-to-string, typescript/no-unnecessary-condition -- external hook values are normalized defensively. */
import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import { AuditLog, sha256Hex, verifyAuditChain, type AuditLogEntry } from './audit.ts'
import { COMM_ERROR_CODES, CommError } from './errors.ts'
import {
  ExternalGateway,
  bindCommMethods,
  type ExternalMethodDescriptor,
  type ExternalMethodSpec,
  type ExternalPrincipal,
} from './external.ts'
import {
  CommHub,
  type CommRequestOptions,
  type CommResponseInput,
} from './hub.ts'
import { isBodyType, isPlainObject } from './protocol.ts'
import {
  evaluateProofGate,
  hashProofBundle,
  PROOF_VIOLATIONS,
  type ProofGateResult,
  type ProofGateViolation,
  type RattleProofBundle,
} from './proof-gate.ts'
import {
  RattleVerifier,
  type RattleAnttRequest,
  type RattleAnttResult,
  type RattleCompileRequest,
  type RattleCompileResult,
  type RattleConfig,
  type RattleObligationInput,
  type RattleProveRequest,
  type RattleProveResult,
  type RattleX86Request,
  type RattleX86Result,
} from './rattle.ts'
import {
  COMM_LAYER_TOOL_NAMES,
  PROOF_GATED_TOOL_NAMES,
  createCommTools,
  toolFailureText,
} from './rattle-tools.ts'
import type {
  CommBody,
  CommDeliveryReceipt,
  CommEnvelope,
  CommEnvelopeInput,
  CommJsonValue,
  CommPeer,
  CommPeerInput,
  CommPeerRef,
  CommPolicy,
} from './types.ts'

export type * from './types.ts'
export type * from './errors.ts'
export type * from './audit.ts'
export type * from './protocol.ts'
export type * from './hub.ts'
export type * from './external.ts'
export type * from './proof-gate.ts'
export type * from './rattle.ts'
export * from './rattle-gate.ts'
export type * from './rattle-tools.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    comm: CommService
  }
}

/** Configuration for the comm plugin. */
export interface CommConfig {
  /** Overrides merged over {@link DEFAULT_COMM_POLICY}. */
  policy?: Partial<CommPolicy>
  /** Per-principal external calls allowed per minute (default 120). */
  externalMaxCallsPerMinute?: number
  /** Set to false to skip the default bounded catalog and register your own. */
  enableDefaultExternalCatalog?: boolean
  /** Rattle / AnTT / x86-model provider configuration. Missing binaries fail closed. */
  rattle?: RattleConfig
  /** Set to false to skip `ctx.tools` registration of Rattle/comm tools (default true). */
  enableRattleTools?: boolean
  /** Set to false to skip subagent/agent runtime bridge installation (default true). */
  enableSubagentBridge?: boolean
  /** Timeout for `subagents.sendMessage` calls made by the bridge (default 30000). */
  bridgeTimeoutMs?: number
  /** Maximum turn-stopping steer reminders per agent and contract (default 3). */
  maxVerificationRetries?: number
}

/** A Rattle mathematical contract registered by a lead or subagent. */
export interface RattleContractRecord {
  contractId: string
  statement: string
  obligations: RattleObligationInput[]
  /** Agent id that owns the contract scope (the caller or an explicit target). */
  agentId: string
  registeredAt: string
}

/** Input accepted by {@link CommService.registerContract}. */
export interface RattleContractInput {
  contractId: string
  statement: string
  obligations?: RattleObligationInput[]
  targetAgentId?: string
}

/** One recorded verification failure that keeps the proof gate red. */
export interface ProofFailureRecord {
  id: string
  at: string
  atMs: number
  agentId: string
  tool: string
  contractId?: string
  code: string
  summary: string
  violations: string[]
}

/** Request to evaluate a candidate promotion against the proof gate. */
export interface PromoteCandidateRequest {
  contractId: string
  bundle: RattleProofBundle
  /** When set, re-hashes the current source tree and rejects drifted candidates. */
  sourcePath?: string
  candidateId?: string
}

/** Output of the promotion gate evaluation. */
export interface PromoteCandidateResult {
  allowed: boolean
  contractId: string
  gate: ProofGateResult
  bundleHash?: string
  auditSeq: number
  violations: ProofGateViolation[]
}

/** Input accepted by {@link CommService.sendCommFromAgent}. */
export interface CommSendFromAgentInput {
  to: string
  type: string
  kind?: 'event' | 'request'
  channel?: string
  payload?: unknown
  ttlMs?: number
  timeoutMs?: number
  agentId: string
  signal?: AbortSignal
}

interface BridgeHandle {
  agent: unknown
  peerId: string
  sessionId: string
  rootAgentId: string
  origin: 'subagent' | 'lead'
}

const MAX_FAILURES_PER_AGENT = 8

function agentIdOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const id = (value as { id?: unknown }).id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

function peerIdForSession(sessionId: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(sessionId)) return sessionId
  return `s_${sha256Hex(sessionId).slice(0, 32)}`
}

function peerRefOf(peer: CommPeer): CommPeerRef {
  return {
    peerId: peer.peerId,
    treeId: peer.treeId,
    role: peer.role,
    depth: peer.depth,
    ...(peer.parentId === undefined ? {} : { parentId: peer.parentId }),
  }
}

function textMessage(text: string): { role: 'user'; content: Array<{ type: 'text'; text: string }>; source: { kind: 'user' } } {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

function createUserMessage(text: string): Record<string, unknown> {
  return { id: randomUUID(), ...textMessage(text) }
}

function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n…[truncated ${text.length - limit} chars]`
}

/** Cordis service exposing the Main Communication Layer. */
export class CommService extends Service {
  /** Internal direct-message hub. */
  readonly hub: CommHub
  /** External SDK capability gateway sharing the hub's audit chain. */
  readonly external: ExternalGateway
  /** Real subprocess-backed Rattle/AnTT/x86-model provider. */
  readonly rattle: RattleVerifier

  private readonly bridgeEnabled: boolean
  private readonly bridgeTimeoutMs: number
  private readonly maxVerificationRetries: number
  private bridgeDisposed = false
  private readonly agentPeers = new Map<string, BridgeHandle>()
  private readonly peerAgents = new Map<string, unknown>()
  private readonly sessionPeers = new Map<string, string>()
  private readonly peerUnsubscribers = new Map<string, () => void>()
  private readonly contracts = new Map<string, Map<string, RattleContractRecord>>()
  private readonly injectedContracts = new Map<string, Set<string>>()
  private readonly proofFailures = new Map<string, ProofFailureRecord[]>()
  private readonly steeredFailureIds = new Map<string, Set<string>>()
  private readonly steerCounts = new Map<string, number>()
  private readonly lastProofGate = new Map<string, ProofGateResult>()
  private readonly audit: AuditLog

  constructor(ctx: Context, config: CommConfig = {}) {
    super(ctx, 'comm')
    const policyInput = config.policy ?? {}
    if (!isPlainObject(policyInput)) {
      throw new CommError(COMM_ERROR_CODES.INVALID_CONFIG, 'comm policy must be an object')
    }
    this.audit = new AuditLog()
    this.hub = new CommHub({ policy: policyInput, audit: this.audit })
    this.external = new ExternalGateway({
      audit: this.audit,
      ...(config.externalMaxCallsPerMinute === undefined ? {} : { maxCallsPerMinute: config.externalMaxCallsPerMinute }),
    })
    if (config.enableDefaultExternalCatalog !== false) {
      bindCommMethods(this.external, this.hub)
    }
    this.rattle = new RattleVerifier(config.rattle ?? {}, {
      onAudit: (record) => { this.audit.append(record) },
    })
    this.bridgeEnabled = config.enableSubagentBridge !== false
    const bridgeTimeoutMs = config.bridgeTimeoutMs ?? 30_000
    if (!Number.isSafeInteger(bridgeTimeoutMs) || bridgeTimeoutMs < 1) {
      throw new CommError(COMM_ERROR_CODES.INVALID_CONFIG, 'bridgeTimeoutMs must be a positive safe integer')
    }
    this.bridgeTimeoutMs = bridgeTimeoutMs
    const maxRetries = config.maxVerificationRetries ?? 3
    if (!Number.isSafeInteger(maxRetries) || maxRetries < 1) {
      throw new CommError(COMM_ERROR_CODES.INVALID_CONFIG, 'maxVerificationRetries must be a positive safe integer')
    }
    this.maxVerificationRetries = maxRetries

    ctx.effect(() => () => {
      this.bridgeDisposed = true
      for (const unsubscribe of this.peerUnsubscribers.values()) {
        try { unsubscribe() } catch (_unsubscribeFailed) { /* hub disposal also clears handlers */ }
      }
      this.peerUnsubscribers.clear()
      this.agentPeers.clear()
      this.peerAgents.clear()
      this.sessionPeers.clear()
      this.hub.dispose()
    }, 'comm: hub disposal')

    this.installEventHooks(ctx)
    if (this.bridgeEnabled) this.installRuntimeBridge(ctx)
    if (config.enableRattleTools !== false) {
      ctx.inject(['tools'], (scope: Context) => {
        this.registerTools(scope)
      })
    }
  }

  /**
   * Register an agent peer with the internal hub.
   * @param input - Peer identity, role, and policy attributes to register.
   * @returns The registered peer descriptor.
   */
  registerPeer(input: CommPeerInput): CommPeer {
    return this.hub.registerPeer(input)
  }

  /**
   * Send one internal envelope.
   * @param input - Envelope sender, recipient, body, and delivery options.
   * @returns The delivery receipt for the routed envelope.
   */
  send(input: CommEnvelopeInput): CommDeliveryReceipt {
    return this.hub.send(input)
  }

  /**
   * Send one correlated request and await its response envelope.
   * @param fromPeerId - Peer identifier of the requester.
   * @param targetPeerId - Peer identifier of the responder.
   * @param body - Request body to deliver.
   * @param options - Correlation, channel, TTL, and timeout options.
   * @returns The correlated response envelope.
   */
  request(fromPeerId: string, targetPeerId: string, body: CommBody, options?: CommRequestOptions): Promise<CommEnvelope> {
    return this.hub.request(fromPeerId, targetPeerId, body, options)
  }

  /**
   * Respond to one received request envelope.
   * @param responderPeerId - Peer identifier sending the response.
   * @param requestEnvelope - Request envelope being answered.
   * @param response - Response body and result metadata.
   * @param options - Optional response envelope identifier.
   * @returns The delivery receipt for the response.
   */
  respond(
    responderPeerId: string,
    requestEnvelope: CommEnvelope,
    response: CommResponseInput,
    options?: { id?: string },
  ): CommDeliveryReceipt {
    return this.hub.respond(responderPeerId, requestEnvelope, response, options)
  }

  /**
   * Register one external SDK method.
   * @param spec - Method name, permission tier, scopes, and handler.
   * @returns The registered external method descriptor.
   */
  registerExternalMethod(spec: ExternalMethodSpec): ExternalMethodDescriptor {
    return this.external.registerMethod(spec)
  }

  /**
   * Invoke one external SDK method with tier/scope/session/rate enforcement.
   * @param principal - Calling principal with tier, scopes, and session identity.
   * @param methodName - Registered external method name.
   * @param params - JSON-compatible method parameters.
   * @returns The JSON-compatible method result.
   */
  invokeExternal(principal: ExternalPrincipal, methodName: string, params?: CommJsonValue): Promise<CommJsonValue> {
    return this.external.invoke(principal, methodName, params)
  }

  /**
   * Return every audit entry in append order.
   * @returns A copy of all audit log entries.
   */
  auditLog(): AuditLogEntry[] {
    return this.audit.all()
  }

  /**
   * Verify the shared hash chain end to end.
   * @returns True when every audit entry and link is valid.
   */
  verifyAuditChain(): boolean {
    return verifyAuditChain(this.audit.all())
  }

  /**
   * List registered comm peers (internal and external).
   * @returns All currently registered peer descriptors.
   */
  listPeers(): CommPeer[] {
    return this.hub.listPeers()
  }

  // ---------------------------------------------------------------------------
  // Rattle contract registry
  // ---------------------------------------------------------------------------

  /**
   * Register a mathematical contract for the calling Agent or an explicit
   * target agent. Contracts registered on a lead are inherited by its tree
   * during `agent/pre-step` injection.
   * @param callerAgentId - Agent registering the contract; default target when none is given.
   * @param input - Contract identity, statement, obligations, and optional target agent.
   * @returns The stored contract record.
   */
  registerContract(callerAgentId: string, input: RattleContractInput): RattleContractRecord {
    if (!isPlainObject(input)) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, 'contract must be an object')
    }
    const contractId = input.contractId
    const statement = input.statement
    if (typeof contractId !== 'string' || contractId.trim().length === 0) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, 'contractId must be a non-empty string')
    }
    if (typeof statement !== 'string' || statement.trim().length === 0) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, 'statement must be a non-empty string')
    }
    let obligations: RattleObligationInput[]
    if (input.obligations === undefined) {
      obligations = [{ id: contractId, statement }]
    } else {
      if (!Array.isArray(input.obligations) || input.obligations.length === 0) {
        throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, 'obligations must be a non-empty array when set')
      }
      const seen = new Set<string>()
      obligations = input.obligations.map((item) => {
        if (!isPlainObject(item) || typeof item.id !== 'string' || item.id.length === 0
          || typeof item.statement !== 'string' || item.statement.length === 0) {
          throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, 'each obligation needs non-empty id and statement')
        }
        if (seen.has(item.id)) {
          throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, `duplicate obligation id ${item.id}`)
        }
        seen.add(item.id)
        return { id: item.id, statement: item.statement }
      })
    }
    const targetAgentId = input.targetAgentId ?? callerAgentId
    if (typeof targetAgentId !== 'string' || targetAgentId.length === 0) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, 'targetAgentId must not be empty')
    }
    const record: RattleContractRecord = {
      contractId,
      statement,
      obligations,
      agentId: targetAgentId,
      registeredAt: new Date().toISOString(),
    }
    let bucket = this.contracts.get(targetAgentId)
    if (bucket === undefined) {
      bucket = new Map()
      this.contracts.set(targetAgentId, bucket)
    }
    bucket.set(contractId, record)
    // A newly registered contract must be injected even if an older one with the same id was seen.
    const injected = this.injectedContracts.get(targetAgentId)
    if (injected !== undefined) injected.delete(`${contractId}:${record.registeredAt}`)
    this.audit.append({
      type: 'comm.contract',
      outcome: 'registered',
      contractId,
      agentId: targetAgentId,
      obligations: obligations.length,
    })
    return { ...record, obligations: obligations.map(item => ({ ...item })) }
  }

  /**
   * Return contracts registered for one agent (exact scope only).
   * @param agentId - Agent identifier whose contracts to read.
   * @returns A copy of the contracts registered for the agent.
   */
  getContracts(agentId: string): RattleContractRecord[] {
    const bucket = this.contracts.get(agentId)
    return bucket === undefined ? [] : [...bucket.values()].map(item => ({ ...item, obligations: item.obligations.map(o => ({ ...o })) }))
  }

  /**
   * Remove every contract registered for one agent.
   * @param agentId - Agent identifier whose contracts to clear.
   * @returns The number of contracts removed.
   */
  clearContracts(agentId: string): number {
    const bucket = this.contracts.get(agentId)
    if (bucket === undefined) return 0
    const count = bucket.size
    this.contracts.delete(agentId)
    this.injectedContracts.delete(agentId)
    return count
  }

  /**
   * Proof failures currently keeping the gate red for one agent.
   * @param agentId - Agent identifier whose failures to read.
   * @returns A copy of the recorded proof failures.
   */
  getProofFailures(agentId: string): ProofFailureRecord[] {
    return [...(this.proofFailures.get(agentId) ?? [])]
  }

  /**
   * Most recent gate evaluation for one agent, if any.
   * @param agentId - Agent identifier whose last gate result to read.
   * @returns The last gate result, or undefined when none exists.
   */
  getLastProofGate(agentId: string): ProofGateResult | undefined {
    return this.lastProofGate.get(agentId)
  }

  /**
   * Clear recorded proof failures for one agent or one contract.
   * @param agentId - Agent identifier whose failures to clear.
   * @param contractId - Optional contract identifier to clear; omit to clear all.
   * @returns The number of failure records removed.
   */
  clearProofFailures(agentId: string, contractId?: string): number {
    const existing = this.proofFailures.get(agentId)
    if (existing === undefined) return 0
    const remaining = contractId === undefined
      ? []
      : existing.filter(item => item.contractId !== contractId)
    const removed = existing.length - remaining.length
    if (remaining.length === 0) this.proofFailures.delete(agentId)
    else this.proofFailures.set(agentId, remaining)
    if (contractId === undefined) {
      this.steeredFailureIds.delete(agentId)
      for (const key of [...this.steerCounts.keys()]) {
        if (key.startsWith(`${agentId}\u0000`)) this.steerCounts.delete(key)
      }
    }
    return removed
  }

  // ---------------------------------------------------------------------------
  // Rattle verification service wrappers
  // ---------------------------------------------------------------------------

  /**
   * Inspect Rattle toolchain readiness and the calling Agent's proof-gate state
   * without registering contracts or running a proof. Version probes fail
   * closed into `available: false` records instead of throwing.
   * @param agentId - Agent identifier whose contracts and proof failures are reported.
   * @returns Configuration summary, toolchain probes, contracts, failures, and last gate.
   */
  async rattleStatus(agentId: string = 'unknown'): Promise<Record<string, unknown>> {
    const specs = this.rattle.describeToolchain()
    const kinds = ['rattle', 'antt', 'x86Model'] as const
    const probeSignal = AbortSignal.timeout(5_000)
    const probeResults = await Promise.allSettled(
      kinds.map(kind => this.rattle.probeVersion(kind, probeSignal)),
    )
    const toolchain = kinds.map((kind, index) => {
      const spec = specs[kind]
      const outcome = probeResults[index]
      if (outcome === undefined) {
        return { kind, bin: spec.bin, available: false, error: `${kind} probe missing` }
      }
      if (outcome.status === 'fulfilled') {
        return { kind, bin: spec.bin, available: true, version: outcome.value }
      }
      const error = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
      return { kind, bin: spec.bin, available: false, error }
    })
    return {
      configured: this.rattle.environment !== undefined,
      environment: this.rattle.environment ?? null,
      requireX86Model: this.rattle.requireX86Model,
      toolchain,
      contracts: this.getContracts(agentId).map(contract => ({
        contractId: contract.contractId,
        statement: contract.statement,
        obligations: contract.obligations,
      })),
      proofFailures: this.getProofFailures(agentId),
      lastProofGate: this.getLastProofGate(agentId) ?? null,
    }
  }

  /**
   * Compile with the real Rattle toolchain and record failures when called directly.
   * @param request - Rattle compile request including contract and source inputs.
   * @param agentId - Agent identifier attributed with any recorded failure.
   * @param recordFailure - Whether to record failures in the gate failure state.
   * @returns The Rattle compile result.
   */
  async compileRattle(request: RattleCompileRequest, agentId: string = 'unknown', recordFailure: boolean = true): Promise<RattleCompileResult> {
    try {
      const result = await this.rattle.compile(request)
      if (recordFailure && result.status === 'failed') {
        this.recordFailure(agentId, {
          tool: 'rattle_compile',
          contractId: request.contractId,
          code: result.timedOut ? 'RATTLE_TIMEOUT' : 'RATTLE_COMPILE_FAILED',
          summary: truncate(result.output, 1200),
        })
      }
      return result
    } catch (error) {
      if (recordFailure) {
        this.recordFailure(agentId, {
          tool: 'rattle_compile',
          contractId: request.contractId,
          code: (error as { code?: string }).code ?? 'RATTLE_COMPILE_ERROR',
          summary: toolFailureText(error),
        })
      }
      throw error
    }
  }

  /**
   * Run `antt check` with the real AnTT assistant.
   * @param request - AnTT check request including the contract source.
   * @param agentId - Agent identifier attributed with any recorded failure.
   * @param recordFailure - Whether to record failures in the gate failure state.
   * @returns The AnTT check result.
   */
  async checkAntt(request: RattleAnttRequest, agentId: string = 'unknown', recordFailure: boolean = true): Promise<RattleAnttResult> {
    try {
      const result = await this.rattle.checkAntt(request)
      if (recordFailure && !result.ok) {
        this.recordFailure(agentId, {
          tool: 'antt_check',
          ...(request.contractId === undefined ? {} : { contractId: request.contractId }),
          code: result.timedOut ? 'RATTLE_TIMEOUT' : 'ANTT_CHECK_FAILED',
          summary: truncate(result.output, 1200),
        })
      }
      return result
    } catch (error) {
      if (recordFailure) {
        this.recordFailure(agentId, {
          tool: 'antt_check',
          ...(request.contractId === undefined ? {} : { contractId: request.contractId }),
          code: (error as { code?: string }).code ?? 'RATTLE_ANTT_ERROR',
          summary: toolFailureText(error),
        })
      }
      throw error
    }
  }

  /**
   * Run the real x86-model checker.
   * @param request - x86-model check request and command inputs.
   * @param agentId - Agent identifier attributed with any recorded failure.
   * @param recordFailure - Whether to record failures in the gate failure state.
   * @returns The x86-model check result.
   */
  async checkX86Model(request: RattleX86Request, agentId: string = 'unknown', recordFailure: boolean = true): Promise<RattleX86Result> {
    try {
      const result = await this.rattle.checkX86Model(request)
      if (recordFailure && !result.ok) {
        this.recordFailure(agentId, {
          tool: 'x86_model_check',
          code: result.timedOut ? 'RATTLE_TIMEOUT' : 'X86_MODEL_CHECK_FAILED',
          summary: truncate(result.output, 1200),
        })
      }
      return result
    } catch (error) {
      if (recordFailure) {
        this.recordFailure(agentId, {
          tool: 'x86_model_check',
          code: (error as { code?: string }).code ?? 'RATTLE_X86_ERROR',
          summary: toolFailureText(error),
        })
      }
      throw error
    }
  }

  /**
   * Run the full promotion proof pipeline and record pass/fail state. A red
   * result (allowed=false) is not thrown; callers must check `allowed`.
   * @param request - Full proof request including contract, bundle, and source inputs.
   * @param agentId - Agent identifier attributed with the gate result.
   * @param recordFailure - Whether to record rejected proofs as failures.
   * @returns The proof result including the gate decision.
   */
  async proveRattle(request: RattleProveRequest, agentId: string = 'unknown', recordFailure: boolean = true): Promise<RattleProveResult> {
    try {
      const result = await this.rattle.prove(request)
      this.lastProofGate.set(agentId, result.gate)
      if (recordFailure) {
        if (result.allowed) {
          this.clearProofFailures(agentId, request.contractId)
        } else {
          this.recordFailure(agentId, {
            tool: 'rattle_prove',
            contractId: request.contractId,
            code: 'RATTLE_PROOF_FAILED',
            summary: `proof gate rejected: ${result.gate.violations.map(item => item.code).join(', ') || 'unknown'}`,
            violations: result.gate.violations.map(item => item.code),
          })
        }
      }
      return result
    } catch (error) {
      if (recordFailure) {
        this.recordFailure(agentId, {
          tool: 'rattle_prove',
          contractId: request.contractId,
          code: (error as { code?: string }).code ?? 'RATTLE_PROVE_ERROR',
          summary: toolFailureText(error),
        })
      }
      throw error
    }
  }

  /**
   * Evaluate a promotion candidate (Fang write-proxy gate). Promotion is
   * allowed only when the proof bundle passes the gate, the configured worker
   * environment is declared, and (when `sourcePath` is given) the current
   * source tree still hashes to the bundle's `sourceHash`.
   * @param request - Promotion candidate, contract, proof bundle, and optional source path.
   * @returns The promotion gate decision, violations, bundle hash, and audit sequence.
   */
  promoteCandidate(request: PromoteCandidateRequest): PromoteCandidateResult {
    if (!isPlainObject(request)) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, 'promote request must be an object')
    }
    if (typeof request.contractId !== 'string' || request.contractId.length === 0) {
      throw new CommError(COMM_ERROR_CODES.RATTLE_INVALID_REQUEST, 'contractId must be a non-empty string')
    }
    const bundle: unknown = request.bundle
    const expectedEnvironment = this.rattle.environment
    const gate = evaluateProofGate(bundle, {
      requireX86Model: this.rattle.requireX86Model,
      ...(expectedEnvironment === undefined ? {} : { expectedEnvironment }),
    })
    const violations: ProofGateViolation[] = [...gate.violations]
    if (expectedEnvironment === undefined) {
      violations.push({
        code: PROOF_VIOLATIONS.ENVIRONMENT_MISMATCH,
        message: 'rattle.environment is not configured; promotion cannot verify worker assumptions',
      })
    }
    if (isPlainObject(bundle) && typeof bundle.contractId === 'string' && bundle.contractId !== request.contractId) {
      violations.push({
        code: PROOF_VIOLATIONS.INVALID_BUNDLE,
        message: `bundle contractId ${bundle.contractId} does not match promotion contractId ${request.contractId}`,
      })
    }
    if (request.sourcePath !== undefined && isPlainObject(bundle) && typeof bundle.sourceHash === 'string') {
      try {
        const currentPath = this.rattle.authorizePath(request.sourcePath, 'sourcePath')
        const currentHash = this.rattle.hashSourceTree(currentPath)
        if (currentHash !== bundle.sourceHash) {
          violations.push({
            code: PROOF_VIOLATIONS.SOURCE_HASH_INVALID,
            message: 'current source tree hash drifted from the proof bundle sourceHash',
          })
        }
      } catch (error) {
        violations.push({
          code: PROOF_VIOLATIONS.INVALID_BUNDLE,
          message: `cannot verify sourcePath: ${toolFailureText(error)}`,
        })
      }
    }
    const allowed = violations.length === 0
    let bundleHash: string | undefined
    try {
      if (isPlainObject(bundle)) bundleHash = hashProofBundle(bundle)
    } catch (_bundleHashFailed) {
      // Gate already reports malformed bundles; keep hash optional.
    }
    const finalGate: ProofGateResult = {
      allowed,
      violations,
      ...(bundleHash === undefined ? {} : { bundleHash }),
    }
    const entry = this.audit.append({
      type: 'comm.promotion.gate',
      outcome: allowed ? 'allowed' : 'denied',
      contractId: request.contractId,
      ...(request.candidateId === undefined ? {} : { candidateId: request.candidateId }),
      ...(bundleHash === undefined ? {} : { bundleHash }),
      violationCodes: violations.map(item => item.code),
    })
    return {
      allowed,
      contractId: request.contractId,
      gate: finalGate,
      ...(bundleHash === undefined ? {} : { bundleHash }),
      auditSeq: entry.seq,
      violations,
    }
  }

  // ---------------------------------------------------------------------------
  // Agent-to-Agent sending through the comm layer
  // ---------------------------------------------------------------------------

  /**
   * Send a comm envelope on behalf of a live agent id (used by `comm_send`).
   * @param input - Sender agent, recipient, body type, payload, and delivery options.
   * @returns Delivery details including envelope, correlation, and target identifiers.
   */
  async sendCommFromAgent(input: CommSendFromAgentInput): Promise<Record<string, unknown>> {
    const agent = this.lookupAgent(input.agentId)
    if (agent === undefined) {
      throw new CommError(COMM_ERROR_CODES.UNKNOWN_PEER, `no live agent ${input.agentId} for comm_send`)
    }
    const fromPeerId = this.ensureAgentPeer(agent)
    if (fromPeerId === undefined) {
      throw new CommError(COMM_ERROR_CODES.INVALID_PEER, `agent ${input.agentId} has no registered comm peer`)
    }
    if (!isBodyType(input.type)) {
      throw new CommError(COMM_ERROR_CODES.INVALID_ENVELOPE, 'body.type must match ^[a-z][a-z0-9._-]{0,63}$')
    }
    let targetPeerId = input.to
    if (this.hub.getPeer(targetPeerId) === undefined) {
      targetPeerId = this.sessionPeers.get(input.to) ?? input.to
    }
    if (this.hub.getPeer(targetPeerId) === undefined) {
      throw new CommError(COMM_ERROR_CODES.UNKNOWN_PEER, `unknown comm peer ${input.to}`)
    }
    const body: CommBody = {
      type: input.type,
      ...(input.payload === undefined ? {} : { payload: toJsonValue(input.payload) }),
    }
    const kind = input.kind ?? 'event'
    if (input.ttlMs !== undefined && (!Number.isSafeInteger(input.ttlMs) || input.ttlMs <= 0)) {
      throw new CommError(COMM_ERROR_CODES.INVALID_ENVELOPE, 'ttlMs must be a positive safe integer')
    }
    if (kind === 'request') {
      const options: CommRequestOptions = {
        ...(input.channel === undefined ? {} : { channel: input.channel }),
        ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      }
      const response = await this.hub.request(fromPeerId, targetPeerId, body, options)
      return {
        envelopeId: response.id,
        correlationId: response.correlationId ?? response.id,
        deliveredTo: [targetPeerId],
        response: {
          id: response.id,
          ...(response.body === undefined ? {} : { body: response.body }),
          ...(response.error === undefined ? {} : { error: response.error }),
        },
      }
    }
    const sender = this.hub.getPeer(fromPeerId)
    if (sender === undefined) throw new CommError(COMM_ERROR_CODES.UNKNOWN_PEER, `unknown peer ${fromPeerId}`)
    const receipt = this.hub.send({
      id: randomUUID(),
      kind: 'event',
      from: peerRefOf(sender),
      to: { kind: 'agent', peerId: targetPeerId },
      ...(input.channel === undefined ? {} : { channel: input.channel }),
      body,
      ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
    })
    return { envelopeId: receipt.envelope.id, deliveredTo: receipt.deliveredTo }
  }

  // ---------------------------------------------------------------------------
  // Tool registration and hooks
  // ---------------------------------------------------------------------------

  private registerTools(scope: Context): void {
    const rawScope: unknown = scope
    const tools = (rawScope as { tools?: { register(definition: unknown): () => void } }).tools
    if (tools === undefined || typeof tools.register !== 'function') return
    const disposers: Array<() => void> = []
    for (const definition of createCommTools(this)) {
      try {
        disposers.push(tools.register(definition))
      } catch (error) {
        this.audit.append({
          type: 'comm.tools.register',
          outcome: 'failed',
          tool: String((definition as { name?: unknown }).name ?? 'unknown'),
          message: toolFailureText(error),
        })
      }
    }
    const dispose = (): void => {
      for (const disposer of disposers) {
        try { disposer() } catch (_disposerFailed) { /* already disposed with scope */ }
      }
    }
    ;(rawScope as { effect?: (callback: () => () => void, label?: string) => void })
      .effect?.(() => dispose, 'comm: rattle tools')
  }

  private installEventHooks(ctx: Context): void {
    const rawCtx: unknown = ctx
    const bus = rawCtx as {
      on(event: string, listener: (...args: any[]) => any): () => boolean
    }
    bus.on('tools/pre-execute', async (exec: any, next: () => Promise<any>) => {
      const name = exec?.name
      if (typeof name !== 'string' || !(COMM_LAYER_TOOL_NAMES as readonly string[]).includes(name)) return next()
      if (name === 'rattle_compile' || name === 'antt_check' || name === 'x86_model_check' || name === 'rattle_prove') {
        const args = isPlainObject(exec?.arguments) ? exec.arguments : {}
        let keys: string[] = ['sourcePath', 'anttTargetPath', 'binaryPath']
        if (name === 'antt_check') keys = ['targetPath']
        else if (name === 'x86_model_check') keys = ['binaryPath']
        for (const key of keys) {
          const value = args[key]
          if (typeof value !== 'string') continue
          try {
            this.rattle.authorizePath(value, key)
          } catch (error) {
            const message = toolFailureText(error)
            this.audit.append({
              type: 'comm.policy.deny',
              tool: name,
              pathKey: key,
              code: (error as { code?: string }).code ?? 'RATTLE_PATH_DENIED',
            })
            return { kind: 'deny', reason: message }
          }
        }
      }
      return next()
    })
    bus.on('tools/post-execute', async (exec: any, result: any, next: () => Promise<any>) => {
      const decision = await next()
      const name = exec?.name
      if (typeof name !== 'string' || !PROOF_GATED_TOOL_NAMES.has(name) && !(name === 'rattle_compile' || name === 'antt_check' || name === 'x86_model_check')) {
        return decision
      }
      const agentId = agentIdOf(exec?.agent) ?? 'unknown'
      const args = isPlainObject(exec?.arguments) ? exec.arguments : {}
      const contractId = typeof args.contractId === 'string' ? args.contractId : undefined
      if (decision.kind === 'block') {
        this.recordFailure(agentId, {
          tool: name,
          ...(contractId === undefined ? {} : { contractId }),
          code: 'RATTLE_TOOL_BLOCKED',
          summary: 'downstream policy blocked the Rattle tool result',
        })
        return decision
      }
      if (result?.isError === true) {
        const message = typeof result?.error?.message === 'string' ? result.error.message : 'Rattle tool call failed'
        this.recordFailure(agentId, {
          tool: name,
          ...(contractId === undefined ? {} : { contractId }),
          code: 'RATTLE_TOOL_ERROR',
          summary: truncate(message, 1200),
        })
        return decision
      }
      const value = result?.isError === false ? result.value : undefined
      if (name === 'rattle_prove') {
        if (isPlainObject(value) && value.allowed === true) {
          this.clearProofFailures(agentId, contractId)
          if (isPlainObject(value.gate)) {
            const gateValue: unknown = value.gate
            this.lastProofGate.set(agentId, gateValue as ProofGateResult)
          }
          return decision
        }
        const codes = isPlainObject(value) && isPlainObject(value.gate) && Array.isArray(value.gate.violations)
          ? (value.gate.violations as Array<{ code?: unknown }>).map(item => String(item?.code ?? 'UNKNOWN'))
          : []
        const summary = `Rattle proof gate RED for contract ${contractId ?? 'unknown'}: ${codes.join(', ') || 'gate not allowed'}`
        this.recordFailure(agentId, {
          tool: name,
          ...(contractId === undefined ? {} : { contractId }),
          code: 'RATTLE_PROOF_FAILED',
          summary,
          violations: codes,
        })
        return {
          kind: 'block',
          feedback: [{
            type: 'text',
            text: `${summary}. Promotion is denied until rattle_prove returns allowed=true. Fix the source or proof and re-run.`,
          }],
        }
      }
      if (isPlainObject(value) && value.ok === false) {
        const status = typeof value.status === 'string' ? value.status : 'failed'
        const summary = `${name} failed with status ${status}`
        let failureCode = 'X86_MODEL_CHECK_FAILED'
        if (name === 'rattle_compile') failureCode = 'RATTLE_COMPILE_FAILED'
        else if (name === 'antt_check') failureCode = 'ANTT_CHECK_FAILED'
        this.recordFailure(agentId, {
          tool: name,
          ...(contractId === undefined ? {} : { contractId }),
          code: failureCode,
          summary,
        })
        return {
          kind: 'block',
          feedback: [{ type: 'text', text: `${summary}. The Rattle quality gate stays RED; fix and re-run before claiming completion.` }],
        }
      }
      return decision
    })
    bus.on('agent/pre-step', async (payload: any, next: () => Promise<any>) => {
      let decision: any
      try {
        decision = await next()
      } catch (error) {
        throw error
      }
      if (!isPlainObject(decision) || decision.kind !== 'enter') return decision
      const agentId = agentIdOf(payload?.agent)
      if (agentId === undefined) return decision
      try {
        const fresh = this.collectFreshContracts(agentId)
        if (fresh.length === 0) return decision
        const text = formatContractsMessage(fresh)
        const message = createUserMessage(text)
        const messages = Array.isArray(decision.messages) ? [...decision.messages, message] : [message]
        for (const contract of fresh) this.markContractInjected(agentId, contract)
        this.audit.append({
          type: 'comm.contract.inject',
          outcome: 'injected',
          agentId,
          contractIds: fresh.map(item => item.contractId),
        })
        return { ...decision, messages }
      } catch (error) {
        this.audit.append({
          type: 'comm.contract.inject',
          outcome: 'failed',
          agentId,
          message: toolFailureText(error),
        })
        return decision
      }
    })
    bus.on('agent/turn-stopping', (payload: any) => {
      try {
        const agent = payload?.agent
        const agentId = agentIdOf(agent)
        if (agentId === undefined) return
        const failures = this.proofFailures.get(agentId)
        if (failures === undefined || failures.length === 0) return
        const steered = this.steeredFailureIds.get(agentId) ?? new Set<string>()
        const unsteered = failures.filter(item => !steered.has(item.id))
        if (unsteered.length === 0) return
        const key = `${agentId}\u0000${unsteered[unsteered.length - 1]?.contractId ?? ''}`
        const count = this.steerCounts.get(key) ?? 0
        if (count >= this.maxVerificationRetries) return
        if (typeof agent?.steer !== 'function') return
        const text = formatFailureSteer(unsteered, count + 1, this.maxVerificationRetries)
        agent.steer(createUserMessage(text))
        for (const item of unsteered) steered.add(item.id)
        this.steeredFailureIds.set(agentId, steered)
        this.steerCounts.set(key, count + 1)
        this.audit.append({
          type: 'comm.gate.steer',
          outcome: 'steered',
          agentId,
          failures: unsteered.length,
          attempt: count + 1,
        })
      } catch (error) {
        this.audit.append({
          type: 'comm.gate.steer',
          outcome: 'failed',
          message: toolFailureText(error),
        })
      }
    })
  }

  private recordFailure(agentId: string, input: {
    tool: string
    contractId?: string
    code: string
    summary: string
    violations?: string[]
  }): ProofFailureRecord {
    const record: ProofFailureRecord = {
      id: randomUUID(),
      at: new Date().toISOString(),
      atMs: Date.now(),
      agentId,
      tool: input.tool,
      ...(input.contractId === undefined ? {} : { contractId: input.contractId }),
      code: input.code,
      summary: truncate(input.summary, 1500),
      violations: input.violations ?? [],
    }
    const existing = this.proofFailures.get(agentId) ?? []
    existing.push(record)
    if (existing.length > MAX_FAILURES_PER_AGENT) existing.splice(0, existing.length - MAX_FAILURES_PER_AGENT)
    this.proofFailures.set(agentId, existing)
    this.audit.append({
      type: 'comm.gate.failure',
      agentId,
      tool: record.tool,
      ...(record.contractId === undefined ? {} : { contractId: record.contractId }),
      code: record.code,
      violations: record.violations,
    })
    return record
  }

  // ---------------------------------------------------------------------------
  // Runtime bridge: DSH subagent lifecycle <-> comm peers, DSH messages <-> envelopes
  // ---------------------------------------------------------------------------

  private installRuntimeBridge(ctx: Context): void {
    const rawCtx: unknown = ctx
    const bus = rawCtx as {
      on(event: string, listener: (...args: any[]) => any): () => boolean
    }
    bus.on('subagent/start', (info: any) => {
      try {
        this.handleSubagentStart(info)
      } catch (error) {
        this.audit.append({
          type: 'comm.bridge',
          outcome: 'start-failed',
          sessionId: typeof info?.id === 'string' ? info.id : 'unknown',
          message: toolFailureText(error),
        })
      }
    })
    bus.on('subagent/end', (info: any) => {
      this.handleSubagentEnd(info)
    })
    bus.on('agent/disposed', (payload: any) => {
      const agentId = agentIdOf(payload?.agent)
      if (agentId !== undefined) this.releaseAgentPeer(agentId, 'disposed')
    })
  }

  private runtimeServices(): { agents?: any; subagents?: any } {
    const rawCtx: unknown = this.ctx
    const get = (rawCtx as { get?: (name: string) => any }).get
    if (typeof get !== 'function') return {}
    let agents: any
    let subagents: any
    try { agents = get.call(this.ctx, 'agents') } catch { agents = undefined }
    try { subagents = get.call(this.ctx, 'subagents') } catch { subagents = undefined }
    return { agents, subagents }
  }

  private lookupAgent(agentId: string): unknown {
    for (const handle of this.agentPeers.values()) {
      if (agentIdOf(handle.agent) === agentId) return handle.agent
    }
    const { agents } = this.runtimeServices()
    if (agents !== undefined && typeof agents.get === 'function') {
      let agent
      try { agent = agents.get(agentId) } catch (_registryReadFailed) { /* runtime registry unavailable; fall through to undefined */ }
      if (agent !== undefined) return agent
    }
    return undefined
  }

  private resolveRootAgent(agent: unknown): unknown {
    const { subagents } = this.runtimeServices()
    if (subagents !== undefined && typeof subagents.rootOf === 'function') {
      let root
      try { root = subagents.rootOf(agent) } catch (_rootLookupFailed) { /* Treat the agent as its own root. */ }
      if (root !== undefined) return root
    }
    return agent
  }

  private handleSubagentStart(info: any): void {
    if (this.bridgeDisposed) return
    const childId = info?.id
    const parentSessionId = info?.parentSessionId
    if (typeof childId !== 'string' || childId.length === 0) return
    const { agents, subagents } = this.runtimeServices()
    if (agents === undefined || typeof agents.get !== 'function') {
      this.audit.append({ type: 'comm.bridge', outcome: 'skipped-no-agents', sessionId: childId })
      return
    }
    const child = agents.get(childId)
    if (child === undefined) {
      this.audit.append({ type: 'comm.bridge', outcome: 'skipped-no-agent', sessionId: childId })
      return
    }
    let root: unknown
    if (subagents !== undefined && typeof subagents.rootOf === 'function') {
      try { root = subagents.rootOf(child) } catch { root = undefined }
    }
    const rootId = agentIdOf(root)
    if (rootId === undefined) {
      this.audit.append({ type: 'comm.bridge', outcome: 'skipped-no-root', sessionId: childId })
      return
    }
    this.ensurePeersForAgent(root as any)
    if (typeof parentSessionId === 'string' && parentSessionId !== rootId && !this.agentPeers.has(parentSessionId)) {
      this.audit.append({
        type: 'comm.bridge',
        outcome: 'skipped-parent-unregistered',
        sessionId: childId,
        parentSessionId,
      })
      return
    }
    const peerId = this.ensureAgentPeer(child, typeof parentSessionId === 'string' ? parentSessionId : undefined)
    this.audit.append({
      type: 'comm.bridge',
      outcome: peerId === undefined ? 'skipped' : 'registered',
      sessionId: childId,
      ...(peerId === undefined ? {} : { peerId }),
      rootAgentId: rootId,
    })
  }

  private handleSubagentEnd(info: any): void {
    const childId = info?.id
    if (typeof childId === 'string' && childId.length > 0) this.releaseAgentPeer(childId, 'subagent-end')
  }

  /** Ensure a root agent has a lead peer; returns the peer id. */
  private ensurePeersForAgent(agent: any): string | undefined {
    const agentId = agentIdOf(agent)
    if (agentId === undefined) return undefined
    const existing = this.agentPeers.get(agentId)
    if (existing !== undefined) return existing.peerId
    const root = this.resolveRootAgent(agent)
    const rootId = agentIdOf(root)
    if (rootId !== agentId) return undefined
    const peerId = peerIdForSession(agentId)
    if (this.sessionPeers.has(agentId)) return this.sessionPeers.get(agentId)
    const existingPeer = this.hub.getPeer(peerId)
    if (existingPeer === undefined) {
      this.hub.registerPeer({
        peerId,
        treeId: peerId,
        role: 'lead',
        name: safeName(agentId),
      })
    } else if (existingPeer.role !== 'lead' || existingPeer.treeId !== peerId) {
      this.audit.append({ type: 'comm.bridge', outcome: 'peer-id-conflict', agentId, peerId })
      return undefined
    }
    const unsubscribe = this.hub.onMessage(peerId, (envelope) => {
      this.deliverToAgent(peerId, envelope)
    })
    this.peerUnsubscribers.set(peerId, unsubscribe)
    this.peerAgents.set(peerId, agent)
    this.sessionPeers.set(agentId, peerId)
    const handle: BridgeHandle = { agent, peerId, sessionId: agentId, rootAgentId: agentId, origin: 'lead' }
    this.agentPeers.set(agentId, handle)
    this.audit.append({ type: 'comm.bridge', outcome: 'lead-registered', agentId, peerId })
    return peerId
  }

  /** Ensure one agent has a comm peer (lead or subagent). */
  private ensureAgentPeer(agent: any, parentSessionId?: string): string | undefined {
    const agentId = agentIdOf(agent)
    if (agentId === undefined) return undefined
    const existing = this.agentPeers.get(agentId)
    if (existing !== undefined) return existing.peerId
    const root = this.resolveRootAgent(agent)
    const rootId = agentIdOf(root)
    if (rootId === undefined) return undefined
    if (rootId === agentId) return this.ensurePeersForAgent(agent)
    const leadPeerId = this.ensurePeersForAgent(root)
    if (leadPeerId === undefined) return undefined
    const parentId = parentSessionId !== undefined && parentSessionId !== agentId
      ? this.sessionPeers.get(parentSessionId) ?? leadPeerId
      : this.sessionPeers.get(rootId) ?? leadPeerId
    if (parentId === undefined) return undefined
    const peerId = peerIdForSession(agentId)
    if (peerId === leadPeerId) {
      this.audit.append({ type: 'comm.bridge', outcome: 'peer-id-conflict', agentId, peerId })
      return undefined
    }
    const existingPeer = this.hub.getPeer(peerId)
    if (existingPeer === undefined) {
      this.hub.registerPeer({
        peerId,
        treeId: leadPeerId,
        role: 'subagent',
        parentId,
        name: safeName(agentId),
      })
    } else if (existingPeer.role !== 'subagent' || existingPeer.treeId !== leadPeerId) {
      this.audit.append({ type: 'comm.bridge', outcome: 'peer-id-conflict', agentId, peerId })
      return undefined
    }
    const unsubscribe = this.hub.onMessage(peerId, (envelope) => {
      this.deliverToAgent(peerId, envelope)
    })
    this.peerUnsubscribers.set(peerId, unsubscribe)
    this.peerAgents.set(peerId, agent)
    this.sessionPeers.set(agentId, peerId)
    const handle: BridgeHandle = { agent, peerId, sessionId: agentId, rootAgentId: rootId, origin: 'subagent' }
    this.agentPeers.set(agentId, handle)
    return peerId
  }

  private releaseAgentPeer(agentId: string, reason: string): void {
    const handle = this.agentPeers.get(agentId)
    if (handle === undefined) return
    this.agentPeers.delete(agentId)
    this.peerAgents.delete(handle.peerId)
    this.sessionPeers.delete(agentId)
    const unsubscribe = this.peerUnsubscribers.get(handle.peerId)
    if (unsubscribe !== undefined) {
      try { unsubscribe() } catch (_unsubscribeFailed) { /* removing the peer below also drops its subscription */ }
      this.peerUnsubscribers.delete(handle.peerId)
    }
    try { this.hub.unregisterPeer(handle.peerId) } catch (_peerUnregisterFailed) { /* hub may be disposed */ }
    // Root disposal also removes child peers in its tree.
    if (handle.peerId === handle.rootAgentId || this.sessionPeers.get(handle.rootAgentId) === handle.peerId) {
      for (const child of [...this.agentPeers.values()]) {
        if (child.rootAgentId === agentId) {
          this.agentPeers.delete(child.sessionId)
          this.peerAgents.delete(child.peerId)
          this.sessionPeers.delete(child.sessionId)
          const childUnsub = this.peerUnsubscribers.get(child.peerId)
          if (childUnsub !== undefined) {
            try { childUnsub() } catch (_childUnsubscribeFailed) { /* removing the child peer below also drops its subscription */ }
            this.peerUnsubscribers.delete(child.peerId)
          }
          try {
            this.hub.unregisterPeer(child.peerId)
          } catch (_childUnregisterFailed) { /* the hub may already be disposed while teardown continues */ }
        }
      }
    }
    this.audit.append({ type: 'comm.bridge', outcome: 'released', agentId, peerId: handle.peerId, reason })
  }

  private deliverToAgent(peerId: string, envelope: CommEnvelope): void {
    if (this.bridgeDisposed) return
    try {
      const target = this.peerAgents.get(peerId)
      const targetAgentId = agentIdOf(target)
      if (target === undefined || targetAgentId === undefined) {
        this.audit.append({ type: 'comm.bridge', outcome: 'deliver-failed', peerId, reason: 'no-target-agent', envelopeId: envelope.id })
        return
      }
      const text = formatBridgeEnvelope(envelope)
      const content = [{ type: 'text', text }]
      const peer = this.hub.getPeer(peerId)
      if (peer?.role === 'lead') {
        const agent = target as { steer?: (message: unknown) => unknown; followup?: (message: unknown) => unknown }
        if (typeof agent.steer === 'function') {
          agent.steer(createUserMessage(text))
        } else if (typeof agent.followup === 'function') {
          agent.followup(createUserMessage(text))
        } else {
          this.audit.append({ type: 'comm.bridge', outcome: 'deliver-failed', peerId, reason: 'no-agent-send-surface', envelopeId: envelope.id })
          return
        }
        this.audit.append({ type: 'comm.bridge', outcome: 'delivered-lead', peerId, envelopeId: envelope.id, kind: envelope.kind })
      } else {
        const { subagents } = this.runtimeServices()
        const root = this.resolveRootAgent(target)
        if (subagents === undefined || typeof subagents.sendMessage !== 'function' || agentIdOf(root) === undefined) {
          this.audit.append({ type: 'comm.bridge', outcome: 'deliver-failed', peerId, reason: 'no-subagent-runtime', envelopeId: envelope.id })
          return
        }
        const signal = AbortSignal.timeout(this.bridgeTimeoutMs)
        Promise.resolve(subagents.sendMessage(root, targetAgentId, content, { signal })).then(() => {
          this.audit.append({ type: 'comm.bridge', outcome: 'delivered-subagent', peerId, envelopeId: envelope.id, kind: envelope.kind })
        }).catch((error: unknown) => {
          this.audit.append({ type: 'comm.bridge', outcome: 'deliver-failed', peerId, envelopeId: envelope.id, reason: toolFailureText(error) })
        })
      }
      if (envelope.kind === 'request') {
        try {
          this.hub.respond(peerId, envelope, {
            body: {
              type: 'comm.delivery.ack',
              payload: { peerId, agentId: targetAgentId, envelopeId: envelope.id },
            },
          })
        } catch (error) {
          this.audit.append({ type: 'comm.bridge', outcome: 'ack-failed', peerId, envelopeId: envelope.id, reason: toolFailureText(error) })
        }
      }
    } catch (error) {
      this.audit.append({ type: 'comm.bridge', outcome: 'deliver-failed', peerId, reason: toolFailureText(error) })
    }
  }

  // ---------------------------------------------------------------------------
  // Contract collection helpers
  // ---------------------------------------------------------------------------

  private collectFreshContracts(agentId: string): RattleContractRecord[] {
    const merged = new Map<string, RattleContractRecord>()
    const rootId = this.resolveRootAgentId(agentId)
    for (const scopeId of [rootId, agentId]) {
      if (scopeId === undefined) continue
      const bucket = this.contracts.get(scopeId)
      if (bucket === undefined) continue
      for (const record of bucket.values()) merged.set(record.contractId, record)
    }
    const injected = this.injectedContracts.get(agentId) ?? new Set<string>()
    const fresh: RattleContractRecord[] = []
    for (const record of merged.values()) {
      if (injected.has(this.contractInjectionKey(record))) continue
      fresh.push(record)
    }
    return fresh
  }

  private resolveRootAgentId(agentId: string): string | undefined {
    const handle = this.agentPeers.get(agentId)
    if (handle !== undefined) return handle.rootAgentId
    const { agents, subagents } = this.runtimeServices()
    if (agents !== undefined && typeof agents.get === 'function' && subagents !== undefined && typeof subagents.rootOf === 'function') {
      let agent
      try {
        agent = agents.get(agentId)
      } catch (_registryReadFailed) { /* runtime registry unavailable; fall through to the known agent id */ }
      let rootId
      if (agent !== undefined) {
        try {
          rootId = agentIdOf(subagents.rootOf(agent))
        } catch (_rootLookupFailed) { /* root lookup unavailable; treat the agent as its own root */ }
      }
      if (rootId !== undefined) return rootId
    }
    return agentId
  }

  private contractInjectionKey(record: RattleContractRecord): string {
    return `${record.contractId}:${record.registeredAt}`
  }

  private markContractInjected(agentId: string, record: RattleContractRecord): void {
    let injected = this.injectedContracts.get(agentId)
    if (injected === undefined) {
      injected = new Set()
      this.injectedContracts.set(agentId, injected)
    }
    injected.add(this.contractInjectionKey(record))
  }
}

function safeName(agentId: string): string {
  return `agent:${agentId}`.slice(0, 128)
}

function toJsonValue(value: unknown): CommJsonValue {
  try {
    const serialized = JSON.stringify(value)
    if (serialized === undefined) {
      throw new CommError(COMM_ERROR_CODES.INVALID_ENVELOPE, 'payload must be JSON-serializable')
    }
    return JSON.parse(serialized) as CommJsonValue
  } catch (error) {
    if (error instanceof CommError) throw error
    throw new CommError(COMM_ERROR_CODES.INVALID_ENVELOPE, 'payload must be JSON-serializable')
  }
}

function formatBridgeEnvelope(envelope: CommEnvelope): string {
  const header = `[comm:${envelope.kind}] from=${envelope.from.peerId} role=${envelope.from.role} to=${envelope.to.kind === 'agent' ? envelope.to.peerId : `broadcast:${envelope.to.scope}`} type=${envelope.body?.type ?? 'none'} id=${envelope.id}`
  const payload = envelope.body?.payload === undefined ? '' : `\n${JSON.stringify(envelope.body.payload)}`
  return `${header}${payload}`
}

function formatContractsMessage(contracts: RattleContractRecord[]): string {
  const lines = [
    '# Rattle 数学契约（不可违背的约束）',
    '',
    '以下是已注册的 Rattle 契约与证明义务。实现必须满足这些契约；提升回母体前必须调用 `rattle_prove` 并得到 `allowed=true`（Rattle 编译 + AnTT 证明 + x86-model 验证 + 环境假设一致）。',
  ]
  for (const contract of contracts) {
    lines.push('', `## 契约 ${contract.contractId}`, '', contract.statement, '', '证明义务：')
    for (const obligation of contract.obligations) {
      lines.push(`- ${obligation.id}: ${obligation.statement}`)
    }
    lines.push('', `工具提示：rattle_compile(contractId="${contract.contractId}", sourcePath=...)；证明与机器码验证走 rattle_prove(...)。`)
  }
  return lines.join('\n')
}

function formatFailureSteer(failures: ProofFailureRecord[], attempt: number, max: number): string {
  const lines = [
    `Rattle 质量门禁为红灯（第 ${attempt}/${max} 次纠正提醒），本轮不得直接收尾：`,
  ]
  for (const failure of failures) {
    lines.push(`- [${failure.tool}]${failure.contractId === undefined ? '' : ` contract=${failure.contractId}`} ${failure.code}: ${failure.summary}`)
  }
  lines.push('', '请修复源码或证明后重新调用 rattle_prove；只有 allowed=true 才能晋升回母体。若无法修复，请明确报告失败与阻塞原因，不要声称已完成。')
  return lines.join('\n')
}

export default CommService
