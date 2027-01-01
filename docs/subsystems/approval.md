# User Approval

English | [中文](approval.zh.md)

The user-approval seam of [dsh-user-approval](../../packages/interaction/user-approval) answers one question: may this specific action proceed? It owns the shared request/outcome vocabulary, the `ctx.approval` dispatch service, the `approval/request` answerer waterfall, the log-only audit pair, and the per-session `ask`/`never` policy. UI channels may provide human answerers; the [ACP automation bridge](../../packages/acp/acp) provides one-shot machine decisions for its own agents. Callers such as [dsh-tools](../../packages/core/tools) and [dsh-tool-bash](../../packages/shell/tool-bash) consume the closed outcome and fail closed unless it is `allowed-once`.

Source: [`packages/interaction/user-approval/src/index.ts`](../../packages/interaction/user-approval/src/index.ts)

## Identity and outcome

Every request receives a fresh `ApprovalRequestId`. The brand pairs the `approval/asked` and `approval/decided` audit events without making approval ids interchangeable with tool-call or agent/session ids.

```ts type-equiv
/**
 * Pairs one `approval/asked` audit event with its `approval/decided`.
 * Service-issued (one fresh id per {@link ApprovalService.request} call).
 */
type ApprovalRequestId = Branded<'ApprovalRequestId'>
```

`ApprovalOutcome` is closed and fail-closed. `allowed-once` grants only the asked-about action; callers deny on `rejected`, `cancelled`, and `unavailable`. A missing, non-owning, throwing, or non-conforming answerer becomes `unavailable` rather than opening the gate.

```ts type-equiv
/**
 * Closed approval outcomes: a one-shot grant, explicit rejection, withdrawn
 * request, or unavailable answerer. Callers fail closed on `unavailable`.
 */
type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
```

## Per-session policy

`ApprovalPolicy` determines what happens before interactive answerers run. `ask` delegates to the composed answerer chain, whose no-answer default is `unavailable`; `never` deterministically returns `rejected` without dispatching any answerer. The effective value is the last `approval/policy` event in the session log, falling back to the service config. Consumers read it with `ctx.approval.effectivePolicy(session)`; `setApprovalPolicy(session, policy)` is the single write path, so replay reconstructs the override.

```ts type-equiv
/**
 * A session's approval policy — what happens to an {@link ApprovalService}
 * ask BEFORE any interactive answerer sees it:
 *
 * - `'ask'` (the default) — delegate to the composed answerers; with none
 *   composed the chain falls through to the fail-closed `'unavailable'`.
 * - `'never'` — never prompt anyone: every ask resolves `'rejected'`
 *   deterministically. The strict headless stance (CI, unattended runs) and
 *   the policy whose outcome is knowable without asking.
 */
type ApprovalPolicy = 'ask' | 'never'
```

Both policies contribute their complete current meaning to the cache-safe runtime-context snapshot. The sourced `user/message` is the durable model-visible input; changing approval state appends a new full snapshot after retained history without touching the `system/message` nodes that hold the rendered system prompt.

## Approval request

`ApprovalRequest` identifies the agent and tool action closely enough to route and audit the question. It deliberately omits tool arguments: an answerer attaches the prompt to the already-streamed tool call through `callId` instead of rendering a second copy that could drift. Optional `displayReason` carries requester-owned locale strings to presentation; `reason` remains the audit text.

```ts type-equiv
/**
 * Readonly same-process permission question. `callId` links to an already
 * presented tool call, so arguments are not duplicated here.
 */
interface ApprovalRequest extends ApprovalRequestEvent {
  /**
   * The agent on whose behalf the question is asked. Routes the question (a
   * UI answerer only answers for agents it owns) and receives the audit
   * events on its session log.
   */
  readonly agent: Agent
  /** The tool the question is about (presentation and audit). */
  readonly toolName: string
  /**
   * The exact tool call being decided, when the asker has one — lets a UI
   * attach the prompt to the tool call it already streamed.
   */
  readonly callId?: ToolCallId
  /** The asker's human-readable explanation of WHY it is asking. */
  readonly reason?: string
  /**
   * Aborting withdraws the question: the request settles `'cancelled'`
   * immediately and a late answer from a still-pending answerer is discarded.
   */
  readonly signal?: AbortSignal
}
```

## Dispatch and audit

`ctx.approval.request(req)` requires the requesting session to be inside an open turn. It appends `approval/asked`, obtains one outcome, appends the matching `approval/decided`, and resolves with that outcome. The `never` policy is enforced inside the service before waterfall dispatch, so even an answerer registered later with `prepend` cannot bypass it. Answerers return an outcome when they own the request or call `next()` to delegate; the first answer occupies the single decision slot.

The audit events are log-only and do not enter the model transcript. Model-visible behavior is the caller's derived tool result plus the current runtime-context snapshot. Service disposal removes its context contribution; answerer listeners are independently effect-bound to their owning plugins.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxapproval--approvalservice"></a>

### `ctx.approval` — `ApprovalService`

Approval service that applies session policy before answerers and logs every ask/outcome pair to the requesting session. It exposes deterministic policy changes to the model through the runtime-context snapshot and switch notices.

```ts cordis-catalog
/**
 * Switch one live agent's policy and queue the transition for its next model
 * step. Session initialization uses {@link setApprovalPolicy} directly
 * because there is no previously visible policy to change.
 * @param agent - the live agent whose policy is changing.
 * @param policy - the new effective policy.
 */
setPolicy(agent: Agent, policy: ApprovalPolicy): void

/**
 * Ask the composed answerers to decide one readonly same-process request.
 * The service borrows the request, agent, session, and live signal directly.
 * The request requires an open turn because the audit pair must be enclosed
 * by the durable log's commit/replay boundary; an idle ask rejects before
 * appending anything. The answerer phase always produces an outcome: an
 * aborted signal yields `'cancelled'`, a missing or throwing answerer yields
 * `'unavailable'` (fail closed), and a rogue non-vocabulary return value is
 * normalized to `'unavailable'`. A failure that prevents either audit append
 * from committing still rejects because returning an unlogged decision would
 * violate the pair. Session contains post-commit observer failures, so an
 * authoritative append cannot reject the request or suppress its matching
 * audit event.
 * @param req - the pending decision (agent, tool identity, reason, signal).
 * @returns the closed outcome; `'allowed-once'` is the only grant.
 * @throws when no turn is open or either audit event fails before the session
 *   append commit point.
 */
async request(req: ApprovalRequest): Promise<ApprovalOutcome>

/**
 * Read the session override without applying the configured default.
 * @param session - session whose log supplies the override.
 * @returns the last logged policy, or `undefined` without one.
 */
overrideOf(session: Session): ApprovalPolicy | undefined
```

Types: [Agent](core.md) · [Session](session.md)

Source: [`packages/interaction/user-approval/src/index.ts`](../../packages/interaction/user-approval/src/index.ts)

<a id="ctxapprovalhub--approvalhubservice"></a>

### `ctx.approvalHub` — `ApprovalHubService`

ApprovalHubService service (see package README for the full contract).

```ts cordis-catalog
/**
 * Register one presentation channel. Each channel receives every new pending request once.
 * @param channel - channel id and present callback.
 * @returns disposer that unregisters the channel.
 */
registerChannel(channel: ApprovalHubChannel): () => void

/**
 * Number of registered presentation channels (used by tests and diagnostics).
 * @returns The method result.
 */
channelCount(): number

/**
 * Compute the canonical argument hash for a tool call from the session event log (or call identity fallback).
 * @param agent - agent parameter.
 * @param toolName - toolName parameter.
 * @param callId - callId parameter.
 * @returns The method result.
 */
paramsHashFor( agent: { readonly session?: { readonly id?: unknown; readonly readEvents?: () => Promise<readonly unknown[]> } } | undefined, toolName: string, callId?: string, ): Promise<string>

/**
 * Create or join one durable pending approval. Re-submitting the same dedupe key returns the same pending promise.
 * @param input - request identity and binding fields.
 * @returns decision outcome; expiry settles as rejected.
 */
request(input: { readonly requestId?: string readonly dedupeKey?: string readonly agent?: { readonly id?: string; readonly session?: { readonly id?: unknown } } readonly sessionId?: string readonly toolName: string readonly callId?: string readonly reason?: string readonly paramsHash?: string readonly params?: unknown readonly ttlMs?: number readonly signal?: AbortSignal readonly createdAtMs?: number }): Promise<ApprovalHubOutcome>

/**
 * Record a decision from any channel. Only the first decision settles the pending request.
 * @param id - approval request id or dedupe key.
 * @param outcome - allowed-once, rejected, or cancelled.
 * @param actor - channel id and optional user identity.
 * @returns whether this decision settled the request.
 */
decide(id: string, outcome: ApprovalHubOutcome, actor: { readonly channel?: string; readonly userId?: string } = {}): boolean

/**
 * Consume a one-shot grant only when session, tool, argument hash, and expiry all match exactly.
 * @param binding - caller identity and action parameters.
 * @returns true only for the first valid matching consumption; default deny.
 */
consumeGrant(binding: { readonly sessionId: string readonly toolName: string readonly paramsHash?: string readonly params?: unknown readonly nowMs?: number }): boolean

/**
 * Inspect whether a matching grant is still valid without consuming it.
 * @param binding - binding parameter.
 * @returns The method result.
 */
hasValidGrant( binding: { readonly sessionId: string readonly toolName: string readonly paramsHash?: string readonly params?: unknown readonly nowMs?: number }, ): boolean

/**
 * All known records (pending and settled), newest last.
 * @returns The method result.
 */
list(): readonly ApprovalHubRecord[]

/**
 * Current pending records.
 * @returns The method result.
 */
pendingRecords(): readonly ApprovalHubRecord[]

/**
 * All one-shot grants.
 * @returns The method result.
 */
listGrants(): readonly ApprovalHubGrant[]

/**
 * Ordered audit log for replay.
 * @returns The method result.
 */
auditLog(): readonly ApprovalHubAuditEntry[]

/**
 * Replay audit entries into the terminal status of each request.
 * @returns The method result.
 */
replayAudit(): Readonly<Record<string, { status: ApprovalHubStatus; outcome?: ApprovalHubOutcome; decidedAt?: string }>>
```

Source: [`packages/interaction/approval-hub/src/index.ts`](../../packages/interaction/approval-hub/src/index.ts)

<a id="approval-events"></a>

### `approval/*` events

<a id="approvalhubdecided--emit"></a>

#### `approval/hub/decided` — emit

Broadcast when a pending request settles, whichever channel decided it. @mode emit

```ts cordis-catalog
/** Broadcast when a pending request settles, whichever channel decided it. @mode emit
 * @param record - The settled approval record.
 * @param outcome - Final outcome of the request.
 * @param by - Channel or actor that decided the request.
 */
'approval/hub/decided'(record: ApprovalHubRecord, outcome: ApprovalHubOutcome, by: string): void
```

Source: [`packages/interaction/approval-hub/src/index.ts`](../../packages/interaction/approval-hub/src/index.ts)

<a id="approvalhubrequested--emit"></a>

#### `approval/hub/requested` — emit

Broadcast exactly once to every channel when a new approval pending record is created. @mode emit

```ts cordis-catalog
/** Broadcast exactly once to every channel when a new approval pending record is created. @mode emit
 * @param record - The newly created pending approval record.
 */
'approval/hub/requested'(record: ApprovalHubRecord): void
```

Source: [`packages/interaction/approval-hub/src/index.ts`](../../packages/interaction/approval-hub/src/index.ts)

<a id="approvalrequest--waterfall"></a>

#### `approval/request` — waterfall

Ask composed answerers for one decision. Return an outcome to claim the request or call `next()` to delegate. Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only that agent.

```ts cordis-catalog
/**
 * Ask composed answerers for one decision. Return an outcome to claim the
 * request or call `next()` to delegate. Scope-filtered dispatch
 * (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only that agent.
 * @param req - pending approval request.
 * @mode waterfall
 */
'approval/request'( this: Scoped<Agent>, req: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>, ): Promise<ApprovalOutcome>
```

Types: [Agent](core.md) · [Scoped](scope.md)

Source: [`packages/interaction/user-approval/src/types.ts`](../../packages/interaction/user-approval/src/types.ts)
<!-- END GENERATED cordis-surface -->
