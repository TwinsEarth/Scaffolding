---
description: "Model router 2.0: explicit-selection-first routing, constraint-based selection, failure fallback and circuit breaking, explainable decisions, and a cross-session cost ledger."
kind: "package-reference"
---

# @deepseek-ai/dsh-model-router

English | [中文](README.zh.md)

## Summary

This plugin provides `ctx.modelRouter`. It listens to the `llm/stream` waterfall without replacing provider adapters. A user-explicit provider and model always wins; otherwise configured routes are filtered by capabilities, context window, cost, and latency, and auxiliary tasks can use the cheapest eligible route. When a provider fails with a retryable rate-limit, quota, server, transport, or timeout error before producing visible output, the router falls back according to configuration and opens a circuit after repeated failures. Every selection, fallback, and circuit-open decision is recorded; token usage is priced into a durable ledger covering all sessions.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `ModelRouterService` with `routes`, `fallbacks`, and `dataDir`. Call `resolveRoute(...)` or `selectAuxiliary(...)` for explicit routing decisions, `setRouteHealth(...)` to feed external health checks, and inspect `decisions()`, `ledger(...)`, and `costSummary()` for explainability and cost reporting.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- `src/index.ts` implements the `llm/stream` hook, explicit-first and constraint route selection, retryable failure classification, fallback re-entry guard, circuit breaker, decision JSONL log, and per-route cost ledger.
- `tests/model-router.spec.ts` covers explicit priority, constraint selection, auxiliary routing, 429 fallback, non-retryable and partial-output errors, circuit opening, health-check failures, and cross-session cost accounting.

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

The router routes and accounts; provider adapters, `token-meter`, and `auxiliary-model` keep their existing responsibilities and are not replaced.

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
