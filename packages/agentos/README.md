---
description: "Scaffold AgentOS v3.2.1 package group: domain libraries and host plugin for the agent-universe permission preset, token budgets, sandbox routing, and Universe tools."
kind: "package-group"
---

# agentos/ — AgentOS native framework packages

English | [中文](README.zh.md)

## Summary

The `agentos/` group implements the Scaffold v3.2.1 AgentOS native design framework: eight domain libraries for core primitives, token budgets, policy gates, sandbox routing, task and credit mesh, cross-user network consent, the Universe controller, and the Personal Agent Mesh control plane, plus the Cordis host plugin that mounts them into Scaffold Desktop and the default `scaffold` profile behind G0–G3 feature flags.

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)
- [Dev Note](#dev-note)

<a id="packages"></a>
## Packages

| Package | Role |
|---|---|
| [`agentos-core`](agentos-core/README.md) | Core errors, G0–G3 feature flags, hashing, redaction, and audit ledger |
| [`agentos-token`](agentos-token/README.md) | Token first-run confirmation, daily/task budgets, Flash routing, and ledger |
| [`agentos-policy`](agentos-policy/README.md) | Deterministic policy classification, fiat ban, approval store, and capability catalog |
| [`agentos-sandbox`](agentos-sandbox/README.md) | Container, wengcheng, and local snapshot sandbox providers and routing |
| [`agentos-task-mesh`](agentos-task-mesh/README.md) | Task envelopes, leases, deterministic checks, and credits-only rewards |
| [`agentos-network`](agentos-network/README.md) | Explicit cross-user NetworkConsent, signed envelopes, and quarantine |
| [`agentos-universe`](agentos-universe/README.md) | Universe controller, 27 main-agent tools, mission service, and W2M bridge |
| [`agentos-mesh`](agentos-mesh/README.md) | Personal Agent Mesh control plane: commander identity, leader leases, hash-chained log, placement, proactive intents, capability seam, and approvals |
| [`agentos-memory`](agentos-memory/README.md) | Layered Agent Memory: write pipeline, security isolation, rebuildable indexes, lifecycle management, context engineering, and evolution |
| [`agentos-teamagent`](agentos-teamagent/README.md) | TeamAgent team-level AI coding-agent fleet control plane: executors, roles, SOPs, sandboxes, chat, delivery, schedules, insights, RSI and local host installation |
| [`agentos`](agentos/README.md) | Cordis host plugin mounting tools, hooks, and `agent-universe` live preset |

<a id="related-documentation"></a>
## Related documentation

- [Permission presets](../interaction/permission-presets/README.md) — `registerLivePreset` and admission hooks used by `agent-universe`.
- [AgentOS bundle](../bundle/agentos-bundle/README.md) — profile bundle layer for Scaffold Desktop and `scaffold`.
- [Package group map](../README.md) — all workspace package groups.

<a id="dev-note"></a>
## Dev Note

Keep the ten domain packages free of Cordis `apply` entry points; only `packages/agentos/agentos` is a Cordis plugin.
