---
description: "AgentOS policy gate: deterministic action classification, approval grants, capability catalog, fiat-payment bans, and sandbox rewrite plans."
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-policy

English | [中文](README.zh.md)

## Summary

Classify tool and plugin actions deterministically into allow, ask, or deny with typed `AGENTOS_*` reasons. External bounties settle only in credits or quota: fiat payment or cash-out requests are hard-denied with `AGENTOS_FIAT_PAYMENT_FORBIDDEN`, never `ask`. Unknown-source plugin installation is refused with `AGENTOS_PLUGIN_UNKNOWN_SOURCE`, and risky actions can carry a sandbox rewrite plan toward the wengcheng clone.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Pass normalized tool-call facts into `UniversePolicyGate` to get a `PolicyDecision` before execution, and persist explicit user approvals through `ApprovalStore`. Keep `CapabilityCatalog` informed of installed and pre-approved plugins so policy decisions know capability origin.

### When to choose it

Choose this package for deterministic host-side policy checks that must hold regardless of model output or tool arguments. Use it together with the host permission hooks rather than relying on prompt instructions, because hard denials return `deny` with non-overridable `AGENTOS_*` codes.

### Key exports

- **`UniversePolicyGate`** — evaluates policy action requests and returns allow, ask, or hard-deny decisions with reasons.
- **`classifyDeterministic` and `normalizeAction`** — pure action classification, path normalization, and override stripping.
- **`ApprovalStore`** — records and verifies explicit user approval grants scoped to action digests and expiry.
- **`CapabilityCatalog`** — tracks installed and pre-approved plugin capabilities and blocks unknown-source auto-install.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

Normalization strips authority-overriding tool parameters before classification and resolves real paths safely so symlink or path traversal tricks cannot bypass sandbox classification. Fiat payment fields are checked before any approval prompt: requests carrying fiat currency, cash-out, or withdrawal intent return `AGENTOS_FIAT_PAYMENT_FORBIDDEN` as `deny`. Container availability is read only from host runtime facts supplied by the caller, never from tool input fields.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Barrel re-export of gate, classifier, catalog, approval store, and normalizer. |
| [`src/gate.ts`](src/gate.ts) | `UniversePolicyGate` decision orchestration and rewrite planning. |
| [`src/classifier.ts`](src/classifier.ts) | `classifyDeterministic` rules including fiat ban, plugin source, and container checks. |
| [`src/normalize.ts`](src/normalize.ts) | Safe realpath resolution, override stripping, and action normalization. |
| [`src/capability.ts`](src/capability.ts) | `CapabilityCatalog` tracking installed and pre-approved capabilities. |
| [`src/approval.ts`](src/approval.ts) | `ApprovalStore` persistence and verification of user grants. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read adjacent packages for sandbox execution and task-credit settlement.

- [AgentOS sandbox routing](../agentos-sandbox/README.md) — executes approved sandbox rewrite plans in containers or wengcheng.
- [AgentOS task mesh](../agentos-task-mesh/README.md) — settles external-style rewards strictly in credits and quota.
- [AgentOS host plugin](../agentos/README.md) — hooks `tools/pre-execute` into the policy gate.

-----

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These constraints apply to deterministic policy evaluation. They are current boundaries rather than a task backlog.

- **No model reviewer in the gate** — decisions are deterministic rules plus stored approvals; there is no LLM policy adjudicator here.
- **No `tools/pre-execute` argument rewriting** — sandbox offloading uses built-in sandboxed execution tools or sandbox provider routing, not parameter mutation in pre-execute.
- **Container facts are caller-supplied host facts** — this library performs no OS container detection on its own; the host runtime must supply verified isolation facts.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Never convert `AGENTOS_FIAT_PAYMENT_FORBIDDEN` or `AGENTOS_PLUGIN_UNKNOWN_SOURCE` into an approval prompt; tests assert both stay `deny`.

</details>
