---
description: "AgentOS Agent Memory: layered working and long-term memory with write pipeline, security isolation, rebuildable indexes, lifecycle management, context engineering and evolution."
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-memory

English | [中文](README.zh.md)

## Summary

Layered Agent Memory for AgentOS: session working memory with rolling summaries, durable structured records backed by a hash-chained raw archive, rebuildable keyword/vector/graph indexes, tenant/session/shared-namespace isolation, prompt-injection quarantine, extraction and dedupe/merge/conflict write pipelines, lifecycle management (update, compress, consolidate, forget, restore, rebalance), token-budgeted context engineering, and evolution from task outcomes. It persists under `<dataDir>/agent-memory/` and shares the host audit ledger.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Construct `AgentMemorySystem` with a data directory, optional policy overrides, architecture preset, custom embedder and audit ledger, then expose it from `AgentOsRuntime.memory` or call it directly. Write task inputs through `writeInput` and explicit candidates through `writeCandidate`; retrieve with `retrieve`; assemble model context with `assembleContext`; manage records with `update`, `compress`, `consolidate`, `forget`, `restore`, `promote` and `rebalance`; record outcomes with `evolve`.

### When to choose it

Choose this package when an Agent needs both short-lived session context and durable, verifiable long-term memories with strict tenant isolation, source attribution, deterministic write decisions (dedupe, merge, conflict supersession), lifecycle controls and rebuildable retrieval indexes. Do not use it as a distributed database or a cross-user sharing service.

### Key exports

- **`AgentMemorySystem`** — facade wiring working memory, storage, indexes, security, write pipeline, management, retrieval, context assembly, evolution and cache.
- **`MemoryStore`** — structured `records.json` plus hash-chained `raw.jsonl` archive with snapshot recovery and tamper verification.
- **`MemoryIndexes`** — TF-IDF `KeywordIndex`, deterministic `VectorIndex` with `HashConceptEmbedder`, and one-hop `GraphIndex`; all rebuildable from records.
- **`MemorySecurityGuard`** — tenant/session/shared-namespace authorization, redaction, prompt-injection quarantine and untrusted-source downgrade.
- **`MemoryWriter`** — extraction, exact/near duplicate detection, conflict supersession and merge pipeline.
- **`MemoryManager`** — update, compress, consolidate, forget (logical/physical/TTL/capacity), restore, promote, rebalance and capacity eviction.
- **`MemoryRetriever` / `ContextAssembler`** — keyword/semantic/hybrid reranking, strict token budgets, source-attribution markers and LRU retrieval cache.
- **`MemoryEvolution`** — deterministic outcome feedback, reflection, and episodic/procedural/semantic candidate extraction.
- **`WorkingMemory`** — bounded session window with rolling token-budgeted summary persisted to `working-memory.json`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`AgentMemorySystem` stores `records.json` (structured records with content digests), `raw.jsonl` (append-only hash-chained raw record snapshots; genesis digest is 64 zeros; physical deletion compacts and re-chains it), `working-memory.json` (per-session recent items and rolling summary), and `indexes/{keyword,vectors,graph,meta}.json` under `<dataDir>/agent-memory/`. On open, indexes load only when protocol version, indexed count and generation digest match the structured records; missing or corrupt indexes are rebuilt from records. Each write runs scope authorization, security screening, extraction enrichment, then exact duplicate → near duplicate → conflict supersession → merge → create decisions, persists before returning and invalidates retrieval cache. Every mutation writes a shared `AuditLedger` event (`memory.write`, `memory.evolution`, `memory.forget`, etc.). `MemoryRecord.contentDigest` covers content and source-attribution fields while excluding access statistics, tier, status, deletion and supersession links.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Barrel re-export of the memory facade, components and types. |
| [`src/types.ts`](src/types.ts) | All shared types, default policy and strict `resolveMemoryPolicy`. |
| [`src/system.ts`](src/system.ts) | `AgentMemorySystem` composition, facade methods, stats and verification. |
| [`src/security.ts`](src/security.ts) | Scope normalization, isolation, redaction, contamination inspection and downgrade rules. |
| [`src/storage.ts`](src/storage.ts) | `MemoryStore` structured snapshots, raw hash chain, recovery and verification. |
| [`src/indexing.ts`](src/indexing.ts) | `KeywordIndex`, `VectorIndex`, `GraphIndex`, `HashConceptEmbedder` and `MemoryIndexes`. |
| [`src/text.ts`](src/text.ts) | Normalization, tokenization, similarity, chunking and token estimation helpers. |
| [`src/record.ts`](src/record.ts) | Record creation, digest computation, revision and expiry helpers. |
| [`src/extract.ts`](src/extract.ts) | Input segmentation, classification, relation/entity extraction and evidence building. |
| [`src/writer.ts`](src/writer.ts) | Write pipeline decisions and conflict detection. |
| [`src/management.ts`](src/management.ts) | Update, compression, consolidation, forgetting, restore, promote, rebalance and capacity. |
| [`src/retrieval.ts`](src/retrieval.ts) | Access-filtered scoring, reranking, token budget, access touching and caching. |
| [`src/context.ts`](src/context.ts) | Deterministic prompt assembly with block accounting and source-attribution markers. |
| [`src/working.ts`](src/working.ts) | Session working-memory window, rolling summary and persistence. |
| [`src/evolution.ts`](src/evolution.ts) | Outcome feedback, reflection and candidate memory extraction. |
| [`src/cache.ts`](src/cache.ts) | Bounded serialized LRU cache for retrieval results. |
| [`src/io.ts`](src/io.ts) | Atomic same-directory text writes. |
| [`tests/memory.spec.ts`](tests/memory.spec.ts) | Vitest coverage for write, isolation, storage, retrieval, context, working memory, lifecycle and evolution. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [AgentOS host runtime](../agentos/README.md) — exposes `AgentMemorySystem` as `AgentOsRuntime.memory` under `<dataDir>/agent-memory/`.
- [AgentOS core](../agentos-core/README.md) — shared error codes, redaction, hashing and the audit ledger used by memory writes.
- [AgentOS mesh](../agentos-mesh/README.md) — sibling control-plane package that also persists local state and shares the host audit ledger.

-----

<a id="model-experience"></a>
## Model Experience

### Assembled memory prompt

#### What the model sees

Only when the host calls `assembleContext` does memory enter model input: a deterministic prompt with `## Instructions`, `## Task`, `## Relevant Memory` and `## Tool Results` sections. Relevant memory lines carry `[memory:<id>] (kind/retention, score=..., verified|unverified)` source attribution; working memory appears first with its rolling summary and recent items. Access filtering, expiry and security quarantine apply before any record can enter a prompt.

#### Token effect

Context assembly enforces `tokenBudget`, `reserveForResponse`, strict retrieval token budgets and optional truncation; memories that do not fit are clipped or listed in `droppedMemoryIds`. Working memory bounds each session to `workingWindowSize` items within `workingTokenBudget` and compresses older items into `summaryTokenBudget`. Writing or evolving memories does not consume model tokens unless the host injects the assembled prompt.

#### KV Cache effect

Section order and memory source-attribution markers are deterministic, so unchanged instruction, task and memory blocks keep a reusable request prefix; appending a new memory or changing a hit set alters the `## Relevant Memory` suffix while leaving earlier sections stable.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Local single-process persistence** — structured records, raw archive, working memory and indexes are local JSON/JSONL files; relational, remote vector database and graph database adapters are not included.
- **Explicit representation only** — parametric and latent memory representations are rejected by security inspection; only token-level explicit records are stored.
- **Same-user shared namespaces only** — shared memory requires an explicit `sharedNamespaces` grant and remains scoped to one user and project; cross-user shared memory is not implemented.
- **Graph scoring is a hybrid signal** — graph retrieval contributes to hybrid ranking but is not exposed as a standalone retrieval strategy.
- **Default embedder is lexical** — `HashConceptEmbedder` provides deterministic offline similarity; callers must inject a provider-backed `MemoryEmbedder` for dense semantic embeddings.
- **Cooperative maintenance** — tier rebalancing, consolidation, retention cleanup and capacity eviction run only when the host invokes them; there is no background scheduler or multi-writer lock besides optimistic `expectedRevision` checks.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Vitest coverage in `tests/memory.spec.ts` verifies extraction and classification, exact/near duplicate and merge/conflict supersession, scope and shared-namespace isolation, quarantine and untrusted downgrade, persistence/reopen, index rebuild and raw-archive recovery, corruption detection, keyword/semantic/graph hybrid scoring, cache and access touching, budgeted context assembly, working-memory summary persistence, update/compress/consolidate/forget/restore/capacity/rebalance/promote, evolution and audit integration. Runtime wiring is covered by the v3.2.2 case in `packages/agentos/agentos/tests/runtime.spec.ts`.

</details>