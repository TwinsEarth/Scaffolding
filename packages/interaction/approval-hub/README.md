---
description: "Unified approval hub across desktop, Web, IM, and ACP: one pending record, cross-channel decisions, one-shot grants, expiry, and audit replay."
kind: "package-reference"
---

# @deepseek-ai/dsh-approval-hub

English | [中文](README.zh.md)

## Summary

This plugin provides `ctx.approvalHub`. It intercepts the `approval/request` waterfall, stores one durable pending record per deduplication key, broadcasts the request to registered desktop, Web, IM, or ACP channels, and lets the first decision from any channel settle the request globally. One-shot grants bind the session, tool, call, parameters hash, and expiry; unresolved requests are rejected on restart or timeout, and every transition is appended to a replayable audit log.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `ApprovalHubService` on a host with `dataDir` pointing at the shared approval state directory. Channels call `registerChannel({ id, present })`; UI or bots call `decide(id, outcome, actor)` and `handle` hooks call `consumeGrant(...)` with the session, tool, and parameters hash. When no channel is registered and `allowLegacyFallback` is enabled, the hub falls back to the previous `next()` path.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- `src/index.ts` implements the waterfall hook, dedupe-keyed pending table, channel broadcast, one-shot grants, restart/TTL rejection, parameter hashing from `tool/call` events, and `auditLog()` / `replayAudit()`.
- `tests/approval-hub.spec.ts` covers cross-channel single pending, first-wins decisions, grant binding and expiry, parameter hashing, audit replay, TTL rejection, and restart recovery.

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

Channel presentation is a UI/bot adapter responsibility; the hub provides the platform-neutral pending record and decision contract.

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
