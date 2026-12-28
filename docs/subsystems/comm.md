# Scaffold Communication

English | [中文](comm.zh.md)

Scaffold's main communication layer provides tree-scoped agent messaging, an externally permission-gated SDK gateway, a shared tamper-evident audit chain, and Rattle proof verification. The [package README](../../packages/comm/comm/README.md) owns configuration and usage; [`src/types.ts`](../../packages/comm/comm/src/types.ts) owns the wire and proof value types.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxcomm--commservice"></a>

### `ctx.comm` — `CommService`

Cordis service exposing the Main Communication Layer.

```ts cordis-catalog
/**
 * Register an agent peer with the internal hub.
 * @param input - Peer identity, role, and policy attributes to register.
 * @returns The registered peer descriptor.
 */
registerPeer(input: CommPeerInput): CommPeer

/**
 * Send one internal envelope.
 * @param input - Envelope sender, recipient, body, and delivery options.
 * @returns The delivery receipt for the routed envelope.
 */
send(input: CommEnvelopeInput): CommDeliveryReceipt

/**
 * Send one correlated request and await its response envelope.
 * @param fromPeerId - Peer identifier of the requester.
 * @param targetPeerId - Peer identifier of the responder.
 * @param body - Request body to deliver.
 * @param options - Correlation, channel, TTL, and timeout options.
 * @returns The correlated response envelope.
 */
request(fromPeerId: string, targetPeerId: string, body: CommBody, options?: CommRequestOptions): Promise<CommEnvelope>

/**
 * Respond to one received request envelope.
 * @param responderPeerId - Peer identifier sending the response.
 * @param requestEnvelope - Request envelope being answered.
 * @param response - Response body and result metadata.
 * @param options - Optional response envelope identifier.
 * @returns The delivery receipt for the response.
 */
respond( responderPeerId: string, requestEnvelope: CommEnvelope, response: CommResponseInput, options?: { id?: string }, ): CommDeliveryReceipt

/**
 * Register one external SDK method.
 * @param spec - Method name, permission tier, scopes, and handler.
 * @returns The registered external method descriptor.
 */
registerExternalMethod(spec: ExternalMethodSpec): ExternalMethodDescriptor

/**
 * Invoke one external SDK method with tier/scope/session/rate enforcement.
 * @param principal - Calling principal with tier, scopes, and session identity.
 * @param methodName - Registered external method name.
 * @param params - JSON-compatible method parameters.
 * @returns The JSON-compatible method result.
 */
invokeExternal(principal: ExternalPrincipal, methodName: string, params?: CommJsonValue): Promise<CommJsonValue>

/**
 * Return every audit entry in append order.
 * @returns A copy of all audit log entries.
 */
auditLog(): AuditLogEntry[]

/**
 * Verify the shared hash chain end to end.
 * @returns True when every audit entry and link is valid.
 */
verifyAuditChain(): boolean

/**
 * List registered comm peers (internal and external).
 * @returns All currently registered peer descriptors.
 */
listPeers(): CommPeer[]

/**
 * Register a mathematical contract for the calling Agent or an explicit
 * target agent. Contracts registered on a lead are inherited by its tree
 * during `agent/pre-step` injection.
 * @param callerAgentId - Agent registering the contract; default target when none is given.
 * @param input - Contract identity, statement, obligations, and optional target agent.
 * @returns The stored contract record.
 */
registerContract(callerAgentId: string, input: RattleContractInput): RattleContractRecord

/**
 * Return contracts registered for one agent (exact scope only).
 * @param agentId - Agent identifier whose contracts to read.
 * @returns A copy of the contracts registered for the agent.
 */
getContracts(agentId: string): RattleContractRecord[]

/**
 * Remove every contract registered for one agent.
 * @param agentId - Agent identifier whose contracts to clear.
 * @returns The number of contracts removed.
 */
clearContracts(agentId: string): number

/**
 * Proof failures currently keeping the gate red for one agent.
 * @param agentId - Agent identifier whose failures to read.
 * @returns A copy of the recorded proof failures.
 */
getProofFailures(agentId: string): ProofFailureRecord[]

/**
 * Most recent gate evaluation for one agent, if any.
 * @param agentId - Agent identifier whose last gate result to read.
 * @returns The last gate result, or undefined when none exists.
 */
getLastProofGate(agentId: string): ProofGateResult | undefined

/**
 * Clear recorded proof failures for one agent or one contract.
 * @param agentId - Agent identifier whose failures to clear.
 * @param contractId - Optional contract identifier to clear; omit to clear all.
 * @returns The number of failure records removed.
 */
clearProofFailures(agentId: string, contractId?: string): number

/**
 * Inspect Rattle toolchain readiness and the calling Agent's proof-gate state
 * without registering contracts or running a proof. Version probes fail
 * closed into `available: false` records instead of throwing.
 * @param agentId - Agent identifier whose contracts and proof failures are reported.
 * @returns Configuration summary, toolchain probes, contracts, failures, and last gate.
 */
async rattleStatus(agentId: string = 'unknown'): Promise<Record<string, unknown>>

/**
 * Compile with the real Rattle toolchain and record failures when called directly.
 * @param request - Rattle compile request including contract and source inputs.
 * @param agentId - Agent identifier attributed with any recorded failure.
 * @param recordFailure - Whether to record failures in the gate failure state.
 * @returns The Rattle compile result.
 */
async compileRattle(request: RattleCompileRequest, agentId: string = 'unknown', recordFailure: boolean = true): Promise<RattleCompileResult>

/**
 * Run `antt check` with the real AnTT assistant.
 * @param request - AnTT check request including the contract source.
 * @param agentId - Agent identifier attributed with any recorded failure.
 * @param recordFailure - Whether to record failures in the gate failure state.
 * @returns The AnTT check result.
 */
async checkAntt(request: RattleAnttRequest, agentId: string = 'unknown', recordFailure: boolean = true): Promise<RattleAnttResult>

/**
 * Run the real x86-model checker.
 * @param request - x86-model check request and command inputs.
 * @param agentId - Agent identifier attributed with any recorded failure.
 * @param recordFailure - Whether to record failures in the gate failure state.
 * @returns The x86-model check result.
 */
async checkX86Model(request: RattleX86Request, agentId: string = 'unknown', recordFailure: boolean = true): Promise<RattleX86Result>

/**
 * Run the full promotion proof pipeline and record pass/fail state. A red
 * result (allowed=false) is not thrown; callers must check `allowed`.
 * @param request - Full proof request including contract, bundle, and source inputs.
 * @param agentId - Agent identifier attributed with the gate result.
 * @param recordFailure - Whether to record rejected proofs as failures.
 * @returns The proof result including the gate decision.
 */
async proveRattle(request: RattleProveRequest, agentId: string = 'unknown', recordFailure: boolean = true): Promise<RattleProveResult>

/**
 * Evaluate a promotion candidate (Fang write-proxy gate). Promotion is
 * allowed only when the proof bundle passes the gate, the configured worker
 * environment is declared, and (when `sourcePath` is given) the current
 * source tree still hashes to the bundle's `sourceHash`.
 * @param request - Promotion candidate, contract, proof bundle, and optional source path.
 * @returns The promotion gate decision, violations, bundle hash, and audit sequence.
 */
promoteCandidate(request: PromoteCandidateRequest): PromoteCandidateResult

/**
 * Send a comm envelope on behalf of a live agent id (used by `comm_send`).
 * @param input - Sender agent, recipient, body type, payload, and delivery options.
 * @returns Delivery details including envelope, correlation, and target identifiers.
 */
async sendCommFromAgent(input: CommSendFromAgentInput): Promise<Record<string, unknown>>
```

Source: [`packages/comm/comm/src/index.ts`](../../packages/comm/comm/src/index.ts)
<!-- END GENERATED cordis-surface -->
