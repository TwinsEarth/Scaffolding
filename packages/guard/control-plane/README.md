---
description: "Control plane convergence and unified trace: one authoritative owner per schedule, approval, sandbox and memory domain, delegation-chain and runtime audit, and a seven-domain trace store with W3C context and secret redaction."
kind: "package-reference"
---

# @deepseek-ai/dsh-control-plane

English | [中文](README.zh.md)

## Summary

This plugin provides `ctx.controlPlane` (`ControlPlaneService`). It converges the four control domains — `schedule`, `approval`, `sandbox` and `memory` — onto one authoritative owner each, registers gateways and adapters strictly as delegates whose chains must terminate at the domain authority, and maintains a hash-chained audit trail. It also implements the P2-3 unified trace specification covering `turn`, `step`, `tool`, `model`, `memory`, `approval` and `delivery` with W3C Trace Context propagation, automatic secret redaction, JSONL persistence and domain-coverage checks.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `ControlPlaneService` with a persistent data directory and audit live runtime convergence:

```ts
import { Context } from '@deepseek-ai/cordis'
import ControlPlaneService, { formatTraceparent, parseTraceparent } from '@deepseek-ai/dsh-control-plane'

const ctx = new Context()
await ctx.plugin(ControlPlaneService, { dataDir: '/var/lib/scaffold/control-plane' })

// 1. Four domains each have exactly one authority.
const scheduleSpec = ctx.controlPlane.specification('schedule')
console.log(scheduleSpec.authorityId) // 'dsh:schedule'

// 2. Adapters/gateways delegate upward; only the authority itself passes assertAuthoritative.
ctx.controlPlane.assertAuthoritative('approval', 'dsh:approval-hub')
// Throws ControlPlaneError with code NOT_AUTHORITY and writes an authority.denied audit record:
// ctx.controlPlane.assertAuthoritative('approval', 'dsh:user-approval')

// 3. Register an external memory provider under the federation gateway (NOT as a second local authority).
ctx.controlPlane.registerParticipant({
  domain: 'memory',
  id: 'external:mem0:tenant-a',
  role: 'adapter',
  delegatesTo: 'scaffold:memory-federation',
  description: 'Mem0 provider scoped to tenant-a',
})
const chain = ctx.controlPlane.delegationChain('memory', 'external:mem0:tenant-a')
// ['external:mem0:tenant-a', 'scaffold:memory-federation', 'agentos:memory']

// 4. Unified trace across the seven domains with W3C propagation.
const turn = ctx.controlPlane.traceSpan('turn', 'user-turn', { sessionId: 's-1' })
const headers = { traceparent: turn.traceparent() }
const remoteCtx = parseTraceparent(headers.traceparent)
const step = turn.child('step', 'model-step')
const model = step.child('model', 'chat-completions', { apiKey: 'sk-never-store-this' })
model.end('ok')
step.end('ok')
turn.end('ok')
console.log(formatTraceparent({ traceId: turn.traceId, spanId: turn.spanId }), remoteCtx?.spanId)
console.log(ctx.controlPlane.traceCoverage('s-1').missing) // other domains not yet traced
```

Default domain ownership (`DEFAULT_DOMAIN_OWNERSHIP`):

| Domain | Unique authority (`authorityId`) | Runtime service key | Gateways and adapters (`delegatesTo` chain) |
| --- | --- | --- | --- |
| `schedule` | `dsh:schedule` | `ctx.schedule` (`ScheduleService`) | `teamagent:schedule` (`TeamScheduleAdapter`) delegates to `dsh:schedule` |
| `approval` | `dsh:approval-hub` | `ctx.approvalHub` (`ApprovalHubService`) | `dsh:user-approval`, `agentos:policy` and `teamagent:human-gate` delegate to `dsh:approval-hub` |
| `sandbox` | `dsh:sandbox` | `ctx.sandbox` (`SandboxProvider`) | `dsh:execution-broker` and `agentos:sandbox` delegate to `dsh:sandbox` |
| `memory` | `agentos:memory` | `AgentOsRuntime.memory` (`AgentMemorySystem`, no top-level `ctx` key) | `scaffold:memory-federation` (`ctx.memoryFederation`) is the gateway delegating to `agentos:memory`; external providers delegate to the gateway |

Configuration (`ControlPlaneService.Config`):

| Key | Default | Meaning |
| --- | --- | --- |
| `dataDir` | `''` (resolved to `<cwd>/.scaffold/control-plane`) | Directory for `ownership.json`, `trace.jsonl` and hash-chained `audit.jsonl`. |
| `maxInMemoryTraces` | `5000` | Maximum in-memory ring buffer size (minimum 16). |
| `persistTraces` | `true` | Append trace events to `trace.jsonl` and reload them on startup. |
| `redactAttributes` | `true` | Mask sensitive keys, inline tokens and nested payloads in trace attributes. |
| `maxAttributeLength` | `512` | Maximum string length per trace attribute value. |
| `registerDefaults` | `true` | Seed default non-authority participants on first initialization. |

-----

## Ownership invariants

- **Exactly one authority per domain**: registering a second `authority` in the same domain with a different `id` throws `ControlPlaneError` with code `OWNER_CONFLICT`. Changing the authority requires `overrideAuthority(domain, newAuthorityId, reason)` with a non-empty reason, which demotes the previous authority to an adapter delegating to the new authority so existing chains stay convergent, and records an `authority.override` audit entry.
- **Topological delegation chains**: non-authority participants (`gateway` or `adapter`) must declare a non-empty `delegatesTo` pointing to an already-registered participant **in the same domain**. Registration order therefore forms a DAG; cycles, dangling targets and cross-domain hops are impossible and rejected with `OWNER_CONFLICT`, `DELEGATION_ORPHAN` or `INVALID_PARTICIPANT` (maximum chain depth 64).
- **Strict authority semantics**: `isAuthoritative` / `assertAuthoritative` return true only for `role === 'authority'` matching the domain's `authorityId`. Gateways (`scaffold:memory-federation`) and adapters (`teamagent:schedule`, `dsh:user-approval`, `dsh:execution-broker`, etc.) must delegate to the authority rather than becoming a second owner.
- **Runtime audit**: `auditRuntime({ requireMountedAuthorities })` checks per-domain single-authority integrity, chain convergence for every participant and `ctx.<serviceKey>` collisions between participants; with `requireMountedAuthorities: true` it also fails if any authority's declared `ctx` service key is not mounted.

## Trace specification and redaction

- **Domains**: `turn`, `step`, `tool`, `model`, `memory`, `approval`, `delivery` (`REQUIRED_TRACE_DOMAINS`). `traceCoverage(sessionId?)` reports `required`, `observed`, `missing` and `complete`.
- **W3C context**: `formatTraceparent` and `parseTraceparent` validate 32-hex trace ids and 16-hex span ids, reject all-zero ids, `ff` version and uppercase hex, and `TraceSpan.child(...)` propagates `traceId` and `parentSpanId` automatically. Calling `.end()` twice on the same span returns the first recorded event without appending a duplicate.
- **Redaction**: keys matching `token`, `secret`, `password`, `apiKey`, `authorization`, `cookie`, `credential`, `privateKey`, `sessionId` or `signing` become `[REDACTED]`; strings have `sk-*`, `gh*_`, `xox*`, `Bearer`/`Basic` tokens, JWTs and `password=`/`token=` assignments masked and are truncated to `maxAttributeLength`; nested objects/arrays are replaced by a `sha256` digest fingerprint instead of being serialized verbatim.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- `src/types.ts` — `ControlDomain`, `ParticipantRole`, `DomainOwnershipSpec`, `ControlParticipant`, trace types (`TraceDomain`, `TraceEvent`, `TraceSpan`-related options, `TraceCoverage`), `ControlPlaneConfig`, and `ControlPlaneError` (extends `HarnessError`).
- `src/ownership.ts` — `CONTROL_DOMAINS`, `DEFAULT_DOMAIN_OWNERSHIP`, `DEFAULT_ADAPTERS`, `OwnershipRegistry` (topological registration, delegation chain verification, `overrideAuthority`, `audit`), `parseOwnershipSnapshot` and `registryOptionsFromSnapshot` for safe restart recovery.
- `src/trace.ts` — `REQUIRED_TRACE_DOMAINS`, W3C trace id/span id helpers, `redactTraceAttributes`, `TraceSpan` and `UnifiedTraceStore` (bounded ring buffer plus JSONL append and tail reload).
- `src/service.ts` — `ControlPlaneService` (`ctx.controlPlane`): atomic `ownership.json` persistence via temp file + fsync + rename, `HashChainAuditLog` reuse from `dsh-extension-trust` for tamper-evident audit, and trace delegation methods. No custom Cordis `Events` scope or `MessageSourceMap` merge is declared.

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- `ctx.controlPlane` records and enforces ownership declarations when callers ask it (`isAuthoritative`, `assertAuthoritative`, `registerParticipant`) and audits runtime mounting, but it does not automatically rewrite internal calls inside `ScheduleService`, `ApprovalService` or `AgentOsRuntime` to route through `approvalHub` or `ctx.sandbox`. Wiring each subsystem's call sites to the authority is a separate integration step.
- Ownership and audit persistence use local atomic file rename and a single-process JSONL hash chain; multi-process concurrent writers to the same `dataDir` are not coordinated by a file lock here.
- The trace store writes local `trace.jsonl` files and does not by itself export OTLP spans to the OpenTelemetry collector (`packages/telemetry/otel`); bridging `TraceEvent` to an OTLP exporter requires a caller-supplied sink.

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
