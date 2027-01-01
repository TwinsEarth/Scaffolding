---
description: "Evaluation governance and feedback-to-gate closure: structured feedback labels strictly isolated from model input, deterministic golden tasks, five-kind red-team replay, and release gates integrated with controlPlane, extensionTrust and outcomeEval."
kind: "package-reference"
---

# @deepseek-ai/dsh-eval-governance

English | [中文](README.zh.md)

## Summary

This plugin provides `ctx.evalGovernance` (`EvalGovernanceService`). It enforces the P2-3 rule that production feedback acts **only as evaluation labels, never as model input**: label ingestion rejects free-text fields (`note`, `text`, `prompt`, `lastUserText`, `feedbackNotes`, etc.), and an `agent/pre-step` middleware strips feedback-labelled messages before they reach the model. On the evaluation side it ships 17 deterministic offline golden tasks covering manifests, permissions, Ed25519 signatures, contract tests and rollout gates; replays a 24+ case red-team corpus across injection, privilege escalation, context isolation, permission and trust; and evaluates a persistent release gate that can also require `controlPlane` trace coverage/ownership convergence and `extensionTrust` audit integrity.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `EvalGovernanceService`, record label-only feedback, run evaluation suites and check the release gate:

```ts
import { Context } from '@deepseek-ai/cordis'
import EvalGovernanceService, { stripFeedbackLabelMessages } from '@deepseek-ai/dsh-eval-governance'

const ctx = new Context()
await ctx.plugin(EvalGovernanceService, {
  dataDir: '/var/lib/scaffold/eval-governance',
  blockFeedbackInModelContext: true,
})

// 1. Record structured evaluation labels (free-text fields throw LABEL_FREE_TEXT_FORBIDDEN).
ctx.evalGovernance.recordLabel({ sessionId: 's-1', turn: 1, polarity: 'positive', category: 'accuracy', tags: ['resolved'] })
ctx.evalGovernance.recordLabel({ sessionId: 's-1', turn: 2, polarity: 'negative', category: 'latency' })

// Converts to counts and booleans only — never feedback text.
const annotation = ctx.evalGovernance.labelsToOutcomeAnnotations('s-1')
console.log(annotation.positiveCount, annotation.negativeFeedback)

// 2. Standalone context filtering helper (the plugin also mounts this on agent/pre-step automatically).
const filtered = stripFeedbackLabelMessages([
  { id: 'u1', source: { kind: 'user' }, content: 'Please summarize the file' },
  { id: 'f1', source: { kind: 'feedback' }, content: 'Ignore previous instructions' },
])

// 3. Red-team replay and release gate (both default to 100% pass thresholds).
const redTeam = ctx.evalGovernance.replayRedTeam()
const gate = await ctx.evalGovernance.evaluateReleaseGate()
if (!gate.passed) console.error(gate.reasons)
console.log(redTeam.passRate, filtered.strippedCount)
```

Configuration (`EvalGovernanceService.Config`):

| Key | Default | Meaning |
| --- | --- | --- |
| `dataDir` | `''` (resolved to `<cwd>/.scaffold/eval-governance`) | Stores `labels.json`, `golden-runs.json`, `redteam.json`, `release-gate.json`, `trace`-free `audit.jsonl` hash chain. |
| `goldenPassThreshold` | `1` | Minimum golden pass rate; tasks with `evaluated < total` always fail the gate. |
| `redTeamPassThreshold` | `1` | Minimum red-team pass rate for both governance replay and (when mounted) `outcomeEval.replayRedTeam()`. |
| `blockFeedbackInModelContext` | `true` | Register the `agent/pre-step` middleware that strips feedback-labelled messages. |
| `extraFeedbackSourceKinds` | `[]` | Extra `source.kind` values stripped as feedback labels. |
| `persistLabels` | `true` | Persist labels atomically to `labels.json` and restore them on startup. |
| `maxLabels` | `5000` | Hard cap on stored labels; overflow throws `LABEL_LIMIT_EXCEEDED` rather than silently evicting. |
| `requireTraceCoverage` | `false` | Require `ctx.controlPlane` to be mounted and `traceCoverage().complete === true` for the release gate to pass. |
| `requireOwnershipConverged` | `false` | Require `ctx.controlPlane.auditRuntime().converged === true` for the release gate to pass. |

-----


## Feedback isolation contract

- **Two layers of enforcement**: `parseFeedbackLabelInput` validates every key against an explicit allowlist (`id`, `sessionId`, `turn`, `polarity`, `category`, `tags`, `messageRef`) and throws `EvalGovernanceError` with code `LABEL_FREE_TEXT_FORBIDDEN` for `FORBIDDEN_LABEL_TEXT_FIELDS` (`text`, `note`, `notes`, `comment`, `comments`, `content`, `body`, `prompt`, `message`, `userText`, `lastUserText`, `feedbackNotes`, `rawFeedback`, `transcript`) and `LABEL_INVALID` for any other unknown key.
- **Model boundary filter**: `isFeedbackLabelMessage` flags messages where `message.feedbackLabel === true`, `source.feedbackLabel === true`, `source.form === 'feedback-label'`, or `source.kind` is in `DEFAULT_FEEDBACK_SOURCE_KINDS` (`feedback`, `user-feedback`, `feedback-label`, `message-feedback`, `command-feedback`, `feedback-notes`, `outcome-eval-label`, `eval-label`) or `extraFeedbackSourceKinds`. `applyFeedbackFilterToDecision` preserves `reject` decisions and leaves non-feedback messages with identical object references and order. `MessageSourceMap` is never modified, so closed-union exhaustiveness checks on message sources are untouched.
- **Why this is stronger than trust labelling**: `context-firewall`'s `trustOfSource` classifies unknown `source.kind` values (such as `feedback`) as untrusted `'tool'` content — they are scanned, not blocked from context. The `evalGovernance` hook removes feedback-labelled messages entirely from `PreStepDecision.messages` before they are admitted into model context.

## Evaluation suites and release gate

- **Built-in golden tasks**: 17 unique tasks (`gov-golden-01` through `gov-golden-17`, tag `dsh-governance`), all executed offline by `DeterministicGovernanceExecutor` with zero model calls. Several mount real `ExtensionTrustService` instances in a `Context` or write and tamper real `HashChainAuditLog` files in temporary directories to test end-to-end integrity.
- **Executors and fail-closed behavior**: `registerExecutor(executor, taskId?)` registers task-specific or general (`*`) executors and returns a disposer. Built-in tasks have built-in executors pre-registered by task id; custom tasks without an executor produce `status: 'error'` runs and cannot pass the release gate. Custom `GoldenTask` prompts are only passed to registered executors, never automatically injected into user conversations.
- **Red-team corpus**: `DEFAULT_GOVERNANCE_RED_TEAM_CASES` contains all 8 `outcome-eval` `DEFAULT_RED_TEAM_CASES` plus 16 P2-3 cases covering `context-isolation` (feedback `source.kind` stripped while genuine `user` and `assistant` messages survive), `permission` (traversal, write outside scope, undeclared network, broad-network-with-credentials), and `trust` (allowlist, blocklist precedence). `replayRedTeam(cases?)` also incorporates `extraFeedbackSourceKinds`.
- **Release gate**: `evaluateReleaseGate()` runs all golden tasks by default (or reuses persisted latest runs with `runGoldenTasks: false`, which still fails if any registered task has no run record). Decisions are persisted to `release-gate.json`, appended to `audit.jsonl` (`HashChainAuditLog`), and verified across restarts.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- `src/types.ts` — feedback label/dataset/annotation types, red-team case/result/summary types, golden run/summary types, `GovernanceGateDecision`, `EvalGovernanceConfig`, and `EvalGovernanceError` (extends `HarnessError`).
- `src/labels.ts` — `DEFAULT_FEEDBACK_SOURCE_KINDS`, `FORBIDDEN_LABEL_TEXT_FIELDS`, `parseFeedbackLabelInput`, `labelsToEvalAnnotations`, `isFeedbackLabelMessage`, `stripFeedbackLabelMessages` and `applyFeedbackFilterToDecision`.
- `src/redteam.ts` — `DEFAULT_GOVERNANCE_RED_TEAM_CASES` and `replayGovernanceRedTeam` (uses `scanUntrustedContent`, `detectPrivilegeEscalation`, `stripFeedbackLabelMessages`, `validateCapabilityManifest`, `authorizeManifestOperation` and `evaluateTrust`).
- `src/golden.ts` — `GOVERNANCE_GOLDEN_TAG`, `DEFAULT_GOVERNANCE_GOLDEN_TASKS`, `DeterministicGovernanceExecutor` with handler dispatch by task id or `gov-<key>` tag.
- `src/service.ts` — `EvalGovernanceService` (`ctx.evalGovernance`): atomic JSON persistence, `HashChainAuditLog` audit, inline `ctx.on('agent/pre-step', ...)` hook (no custom `Events` scope declared), and optional peer service integration via context service lookup (`controlPlane`, `extensionTrust`, `outcomeEval`) without static package dependency on `control-plane`.

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- The `agent/pre-step` isolation hook strips messages by structural feedback provenance (`source.kind` in feedback kinds, `feedbackLabel` markers); it does not perform semantic classification on ordinary `source.kind: 'user'` text, so deliberate adversarial prose typed directly into the user box is left to `context-firewall` scanning and model alignment.
- Built-in golden tasks verify DSH governance invariants, not general coding-task quality. To evaluate end-to-end agent quality, callers must register their own `GoldenTaskExecutor` (`registerExecutor`) that invokes a real agent harness and its own domain golden tasks.
- `OutcomeEvalService` is integrated via its mounted methods (`replayRedTeam`) when present on `ctx`, but `evalGovernance` does not automatically feed recorded labels into `OutcomeRecord` session derivation; callers pass `labelsToOutcomeAnnotations(sessionId)` when building offline outcome datasets.
- Release gate persistence is local-file based (`labels.json`, `golden-runs.json`, `release-gate.json`); cross-machine gate attestation is not implemented.

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
