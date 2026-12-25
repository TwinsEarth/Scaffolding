---
description: "AgentOS task mesh: local task envelopes, leases, deterministic checks, merge receipts, and credits/quota-only reward settlement."
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-task-mesh

English | [中文](README.zh.md)

## Summary

Coordinate tasks through envelopes, leases, result digests, deterministic verification, and merge records backed by SQLite. Rewards settle only in internal credits and quota; fiat payment, cash-out, or withdrawal fields are rejected instead of creating any monetary liability. Double-settlement and forged receipts are blocked by lock IDs and balance checks so credits cannot be minted from nothing.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Instantiate `TaskMesh` over a local database directory and use `CreditLedger` for reward locks and settlement. Create tasks with non-monetary `CreditReward` values and verify result digests with a `DeterministicCheckRunner` before merging.

### When to choose it

Choose this package when agent teams or universe missions need auditable task ownership, deterministic acceptance checks, and internal credit rewards. Do not connect it to fiat payment gateways: monetary settlement paths do not exist by design and are explicitly denied.

### Key exports

- **`TaskMesh`** — task creation, lease claims, result submission, deterministic checks, merges, and disputes.
- **`CreditLedger`** — credit balances, reward locks, idempotent settlement, and double-entry style receipts.
- **`SqliteStore`** — local SQLite persistence for tasks, locks, and credit ledger entries.
- **`computeResultDigest`** — canonical result digest binding task result to lease and scope.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

Reward locks pin a payer balance and lock identifier until settlement or release. Settlement deducts the locked reward from the payer balance and credits the assignee exactly once; repeat settlement with the same lock returns the recorded receipt without moving balances again. Any reward payload carrying fiat currency units or cash-out requests is rejected up front so external bounties remain credits/quota-only.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Barrel re-export of mesh, credit ledger, SQLite store, and shared types. |
| [`src/mesh.ts`](src/mesh.ts) | `TaskMesh` lifecycle, deterministic verification, and merge logic. |
| [`src/credits.ts`](src/credits.ts) | `CreditLedger` locking, settlement, and balance invariants. |
| [`src/db.ts`](src/db.ts) | `SqliteStore` durable tables and transaction helpers. |
| [`src/types.ts`](src/types.ts) | Task envelope, lease, reward, lock, receipt, and dispute types. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

See how policy and universe services use task mesh records.

- [AgentOS policy gate](../agentos-policy/README.md) — hard-denies fiat payments before any reward or task action.
- [AgentOS Universe](../agentos-universe/README.md) — binds mission steps and tool calls to task mesh execution.
- [AgentOS network](../agentos-network/README.md) — handles external peer messaging with cross-user consent gates.

-----

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These constraints govern task and credit semantics. They are current package boundaries.

- **Credits are non-monetary** — credits and quota have no fiat conversion, withdrawal, or payout path.
- **Single-process SQLite store** — persistence is local SQLite; there is no multi-region consensus or external payment ledger.
- **Deterministic checks must be supplied by the caller** — the mesh runs registered check runners rather than judging semantic quality with an LLM.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Regression tests cover the settlement invariant that payer balance decreases by the exact locked amount on settle.

</details>
