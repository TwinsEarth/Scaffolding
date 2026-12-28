---
description: "Scaffold main communication layer for agent messaging, external gateway access, audit verification, and Rattle proof gates."
kind: "package-reference"
---

# `@deepseek-ai/dsh-comm`

English | [中文](README.zh.md)

Scaffold Main Communication Layer (MCL): internal agent-to-agent protocol, external SDK gateway, shared audit chain, and Rattle proof gate.

This package is a Scaffold addition (not part of upstream `deepseek-harness`). It depends only on `@deepseek-ai/cordis` and Node built-ins.

## Summary

Use `@deepseek-ai/dsh-comm` to give a Scaffold composition an in-process agent communication layer. It provides tree-scoped routing, an externally gated SDK gateway, tamper-evident audit logs, and Rattle proof verification with promotion controls.

## Table of Contents

- [What is inside](#what-is-inside)
- [Mount](#mount)
- [External permission tiers](#external-permission-tiers)
- [Rattle proof gate](#rattle-proof-gate)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

## What is inside

| Module | Purpose |
| --- | --- |
| `types.ts` | Wire types, protocol ids (`scaffold.comm/1`, `scaffold.proof/1`), policy defaults |
| `errors.ts` | Stable `COMM_*` / `EXT_*` error codes and `CommError` |
| `audit.ts` | Canonical JSON, SHA-256 hash-chained `AuditLog`, `verifyAuditChain` |
| `protocol.ts` | Envelope validation/construction and tree authorization helpers |
| `hub.ts` | In-process `CommHub`: peer registry, unicast/broadcast routing, request/response correlation, rate/peer/pending limits, audit |
| `external.ts` | `ExternalGateway`: tiered/scoped/session-limited SDK methods, JSON-RPC 2.0 adapter, default bounded catalog |
| `proof-gate.ts` | `evaluateProofGate`, `createProofRef`, `RattleProofBundle` — "proof closed before promotion" |
| `rattle.ts` | `RattleVerifier`: real `rattle`/`antt`/`x86-run` subprocess provider, version probe, allowed roots, compile cache, timeout/abort, audit |
| `rattle-gate.ts` | Deterministic G0–G2 gate orchestration, independent proof-gate re-evaluation, report/manifest pinning, and CLI profile validation |
| `rattle-tools.ts` | Model-facing tool definitions: `rattle_status`, `rattle_contract`, `rattle_compile`, `antt_check`, `x86_model_check`, `rattle_prove`, `comm_send`, `comm_peers` |
| `index.ts` | Cordis `CommService` exposing `ctx.comm`; registers tools, hooks, subagent bridge, and `promoteCandidate` promotion gate |

## Mount

```ts
import { Context } from '@deepseek-ai/cordis'
import CommService from '@deepseek-ai/dsh-comm'

const ctx = new Context()
await ctx.plugin(CommService, {
  policy: { maxHops: 8, allowPeerMessaging: true },
  externalMaxCallsPerMinute: 120,
})
ctx.comm.registerPeer({ peerId: 'tree-1', treeId: 'tree-1', role: 'lead' })
```

`ctx.comm` exposes `hub`, `external`, `registerPeer`, `send`, `request`, `respond`, `registerExternalMethod`, `invokeExternal`, `auditLog`, and `verifyAuditChain`.

## External permission tiers

`observe` < `session` < `mutate` < `admin`. A principal passes a method only when its tier is at least the method's tier, every required scope is held (or `*`), its per-minute rate window is not exhausted, and session-scoped handlers accept its `allowedSessions` allowlist.

Default catalog: `comm.ping` (observe), `comm.peers.list` (observe, `comm.read`), `comm.audit.tail` (observe, `comm.audit`), `comm.inbox.read` (session, `comm.read`), `comm.message.send` (session, `comm.send`).

## Rattle proof gate

`evaluateProofGate(bundle, policy)` returns `{ allowed, violations, bundleHash? }`. Promotion is allowed only when the bundle protocol is `scaffold.proof/1`, the source hash is a SHA-256 hex digest, the toolchain is pinned, at least one proof obligation exists and all are `proved`, `antt === 'proved'`, and (unless `requireX86Model: false`) `x86Model === 'verified'`. The recorded environment must be `x86_64` with `abi: 'none'` and match `expectedEnvironment` when given. `createProofRef(bundle)` produces the compact `CommProofRef` carried on envelopes.

`CommService` registers the tools through the `tools` capability seam and hooks `tools/pre-execute` (allowed-root policy), `tools/post-execute` (red-gate blocking and failure records), `agent/pre-step` (contract injection), and `agent/turn-stopping` (bounded steer on proof failure). It listens to `subagent/start`/`subagent/end`/`agent/disposed` to bridge messages between `CommHub` and the DSH runtime. `promoteCandidate(...)` re-evaluates the proof bundle, contract match, and environment configuration before promotion, and detects source-hash drift when `sourcePath` is given. Without `rattle.environment`, proving and promotion fail closed. The bundled `rattle` skill guides models through `rattle_status` → contract → proved compile → AnTT/x86-model → `rattle_prove` and the `rattle:verify` gate CLI; the CLI reads a PVE/ANOLISA profile (`scripts/rattle/profiles/pve-anolisa.example.json`), evaluates G0–G2 with an independent proof-gate re-check, writes `rattle-gate-report.json` plus `rattle-gate-manifest.json` pinning the report/config bytes, and reports G3 performance evidence as `not-evaluated`. See `docs/MCL-RATTLE.zh.md`.

## Model Experience

### Communication and Rattle tool registration

#### What the model sees

The host's tool registry receives the eight tool definitions (`rattle_status`, `rattle_contract`, `rattle_compile`, `antt_check`, `x86_model_check`, `rattle_prove`, `comm_send`, `comm_peers`) when `CommService` mounts, and the bundled `rattle` skill ships the workflow the model should follow. Pre-step hooks may inject a Rattle proof contract into the prompt, while post-execute hooks block failed proofs and return bounded failure text. The host owns prompt assembly and all model calls.

#### Token effect

Tool schemas and pre-step contract text consume input tokens only when the host registers them in a session. `rattle_status` returns small bounded readiness records; `comm_send` and `comm_peers` return bounded message and peer summaries; proof-tool failures return the short diagnostic string produced by `toolFailureText`, not raw compiler logs.

#### KV Cache effect

The package adds no per-turn prompt suffix of its own. Tool schemas are placed by the host in its normal tool-definition prefix, and pre-step contract injection can change the prompt prefix when the active contract changes; retry steering from failed proofs alters only the final turn context.

## Known Limitations and Deferred Work

- **External Rattle toolchain required** — real proof execution depends on host-installed `rattle`, `antt`, and `x86-run` binaries and configured allowed roots; without them proving and promotion fail closed. macOS/Windows client packages do not bundle x86-64 Linux Rattle binaries; configure a PVE/ANOLISA worker profile or run `rattle:verify` on the worker.
- **G3 performance gate is external** — the deterministic gate covers G0–G2; Rattle build-speed, incremental-latency, and O3-parity claims are reported as `not-evaluated` until separate benchmark evidence is produced.
- **In-process hub only** — `CommHub` routes peers registered in one process; cross-process transport belongs to the host gateway.

### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This package is a Scaffold addition maintained outside the upstream DeepSeek Harness tree. Keep protocol identifiers, error codes, and audit formats backward compatible; update the bilingual README pair when behavior changes.

</details>
