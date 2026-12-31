---
description: "Feedback and telemetry outcome dataset, golden-task evaluation, red-team replay, fail-closed release gate, and optimization hints for routing, memory, and skill distillation."
kind: "package-reference"
---

# @deepseek-ai/dsh-outcome-eval

English | [中文](README.zh.md)

## Summary

This plugin provides `ctx.outcomeEval`. It turns session feedback, approvals, tool results, model-router decisions, and costs into a durable per-turn outcome dataset, replays golden tasks and context-firewall red-team cases, persists a fail-closed release-gate decision, and returns optimization hints for route demotion and skill distillation.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `OutcomeEvalService` with a `dataDir`. Register golden tasks and an executor, then call `runEvaluation()`, `replayRedTeam()`, and `evaluateReleaseGate()`. `optimizationHints()` and `applyOptimizations({ demoteRoutes: true })` feed outcomes back to `ctx.modelRouter` and eligible positive sessions are offered to `ctx.skillLearning` as candidates; nothing is published automatically.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- `src/index.ts` records outcomes from global `session/event` listeners and model-router decision/cost events, persists `state.json`, runs golden tasks, replays red-team cases through `scanUntrustedContent` and `detectPrivilegeEscalation`, evaluates the release gate, and computes optimization hints.
- `tests/outcome-eval.spec.ts` covers dataset collection and restart persistence, failing/passing release gates with red-team replay, optimization hints with explicit route demotion, and automatic skill candidate extraction.

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

Golden-task execution requires a caller-supplied or registered executor; route demotions are opt-in and never applied implicitly.

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
