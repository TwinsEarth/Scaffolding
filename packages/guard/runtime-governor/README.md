---
description: "Runtime budget and convergence governor: per-turn and per-session limits, 70%/90% warnings, graceful stop summaries, and combined-hash no-progress detection."
kind: "package-reference"
---

# @deepseek-ai/dsh-runtime-governor

English | [中文](README.zh.md)

## Summary

This plugin bounds an agent run with per-turn and per-session budgets for steps, wall-clock time, tokens, estimated cost, tool calls, consecutive failures, and no-progress loops. At 70% and 90% of a budget it injects a model-visible `runtime-warning` message and a `runtime/budget-warning` session event; when a budget is exceeded it cancels the turn gracefully with a persisted state summary and termination reason. Ledger events make resume and continuation idempotent, and the optional `agentosTokenBudget` policy extends AgentOS token task/day limits to ordinary sessions.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount the plugin on a host with the agent loop active. All limits and warning thresholds have defaults; override them in configuration:

- `maxStepsPerTurn`, `maxStepsPerSession`, `maxWallClockMsPerTurn`, `maxWallClockMsPerSession`
- `maxTokensPerTurn`, `maxTokensPerSession`, `maxCostUsdPerTurn`, `maxCostUsdPerSession`
- `maxToolCallsPerTurn`, `maxToolCallsPerSession`, `maxConsecutiveFailures`, `noProgressThreshold`
- `warnThresholds` defaults to `[0.7, 0.9]`
- `agentosTokenBudget` enables AgentOS token task/day limits for ordinary sessions

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-runtime-governor) documents every accepted field.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- `src/index.ts` implements budget checks, warning injection, wall-clock cancel timers, ledger persistence, resume restoration from `runtime/ledger` events with `attemptId` deduplication, and combined `tool/arguments/result/goal/todo` hashing for no-progress detection.
- `packages/guard/runtime-governor/tests/runtime-governor.spec.ts` covers thresholds, infinite loops, repeated failures, no-progress detection, exact ledger accounting, wall-clock cancellation, ordinary-session AgentOS token budgets, and remount restoration without double charging.

</details>

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
