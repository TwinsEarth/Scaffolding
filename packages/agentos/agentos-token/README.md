---
description: "Token intelligence for AgentOS: first-run human confirmation, daily and task token budgets, Flash-only model routing, compaction, and usage ledger."
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-token

English | [中文](README.zh.md)

## Summary

Gate AgentOS model calls behind an explicit first-run human confirmation and enforce daily and per-task token budgets with a reserved output allowance. Default policy targets `deepseek-official` / `deepseek-flash` with `10,000,000` daily tokens, `1,000,000` task tokens, `8192` output reserve, and model upgrade disabled. Policy relaxations require fresh confirmation before calls resume. Ordinary chats outside the universe neither trigger nor get blocked by these checks.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Use `TokenPolicyStore` to persist policy state and confirmation status, and call `TokenIntelligence` on model-request paths that belong to an active AgentOS universe. Pass real provider token usage back into the ledger to settle reservations.

### When to choose it

Choose this package when a host needs durable Token consent, budget accounting, and model-upgrade gating without embedding policy in UI code. Call `openTaskBudget` with `requireConfirmed: true` on model execution paths so an unconfirmed policy refuses admission before any provider call is made.

### Key exports

- **`TokenPolicyStore`** — persists policy configuration, policy hash, and first-confirmation state; recomputes `requiresReconfirmation` after policy edits.
- **`TokenIntelligence`** — authorizes model calls, enforces daily/task budgets, and settles or releases token reservations.
- **`ModelRouter`** — selects `deepseek-official` / `deepseek-flash` by default and refuses non-Flash upgrades while `allowModelUpgrade` is false.
- **`TokenLedger` and `Compactor`** — track reservations/usage and compact oversized context deterministically.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

Confirmation binds to the canonical hash of the effective policy (`computeConfigHash`). Any change that relaxes the daily or task token cap, disables the output reserve, enables `allowModelUpgrade`, or widens network scope invalidates the prior confirmation and returns the policy to `unconfigured`. In `unconfigured` state, gated universe model requests are denied with zero provider calls, while ordinary non-universe chat sessions are never routed into this gate.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Barrel re-export of policy store, intelligence, ledger, router, and compactor. |
| [`src/policy.ts`](src/policy.ts) | `TokenPolicyStore`, config validation, hash, and reconfirmation rules. |
| [`src/intelligence.ts`](src/intelligence.ts) | `TokenIntelligence` pre-call authorization and post-call settlement. |
| [`src/ledger.ts`](src/ledger.ts) | `TokenLedger` daily and task budget accounts and reservations. |
| [`src/model-router.ts`](src/model-router.ts) | `ModelRouter` Flash-default routing and upgrade refusal. |
| [`src/compactor.ts`](src/compactor.ts) | Deterministic context compaction and heuristic token estimation. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

See how token policy is wired into host enforcement and universe admission.

- [AgentOS host plugin](../agentos/README.md) — exposes `confirmTokenPolicy` and calls token gates on model pre-execution.
- [AgentOS Universe](../agentos-universe/README.md) — blocks universe entry until Token policy is confirmed.
- [AgentOS policy gate](../agentos-policy/README.md) — enforces sandbox, network, and plugin rules alongside token gates.

-----

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits describe current token-gate scope. They are package constraints rather than a task backlog.

- **Output reserve must stay positive** — budget enforcement rejects configurations that omit a positive `outputReserve` allowance.
- **Usage settlement depends on provider reports** — callers must report real usage tokens to reconcile reserved against actual consumption.
- **Compaction uses heuristic estimates when offline** — token counting uses deterministic heuristics rather than a remote tokenizer service.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Keep model-request count zero while unconfirmed: all tests assert that `TokenIntelligence` refuses before any provider callback runs.

</details>
