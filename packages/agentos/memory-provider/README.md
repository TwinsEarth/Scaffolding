---
description: "External memory provider federation: MemoryProvider seam (recall/remember/forget/explain), built-in AgentOS memory provider, MCP and native Mem0/RetainDB/Supermemory adapters, tenant isolation, residency, retention and conflict resolution."
kind: "package-reference"
---

# @deepseek-ai/dsh-memory-provider

English | [中文](README.zh.md)

## Summary

This plugin provides `ctx.memoryFederation` (`MemoryFederationService`). It defines the `MemoryProvider` seam (`recall`, `remember`, `forget`, `explain`), registers the built-in AgentOS memory kernel as the default provider, lets external memory services join through a generic MCP adapter or native Mem0 / RetainDB / Supermemory HTTP adapters, and enforces tenant isolation, data residency, retention ceilings and fact-key conflict resolution on every federated call.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `MemoryFederationService` with the federation config:

```ts
import { Context } from '@deepseek-ai/cordis'
import MemoryFederationService, { McpMemoryProvider, Mem0MemoryProvider } from '@deepseek-ai/dsh-memory-provider'

const ctx = new Context()
await ctx.plugin(MemoryFederationService, {
  tenantId: 'acme',
  defaultProvider: 'agentos',
  builtinDataDir: '/var/lib/scaffold/memory-federation/agentos-memory',
  allowedRegions: ['sg'],
  conflictResolution: 'priority',
  providerPriority: ['agentos', 'mem0'],
})

// External provider over an MCP memory server.
ctx.memoryFederation.register(new McpMemoryProvider({
  id: 'mem0-mcp',
  residency: { local: false, region: 'sg' },
  client: mcpClient, // { callTool(name, args): Promise<unknown> }
  tools: { recall: 'memory_search', remember: 'memory_add', forget: 'memory_delete', explain: 'memory_get' },
}))

// Or a native vendor adapter (apiKey + optional baseUrl / transport).
ctx.memoryFederation.register(new Mem0MemoryProvider({ apiKey, residency: { local: false, region: 'sg' } }))

const scope = { tenantId: 'acme', userId: 'u1', projectId: 'p1' }
await ctx.memoryFederation.remember({ scope, content: 'Deploy freeze starts on Friday', factKey: 'deploy:freeze' })
const recalled = await ctx.memoryFederation.recall({ scope, query: 'deploy freeze' })
const explained = await ctx.memoryFederation.explain({ scope, id: recalled.items[0]!.sources[0]!.id })
await ctx.memoryFederation.forget({ scope, ids: [recalled.items[0]!.sources[0]!.id], reason: 'user_request' })
```

Configuration (`MemoryFederationService.Config`):

| Key | Default | Meaning |
| --- | --- | --- |
| `tenantId` | `default` | Tenant this federation serves; every request scope must carry the same id. |
| `defaultProvider` | `agentos` | Provider used by `remember` when the request names none. |
| `builtinDataDir` | `.scaffold/memory-federation/agentos-memory` | Data directory of the built-in AgentOS memory provider. |
| `builtin` | `true` | Register the built-in AgentOS provider automatically. |
| `allowRemotePrivate` | `false` | Allow `private` scopes to reach providers whose residency is not local. |
| `allowedRegions` | `[]` | Regions remote providers must declare to be eligible; empty allows every declared region, non-empty skips providers without a matching region (fail closed). |
| `retentionMaxAgeDays` | `0` | Host-wide retention ceiling in days (0 disables); the stricter of host and provider `retention.maxAgeDays` applies on recall. |
| `conflictResolution` | `priority` | Strategy for items sharing a `factKey` with different content: `priority`, `recency`, `confidence`, or `union`. |
| `providerPriority` | `[]` | Provider ids ordered from highest to lowest priority under the `priority` strategy. |
| `providerTimeoutMs` | `5000` | Per-provider timeout for recall, forget and explain calls. |

Policy guarantees:

- **Tenant isolation**: `scope.tenantId` must equal the configured `tenantId` (`TENANT_MISMATCH` otherwise); `userId`, `projectId` and `tenantId` are required (`INVALID_SCOPE`); a `shared` visibility requires `sharedNamespace`. External vendors receive tenant-prefixed ids (`<tenantId>:<userId>`, `<tenantId>:<projectId>`).
- **Data residency**: a `private` scope (the default) never reaches a provider declaring `residency.local: false` unless `allowRemotePrivate` is enabled; explicit `remember`/`forget`/`explain` calls aimed at a blocked provider throw `RESIDENCY_DENIED`; recall skips it with reason `residency`.
- **Retention**: items whose `expiresAt` has passed, or whose `updatedAt` is older than the stricter of host and provider `maxAgeDays`, are dropped on recall and counted in `dropped`.
- **Deduplication and conflicts**: identical normalized content from several providers merges into one federated item (sources, tag union, max score, max confidence with 0.5 default, latest `updatedAt`, earliest expiry, first `factKey`). Variants sharing a `factKey` with different content are resolved by the configured strategy; every conflict reports `winner` and `losers`, and `union` keeps every variant with `resolved: false`.
- **Failure isolation**: a failing or hanging provider is reported in `skipped` (`error` / `timeout`) without failing the whole recall; a provider missing a capability is skipped with `capability`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- `src/types.ts` — the `MemoryProvider` seam (`recall` / `remember` / `forget` / `explain`), provider descriptors (capabilities, residency, retention, priority), scope, federated request/result shapes, conflict and skip diagnostics, config, and `MemoryFederationError`.
- `src/federation.ts` — `MemoryFederationService` (`ctx.memoryFederation`): provider registry (`register`, `unregister`, `providers`), scope and tenant checks, residency policy, per-provider timeouts, retention filtering, content deduplication and fact-key conflict resolution, and the federated `recall` / `remember` / `forget` / `explain` operations. Auto-registers the built-in provider on mount.
- `src/agentos-provider.ts` — `AgentOsMemoryProvider`: adapts the AgentOS memory kernel (`AgentMemorySystem` from `@deepseek-ai/dsh-agentos-memory`) to the seam; writes go through `writeCandidate` (dedupe, conflict and security pipeline), reads through `retrieve`, deletes through `forget({ mode: 'logical' })`, and `explain` reads record provenance via `getRecord`.
- `src/mcp-provider.ts` — `McpMemoryProvider`: maps the four operations onto MCP tools through a `{ callTool(name, args) }` client; capabilities derive from which tools are configured; parses bare arrays and `items` / `results` / `memories` envelopes.
- `src/http-providers.ts` — native adapters over an injectable `MemoryHttpTransport` (default: global `fetch`): `Mem0MemoryProvider` (`POST /v1/memories/`, `POST /v2/memories/search/`, `GET|DELETE /v1/memories/{id}/`, `Authorization: Token`), `RetainDbMemoryProvider` (`POST /v1/memory`, `POST /v1/memory/search`, `GET|DELETE /v1/memory/{id}`, `Authorization: Bearer`, `project` + `user_id`), `SupermemoryMemoryProvider` (`POST /v3/memories`, `POST /v3/search`, `GET|DELETE /v3/memories/{id}`, `Authorization: Bearer`, `containerTags`).
- `tests/memory-provider.spec.ts` covers the built-in remember → recall → explain → forget loop, restart persistence, tenant and scope guards, residency and allowed-region gating, retention drops, every conflict strategy, failing/hanging/incapable provider isolation, MCP merge/explain/forget, and each native adapter with a fake transport.

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- The native Mem0, RetainDB and Supermemory adapters are verified only against injected fake transports; no live vendor account was called. Request paths follow each vendor's public API reference at implementation time and may drift (for example Supermemory may have moved past v3). Override `baseUrl` or inject a `transport` when the vendor API differs.
- RetainDB writes are asynchronous and return a trace id rather than a memory id, so its `remember` returns `id: null`.
- The built-in AgentOS provider relies on the data-directory boundary plus the federation tenant check; it does not prefix tenant ids inside the AgentOS kernel.
- This package provides the seam, the adapters and the federation policy only; model-facing tools, turn-start recall and turn-end candidate writes are not wired here.

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
