---
description: "AgentOS Personal Agent Mesh: commander identity, leader leases, hash-chained event log, heterogeneous placement, proactive observation, capability seam, and unified approvals."
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-mesh

English | [中文](README.zh.md)

## Summary

Control plane for a Personal Agent Mesh: one commander identity, leader-fenced hash-chained event log, heterogeneous node placement, proactive intent evaluation, capability seam routing, and unified approvals. All state persists under a local `personal-mesh` directory while sharing the host audit ledger. Scheduling, approvals, and capability resolution are deterministic and fail closed.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Construct `PersonalAgentMesh` with a data directory and optional audit ledger, then expose it from `AgentOsRuntime.mesh`. Register nodes with the `MeshRegistry`, claim a leader epoch, append redacted events as leader, plan placement, evaluate proactive intents, bind capability providers, and route approvals through `MeshApprovalInbox`.

### When to choose it

Choose this package when multiple devices or isolated workers must share one commander identity, a replayable fact stream, capability isolation, and a single approval queue. Do not use it as a consensus protocol for concurrent writers: the event log is single-writer per epoch and rejects forks.

### Key exports

- **`PersonalAgentMesh`** — facade wiring registry, event log, scheduler, proactive engine, capability seam, and approval inbox.
- **`MeshRegistry`** — node registration, trust and heartbeat state, expiration, and leader epoch leases.
- **`MeshEventLog`** — append-only SHA-256 hash-chained JSONL event streams with cursor export/import and forks.
- **`MeshScheduler`** — deterministic placement plans and DAG ordering over eligible nodes.
- **`ProactiveEngine`** — rule matching, deduplication, suppression windows, and token budgets returning intents only.
- **`CapabilitySeam`** — provider bindings and fail-closed filesystem, shell, and CUA resolution.
- **`MeshApprovalInbox`** — G2 approval queue, G3 hard rejection, and single-use digest-bound consumption.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`PersonalAgentMesh` stores `registry.json`, `log.jsonl`, `proactive-state.json`, `approvals.json`, and `capabilities.json` under its `dataDir`. It reuses the host `AuditLedger` for security-relevant transitions. Events are redacted before hashing, the log enforces one writer per leader epoch, and imports reject divergent digests or broken chains. Placement filters nodes by ownership, trust, privacy, capabilities, isolation, load, and latency before deterministic scoring. Capability lookups require absolute paths inside normalized allowed roots and fail closed when no binding matches.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Barrel re-export of the mesh facade and subsystem types. |
| [`src/control.ts`](src/control.ts) | `PersonalAgentMesh` composition, snapshot, and leader-fenced append. |
| [`src/registry.ts`](src/registry.ts) | `MeshRegistry` identity, nodes, trust, leases, and persistence. |
| [`src/log.ts`](src/log.ts) | `MeshEventLog` hash-chained streams, import/export, verification, and forks. |
| [`src/scheduler.ts`](src/scheduler.ts) | `MeshScheduler` placement scoring and DAG plans. |
| [`src/proactive.ts`](src/proactive.ts) | `ProactiveEngine` rules, suppression, and budget state. |
| [`src/capability-seam.ts`](src/capability-seam.ts) | `CapabilitySeam` provider bindings and path containment. |
| [`src/approval-inbox.ts`](src/approval-inbox.ts) | `MeshApprovalInbox` queue states, expiration, and consumption. |
| [`src/types.ts`](src/types.ts) | Shared mesh constants and type definitions. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

See how the host runtime and neighboring AgentOS packages integrate with the mesh.

- [AgentOS host runtime](../agentos/README.md) — mounts `PersonalAgentMesh` as `AgentOsRuntime.mesh` under `<dataDir>/personal-mesh/`.
- [AgentOS core](../agentos-core/README.md) — provides strict error codes, redaction, digests, and the shared audit ledger.
- [AgentOS sandbox](../agentos-sandbox/README.md) — execution isolation tiers that mesh placement and capability bindings reference.

-----

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These constraints bound the v3.2.1 M0 control plane.

- **Local single-process persistence** — registry, log, proactive state, capability bindings, and approvals are local JSON/JSONL files; distributed consensus and remote transport are deferred.
- **No execution or tool layer** — the scheduler emits plans, the proactive engine emits intents, and approvals gate callers; none of them execute actions directly.
- **File permission checks are lexical** — capability path containment normalizes paths lexically and does not resolve symlinks or mount aliases.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Vitest coverage exercises leader fencing, log fork detection and tamper verification, deterministic placement, proactive suppression, capability path escapes, and approval single-use behavior. Multi-device and relay validation remain NOT_RUN at M0.

</details>
