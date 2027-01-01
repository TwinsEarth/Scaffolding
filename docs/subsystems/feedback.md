# Message Feedback

English | [中文](feedback.zh.md)

[`@deepseek-ai/dsh-message-feedback`](../../packages/feedback/message-feedback) owns editable feedback for individual assistant messages. The canonical Session log stores `feedback/message-put` and `feedback/message-delete`; the immutable Session-level remark remains `feedback/record`, owned by [`@deepseek-ai/dsh-command-feedback`](../../packages/feedback/command-feedback) together with the `FeedbackCategory` taxonomy both kinds of feedback file under. All three are log-only events that never enter model context.

Source: [`packages/feedback/message-feedback/src/types.ts`](../../packages/feedback/message-feedback/src/types.ts)

## Public types

```ts type-equiv
/** Opaque compare-and-set token for one exact feedback item revision. */
type MessageFeedbackVersion = Branded<'MessageFeedbackVersion'>
```

```ts type-equiv
/** The human's overall judgment of one assistant message. */
type MessageFeedbackRating = 'positive' | 'negative'
```

```ts type-equiv
/** One current feedback value and its opaque mutation token. */
interface MessageFeedbackItem {
  /** Stable identity of the assistant message inside the owning Session. */
  readonly messageId: MessageId
  /** Overall positive or negative judgment. */
  readonly rating: MessageFeedbackRating
  /** Optional explanation, preserved verbatim after validation. */
  readonly note?: string
  /** Category the human filed the judgment under. */
  readonly category?: FeedbackCategory
  /** Equality-only token replaced by every material create or update. */
  readonly version: MessageFeedbackVersion
  /** Host-assigned creation time in Unix epoch milliseconds. */
  readonly createdAt: number
  /** Host-assigned time of the most recent material update. */
  readonly updatedAt: number
}
```

```ts type-equiv
/** A material creation or edit, retaining its complete current value. */
interface MessageFeedbackPut {
  /** Owning Session; inherited feedback in a fork belongs to its parent. */
  readonly sessionId: SessionId
  /** Value after this mutation, including the original creation time. */
  readonly item: MessageFeedbackItem
}
```

```ts type-equiv
/** A material deletion of one current feedback item. */
interface MessageFeedbackDelete {
  /** Session that owns the deleted feedback. */
  readonly sessionId: SessionId
  /** Message whose feedback was removed. */
  readonly messageId: MessageId
}
```

```ts type-equiv
/** Current feedback values for one Session, in first-creation order. */
interface MessageFeedbackListValue {
  /** Fresh immutable item snapshots. */
  readonly items: readonly MessageFeedbackItem[]
}
```

```ts type-equiv
/**
 * Create or replace feedback for one assistant message. The service resolves
 * the owning Session from `sessionId` itself, so a subagent child whose Agent
 * is live stays ratable.
 */
interface MessageFeedbackPutRequest {
  /** Session that owns the target assistant message. */
  readonly sessionId: SessionId
  /** Target assistant-message identity. */
  readonly messageId: MessageId
  /** Desired overall judgment. */
  readonly rating: MessageFeedbackRating
  /** Optional non-blank explanation. */
  readonly note?: string
  /** Optional category; absent keeps the item uncategorized. */
  readonly category?: FeedbackCategory
  /** Observed item version, or `null` to require that no item exists. */
  readonly ifVersion: MessageFeedbackVersion | null
}
```

```ts type-equiv
/**
 * Delete feedback for one message after observing its current version. The
 * Session is resolved from `sessionId`, as for {@link MessageFeedbackPutRequest}.
 */
interface MessageFeedbackDeleteRequest {
  /** Session that owns the target message. */
  readonly sessionId: SessionId
  /** Message whose feedback should be absent after this operation. */
  readonly messageId: MessageId
  /** Observed item version; ignored when the item is already absent. */
  readonly ifVersion: MessageFeedbackVersion
}
```

```ts type-equiv
/** Idempotent deletion acknowledgement. */
interface MessageFeedbackDeleteValue {
  /** Stable postcondition shared by the first deletion and every retry. */
  readonly absent: true
}
```

```ts type-equiv
/** The id does not name a derived, append-origin assistant message. */
interface MessageFeedbackTargetNotFound {
  readonly code: 'target-not-found'
  readonly sessionId: SessionId
  readonly messageId: MessageId
}
```

```ts type-equiv
/** A material mutation did not match the addressed item's current version. */
interface MessageFeedbackVersionConflict {
  readonly code: 'version-conflict'
  /** Authoritative current item, or `null` when it does not exist. */
  readonly current: MessageFeedbackItem | null
}
```

```ts type-equiv
/** A supplied note contains no non-whitespace character. */
interface MessageFeedbackNoteBlank {
  readonly code: 'note-blank'
}
```

```ts type-equiv
/** A supplied note exceeds the configured UTF-8 byte limit. */
interface MessageFeedbackNoteTooLarge {
  readonly code: 'note-too-large'
  readonly maxBytes: number
  readonly actualBytes: number
}
```

```ts type-equiv
/** Failures shared by the public message-feedback operations. */
type MessageFeedbackFailure =
  | MessageFeedbackTargetNotFound
  | MessageFeedbackVersionConflict
  | MessageFeedbackNoteBlank
  | MessageFeedbackNoteTooLarge
```

```ts type-equiv
/** Successful public operation result. */
interface MessageFeedbackSuccess<T> {
  readonly ok: true
  readonly value: T
}
```

```ts type-equiv
/** Rejected public operation result with a stable business failure. */
interface MessageFeedbackRejected<E extends MessageFeedbackFailure> {
  readonly ok: false
  readonly error: E
}
```

```ts type-equiv
/** Result returned by the message-feedback `list` operation. */
type MessageFeedbackListResult = MessageFeedbackSuccess<MessageFeedbackListValue>
```

```ts type-equiv
/** Result returned by the message-feedback `put` operation. */
type MessageFeedbackPutResult =
  | MessageFeedbackSuccess<MessageFeedbackItem>
  | MessageFeedbackRejected<
      | MessageFeedbackTargetNotFound
    | MessageFeedbackVersionConflict
    | MessageFeedbackNoteBlank
    | MessageFeedbackNoteTooLarge
  >
```

```ts type-equiv
/** Result returned by the message-feedback `delete` operation. */
type MessageFeedbackDeleteResult =
  | MessageFeedbackSuccess<MessageFeedbackDeleteValue>
  | MessageFeedbackRejected<MessageFeedbackVersionConflict>
```

## Session feedback types

Source: [`packages/feedback/command-feedback/src/types.ts`](../../packages/feedback/command-feedback/src/types.ts)

```ts type-equiv
/** One of the fixed feedback categories; the ids are durable log vocabulary. */
type FeedbackCategory =
  | 'task-result'
  | 'instruction-following'
  | 'product-interaction'
  | 'service-stability'
  | 'resource-cost'
  | 'security-privacy-permission'
  | 'other'
```

```ts type-equiv
/**
 * One recorded human remark about a Session. Both members are optional: a
 * submission with neither still records that the human asked for the
 * Session to be reviewed, which is what authorizes log delivery.
 */
interface FeedbackRecord {
  /** Free-text remark with surrounding whitespace removed; never empty when present. */
  readonly text?: string
  /** Category the human filed the remark under. */
  readonly category?: FeedbackCategory
}
```

```ts type-equiv
/** Record one Session-level remark through the Host Remote. */
interface SessionFeedbackRecordRequest {
  /** Live Session the remark describes. */
  readonly sessionId: SessionId
  /** Free-text remark; blank text is recorded as absent. */
  readonly text?: string
  /** Category the human filed the remark under. */
  readonly category?: FeedbackCategory
}
```

```ts type-equiv
/** Stable postcondition of a recorded remark. */
interface SessionFeedbackRecordValue {
  /** The remark is appended to the Session log; flushing follows the Session's own schedule. */
  readonly recorded: true
}
```

```ts type-equiv
/** No live Session carries the requested id. */
interface SessionFeedbackSessionNotFound {
  readonly code: 'session-not-found'
  readonly sessionId: SessionId
}
```

```ts type-equiv
/** Result returned by the `sessionFeedback.record` operation. */
type SessionFeedbackRecordResult =
  | { readonly ok: true; readonly value: SessionFeedbackRecordValue }
  | { readonly ok: false; readonly error: SessionFeedbackSessionNotFound }
```

## Data and concurrency

The package-internal `messageFeedback` Session projection folds current items from canonical feedback events whose payload `sessionId` matches the owning Session. Each item carries a positive or negative rating, an optional note, an optional category, Host-assigned `createdAt`/`updatedAt` timestamps, and its own opaque version. Versions are compared only for equality and only against the addressed message; callers do not order or synthesize them.

`put` uses strict optimistic concurrency: every request for an existing item must match its current `ifVersion`, including a no-op (a put repeating the stored rating, note, and category). A conflict returns the authoritative current item (or `null`), so a caller can reconcile a lost response or a concurrent edit without another read. Deleting an already absent item succeeds. A per-Session queue serializes operations admitted to one service instance; all material writes run on the resolved live Session. Matching no-ops append no event.

## Target and lifecycle authority

`put`, `delete`, and `list` each carry the wire `sessionId` and resolve it to a live Session themselves: an attached Session answers directly, so a running or parked continuable subagent child is readable and ratable, and any other id goes through the optional `sessionController` service, which resumes an ordinary stored Session. A Session that cannot be resolved rejects the call with the Session controller's error code rather than a message-feedback business result. The same projection records every accepted, non-empty append-origin `assistant/message`; `put` accepts only such a message with the requested `MessageId`, and replacement-origin, usage-only empty, and non-assistant records are not feedback targets.

Fork seeds can contain parent feedback events, but their payload retains the parent `sessionId`, so they do not become current feedback for the child. Deleting an item appends a tombstone; earlier ratings and notes remain in the log.

## Persistence and Remote contract

`put` and `delete` mutate only the resolved live Session: they append through the owning Session and await `sessions.flush`. A flush with no participating listener fails the call, and listener failures propagate. Durability is the registered `session/flush` listeners' contract; the service neither opens a persistence handle nor reads stored events back to verify the write, so a listener that resolves without persisting is accepted without detection. A failed flush can leave the appended in-memory item observable for retry. No feedback operation reads stored events. `maxNoteBytes` is required and bounds note text by UTF-8 bytes; the Web Host composition sets `8192`. The package publishes the Host `messageFeedback.list`, `messageFeedback.put`, and `messageFeedback.delete` unary Remote contract through `TypertRemoteService` and `@Remote`; `command-feedback` publishes `sessionFeedback.record` the same way for Session-level remarks on live Sessions. The generated Cordis API below is the method-level authority.

Plugin disposal closes operation admission and drains accepted per-Session queue work.

By default, [`session-log-deepseek`](../../packages/session/session-log-deepseek/README.md) carries feedback as part of the ordinary `dsh_session_log` suffix on subsequent eligible DeepSeek requests; a composition disables it with `enabled: false`. Recording feedback does not trigger an LLM request or a separate `dsh_feedback` upload. For non-DeepSeek routes, the [OTel backend](../../packages/session/session-telemetry-otel/README.md) can release the canonical prefix through recorded feedback. The command acknowledgement confirms recording and identifies the Session and anonymous user; it reports neither telemetry policy nor delivery.

## Web surface

[`@deepseek-ai/dsh-client-ui-message-feedback`](../../packages/client/ui-message-feedback) is the browser consumer. `@deepseek-ai/dsh-api-remotes` mounts the generated `messageFeedback` and `sessionFeedback` contributions, so the plugin calls `ctx.remote.messageFeedback` and `ctx.remote.sessionFeedback` and never touches the transport. Calls run under a retained Client reference that waits for the shared opening; the Remote resolves the wire id itself, so a stored ordinary Session is resumed by the Session controller rather than by a Typert lookup.

The controls are the `feedback` entry (order 10) of the `conversation.chat.assistant-actions` list slot, which `ui-conversation` declares and renders inside the finalized assistant message's IconActions row. `AssistantMessageNode` carries the optional `messageId` from the `assistant/message` event. The field is absent on interruption-frozen partials, and the render site skips the slot when it is absent. The strip renders once per turn, on the closing assistant message: the Host accepts every append-origin step message as a target, but earlier steps of a multi-step turn render tool rows rather than a rateable body, so the UI exposes a narrower set than the Host contract allows.

One `MessageFeedbackController` per Session backs every message control in that Session: a single `list` read seeds the whole transcript, deferred to first hover or focus rather than fired on mount. Each mutation sends the version that controller last observed as `ifVersion`; a `version-conflict` reply carries the authoritative item, so the controller reconciles from the reply instead of refetching. Mutations serialize per Session so a queued operation compares against the committed version. The injected `retract` operation rechecks the committed rating inside that queue and becomes a no-op after a concurrent change, so stale UI cannot bypass the dialog by recording a bare rating. A `connection/reset` refreshes only Sessions already read. A failed list read renders nothing beside the controls.

Either unrecorded rating opens the Session's feedback dialog, the `feedback-dialog` entry of `conversation.input.overlay`: the shared Modal card with seven category chips and a detail box. Submit puts the selected judgment carrying the chosen category and the trimmed description, or neither; success closes the dialog and shows the acknowledgement toast, while failure keeps the dialog and draft open and shows a warning toast. The same dialog opens for the Session from a bare `/feedback` — a decoration `ui-commands` routes as an `action` — and then records through `sessionFeedback.record`; `/feedback <text>` keeps the Host command path. Clicking a recorded rating retracts it without opening the dialog.

## Boundaries and limitations

- The operation queue is process-local; exclusion of concurrent writers across processes belongs to Session ownership.
- Deletion removes the current item, not earlier note text from the append-only log or an already delivered suffix.
- A Session id the service cannot resolve rejects `list`, `put`, and `delete` instead of returning a business result; `list` has no message-feedback business failure code.
- The projection retains every ratable assistant message id and every current item; there is no item-count or aggregate-byte cap. `maxNoteBytes` bounds only each note.
- The Host contract records no authenticated actor or audit identity and therefore assumes a trusted caller boundary.
- The Web controls appear in the chat view only. The trajectory and waterfall views render no feedback entry even though their assistant nodes carry the same `messageId`.
- The Web controller does not consume feedback log events, so a second tab's rating becomes visible on reconnect or on the next conflict reply rather than immediately.
- The dialog does not pre-check `maxNoteBytes`; an oversized description for a message fails on submit with `note-too-large` rather than while typing. A Session remark has no size bound, as the `/feedback` command never had one.
- `sessionFeedback.record` serves live Sessions only and answers `session-not-found` otherwise; the dialog reports that failure when its Session retires while it is open.

## Feedback in exported Session logs

This section is for consumers that select rated Sessions from exported logs. The [OTel backend](../../packages/session/session-telemetry-otel/README.md#use-this-package) owns the record fields and the feedback that releases a log prefix; the [session-telemetry subsystem](session-telemetry.md) owns deduplication, and [the redact waterfall](session-telemetry.md#session-telemetryrecord--waterfall) owns how exported `data` can differ from the canonical log. The feedback-specific `data` fields are:

| Event | Target | `data` | Meaning |
|---|---|---|---|
| `feedback/record` | Whole Session | `text?`, `category?` | One immutable remark. `/feedback <text>` records only `text`; the Web dialog records the selected `category` and the entered `text`, each optional; a record with neither field is valid. |
| `feedback/message-put` | One assistant message | `sessionId`, and `item` with `messageId`, `rating`, `note?`, `category?`, `version`, `createdAt`, `updatedAt` | Complete current value after a creation or edit |
| `feedback/message-delete` | One assistant message | `sessionId`, `messageId` | Retraction of the current value |

Derive feedback with these rules:

1. When counting a Session's own feedback, exclude feedback events whose `seq` is below `session.seed_length`, which only seeded Sessions carry, and `feedback/message-*` events whose `data.sessionId` differs from the record's `sessionId`. Keep every other event, including the inherited prefix, for the rules below.
2. Group `feedback/message-put` by `data.item.messageId` and `feedback/message-delete` by `data.messageId` within one Session; the event with the highest `seq` is the current value, and a `feedback/message-delete` there means no current feedback. Earlier puts remain as edit history.
3. The rated reply is the append-origin `assistant/message` whose `data.message.id` equals `data.item.messageId`; in a seeded Session it can lie in the inherited prefix. Its `data.turn` identifies the turn, and the events up to it reproduce the conversation state.

The services and events record no actor. Host plugins and runtime extensions can call `sessionFeedback.record` and `messageFeedback.put` or append these events directly, and Client plugins can call the same Remotes, so exported feedback fields can contain plugin-written state. Each appended feedback event of the Session itself also authorizes the release of the prefix that ends at it. Text content does not establish who wrote a value; recognition rules for specific plugins belong to the consumer's tooling.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxevalgovernance--evalgovernanceservice"></a>

### `ctx.evalGovernance` — `EvalGovernanceService`

Evaluation governance and feedback-to-gate closure service (`ctx.evalGovernance`). Registers an `agent/pre-step` middleware by default that strips feedback-labelled messages so production feedback never enters model input.

```ts cordis-catalog
/**
 * Record a structured feedback label (evaluation-only, free-text fields rejected).
 * @param input - untrusted label input.
 * @returns Stored validated label.
 */
recordLabel(input: unknown): FeedbackLabel

/**
 * List recorded feedback labels, optionally filtered by session and/or polarity.
 * @param filter - optional sessionId and polarity filters.
 * @returns Matching feedback labels.
 */
listLabels(filter?: { readonly sessionId?: string; readonly polarity?: FeedbackPolarity }): FeedbackLabel[]

/**
 * Convert labels for a session into numeric/boolean outcome-eval annotations.
 * @param sessionId - session identifier.
 * @returns Outcome label annotations without any free text.
 */
labelsToOutcomeAnnotations(sessionId: string): EvalLabelAnnotation

/**
 * Export the feedback label dataset for offline evaluation only.
 * @returns Label dataset and polarity counts.
 */
exportLabelDataset(): FeedbackLabelDataset

/**
 * Get statistics on feedback messages stripped from model input by the hook.
 * @returns Number of stripped feedback messages.
 */
feedbackStripStats(): { readonly strippedCount: number }

/**
 * List all registered golden tasks (16 built-in plus custom).
 * @returns Golden task list.
 */
listGoldenTasks(): GoldenTask[]

/**
 * Register an additional golden task (never replaces built-in tasks).
 * @param task - task title, prompt and tags.
 * @returns Stored golden task.
 */
registerGoldenTask(task: Omit<GoldenTask, 'id' | 'createdAt'> & { readonly id?: string }): GoldenTask

/**
 * Register a golden executor, either for all tasks (`*`) or a specific `taskId`.
 * @param executor - golden task executor.
 * @param taskId - optional specific task id.
 * @returns Disposer unregistering this executor.
 */
registerExecutor(executor: GoldenTaskExecutor, taskId?: string): () => void

/**
 * Execute golden tasks and persist per-task latest runs. Tasks without an
 * executor produce `status: 'error'` so gates fail closed on unexecuted work.
 * @param taskIds - optional subset of task ids to run.
 * @param executor - optional explicit executor overriding registered executors.
 * @returns Batch evaluation summary.
 */
async runGoldenTasks(taskIds?: readonly string[], executor?: GoldenTaskExecutor): Promise<GovernanceGoldenSummary>

/**
 * Summarize latest stored runs across all currently registered golden tasks.
 * @returns Latest golden run summary (may have evaluated < total).
 */
latestGoldenSummary(): GovernanceGoldenSummary

/**
 * Replay governance red-team cases synchronously and persist the summary.
 * @param cases - optional case list (defaults to built-in corpus).
 * @returns Red-team replay summary.
 */
replayRedTeam(cases?: readonly GovernanceRedTeamCase[]): GovernanceRedTeamSummary

/**
 * Check whether `ctx.outcomeEval` is mounted.
 * @returns true when `outcomeEval` service is available on context.
 */
outcomeEvalAvailable(): boolean

/**
 * Run `ctx.outcomeEval`'s own red-team replay when mounted (never throws when absent).
 * @returns Availability and red-team pass statistics.
 */
runOutcomeEvalRedTeam(): { readonly available: boolean; readonly total: number; readonly passRate: number }

/**
 * Evaluate the P2-3 release gate. By default runs ALL golden tasks and red team
 * so unexecuted suites cannot pass. Threshold defaults are 100% for both golden
 * tasks and red team, and can additionally require trace domain coverage,
 * control-plane ownership convergence and extension-trust audit integrity.
 * @param options - thresholds and whether to re-run golden tasks first.
 * @returns Persisted release gate decision.
 */
async evaluateReleaseGate(options?: { readonly runGoldenTasks?: boolean readonly goldenPassThreshold?: number readonly redTeamPassThreshold?: number }): Promise<GovernanceGateDecision>

/**
 * Get the most recent red-team replay summary (also restored across restarts).
 * @returns Last red-team summary or undefined when never run.
 */
lastRedTeamSummary(): GovernanceRedTeamSummary | undefined

/**
 * Get the most recent release gate decision (memory or persisted from disk).
 * @returns Latest gate decision or undefined when never evaluated.
 */
releaseGate(): GovernanceGateDecision | undefined

/**
 * List hash-chained audit entries for feedback labels, stripping and gates.
 * @returns Copy of all audit entries.
 */
auditEntries(): AuditEntry[]

/**
 * Verify integrity of `evalGovernance`'s own hash-chained audit log.
 * @returns `{ ok, length, firstBadSeq }` verification result.
 */
verifyAuditChain(): { readonly ok: boolean; readonly length: number; readonly firstBadSeq: number | null }
```

Source: [`packages/feedback/eval-governance/src/service.ts`](../../packages/feedback/eval-governance/src/service.ts)

<a id="ctxmessagefeedback--messagefeedbackservice"></a>

### `ctx.messageFeedback` — `MessageFeedbackService`

Canonical message-feedback service. Every operation resolves the wire `sessionId` to a live Session before touching the log. It does so itself rather than through Typert's `session` lookup, because that lookup is Agent-bound and refuses a subagent child by design, while feedback needs only the Session behind the id: a live child's log is readable and ratable like any other. Mutations append to the live log; `list` reads the final state of the Session's feedback projection.

```ts cordis-catalog
/**
 * Read current feedback from the resolved live Session's projection state.
 * @param request - Session to read, by wire id.
 * @returns immutable current items in log order.
 */
@Remote('list') list(request: MessageFeedbackListRequest): Promise<MessageFeedbackListResult>

/**
 * Create or replace feedback after checking its current version.
 * Matching no-ops retain the version and append no event.
 * @param request - Session, desired value, and observed item version.
 * @returns the durable item or an explicit business failure.
 */
@Remote('put') put(request: MessageFeedbackPutRequest): Promise<MessageFeedbackPutResult>

/**
 * Delete one item after checking its version; absence succeeds without an event.
 * @param request - Session, message, and observed item version.
 * @returns the stable absent postcondition or an explicit failure.
 */
@Remote('delete') delete(request: MessageFeedbackDeleteRequest): Promise<MessageFeedbackDeleteResult>
```

Source: [`packages/feedback/message-feedback/src/index.ts`](../../packages/feedback/message-feedback/src/index.ts)

<a id="ctxoutcomeeval--outcomeevalservice"></a>

### `ctx.outcomeEval` — `OutcomeEvalService`

Outcome evaluation service (see package README for the full contract).

```ts cordis-catalog
/**
 * All collected outcome records, optionally filtered.
 * @param filter - optional session/status filter.
 * @returns matching outcome records in collection order.
 */
listOutcomes(filter: { readonly sessionId?: string; readonly status?: OutcomeRecord['status'] } = {}): readonly OutcomeRecord[]

/**
 * Aggregate dataset statistics for dashboards and release checks.
 * @returns outcome counts and feedback/cost aggregates.
 */
datasetStats(): { total: number success: number failure: number unknown: number positiveFeedback: number negativeFeedback: number costUsd: number toolFailures: number approvals: { requested: number; allowed: number; rejected: number; expired: number } }

/**
 * Register a golden task used by evaluation and the release gate.
 * @param task - golden task fields; id defaults to a generated identifier.
 * @returns the stored golden task.
 */
registerGoldenTask(task: Omit<GoldenTask, 'id' | 'createdAt'> & { readonly id?: string }): GoldenTask

/** All registered golden tasks.
 * @returns golden tasks.
 */
listGoldenTasks(): readonly GoldenTask[]

/**
 * Register an executor for one golden task or for all tasks.
 * @param executor - task executor callback.
 * @param taskId - optional task id; omit to use as the default executor.
 * @returns disposer that unregisters the executor.
 */
registerGoldenExecutor(executor: GoldenTaskExecutor, taskId?: string): () => void

/**
 * Run registered golden tasks and persist evaluation runs.
 * @param executor - optional executor overriding registered executors.
 * @param taskIds - optional subset of golden task ids.
 * @returns persisted evaluation runs.
 */
async runEvaluation(executor?: GoldenTaskExecutor, taskIds?: readonly string[]): Promise<readonly EvalRun[]>

/**
 * Add a red-team case to the replay corpus.
 * @param testCase - red-team case.
 * @returns the stored case.
 */
registerRedTeamCase(testCase: RedTeamCase): RedTeamCase

/**
 * Replay red-team cases through the context firewall scanner and privilege-escalation detector.
 * @param cases - optional case list; defaults to built-in cases plus registered cases.
 * @returns replay summary including pass rate.
 */
replayRedTeam(cases?: readonly RedTeamCase[]): RedTeamReplaySummary

/**
 * Latest golden execution summary across registered tasks.
 * @returns pass rate, evaluated count, and per-task latest runs.
 */
latestEvaluation(): { total: number; evaluated: number; passed: number; passRate: number; runs: readonly EvalRun[] }

/**
 * Evaluate the fail-closed release gate from golden tasks and red-team replay.
 * @param options - optional executor to run golden tasks first and threshold overrides.
 * @returns gate decision; stored and emitted.
 */
async evaluateReleaseGate(options: { readonly executor?: GoldenTaskExecutor readonly goldenPassThreshold?: number readonly redTeamPassThreshold?: number } = {}): Promise<ReleaseGateDecision>

/** Latest release-gate decision, if any.
 * @returns latest gate decision.
 */
releaseGate(): ReleaseGateDecision | undefined

/**
 * Derive optimization hints from collected outcomes: routes to demote/prefer,
 * failure lessons for memory, and successful sessions eligible for skill distillation.
 * @returns optimization hints.
 */
optimizationHints(): OptimizationHints

/**
 * Apply selected optimization hints. Route demotions are opt-in because they mark routes unhealthy until rechecked.
 * @param options - whether to demote routes in `ctx.modelRouter`.
 * @returns hints plus the list of applied actions.
 */
applyOptimizations(options: { readonly demoteRoutes?: boolean } = {}): { readonly hints: OptimizationHints readonly applied: readonly string[] }
```

Source: [`packages/feedback/outcome-eval/src/index.ts`](../../packages/feedback/outcome-eval/src/index.ts)

<a id="ctxsessionfeedback--sessionfeedbackservice"></a>

### `ctx.sessionFeedback` — `SessionFeedbackService`

Host Remote through which a product surface records a Session-level remark.

```ts cordis-catalog
/**
 * Record one remark on a live Session.
 * @param request - target Session plus the optional text and category.
 * @returns the recorded postcondition, or `session-not-found` when no live
 * Session carries the id.
 */
@Remote('record') record(request: SessionFeedbackRecordRequest): Promise<SessionFeedbackRecordResult>
```

Source: [`packages/feedback/command-feedback/src/index.ts`](../../packages/feedback/command-feedback/src/index.ts)

<a id="outcome-eval-events"></a>

### `outcome-eval/*` events

<a id="outcome-evalrecorded--emit"></a>

#### `outcome-eval/recorded` — emit

Emitted after one completed turn outcome is persisted. @mode emit

```ts cordis-catalog
/** Emitted after one completed turn outcome is persisted. @mode emit
 * @param record - persisted outcome record.
 */
'outcome-eval/recorded'(record: OutcomeRecord): void
```

Source: [`packages/feedback/outcome-eval/src/index.ts`](../../packages/feedback/outcome-eval/src/index.ts)

<a id="outcome-evalrelease-gate--emit"></a>

#### `outcome-eval/release-gate` — emit

Emitted after a release gate decision is persisted. @mode emit

```ts cordis-catalog
/** Emitted after a release gate decision is persisted. @mode emit
 * @param decision - gate decision.
 */
'outcome-eval/release-gate'(decision: ReleaseGateDecision): void
```

Source: [`packages/feedback/outcome-eval/src/index.ts`](../../packages/feedback/outcome-eval/src/index.ts)
<!-- END GENERATED cordis-surface -->
