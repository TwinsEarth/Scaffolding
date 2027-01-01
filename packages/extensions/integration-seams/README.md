---
description: "External component integration seams: W2M and IM2A on the network seam with fail-closed target allowlists, LayerFS on the execution seam for ExecutionBroker backends and checkpoints, and Rattle on the verification seam for promotion proof gates."
kind: "package-reference"
---

# @deepseek-ai/dsh-integration-seams

English | [中文](README.zh.md)

## Summary

This plugin provides `ctx.integrationSeams` (`IntegrationSeamsService`). Instead of adding W2M, IM2A, LayerFS and Rattle dependencies into the core runtime, it wires each external component through a narrow, explicit seam: W2M and IM2A through the network seam, LayerFS through the execution seam (`ExecutionBackend` and `LayerFsCheckpointBridge` on `ctx.executionBroker`), and Rattle through the verification seam (`RattlePromotionGate` and standalone proof verification).

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `IntegrationSeamsService` with `ExtensionTrustService` (for audit error helpers) or standalone (this package instantiates its own `HashChainAuditLog`), then create and attach seams on demand:

```ts
import { Context } from '@deepseek-ai/cordis'
import IntegrationSeamsService, { toLayerProject } from '@deepseek-ai/dsh-integration-seams'

const ctx = new Context()
await ctx.plugin(IntegrationSeamsService, {
  dataDir: '/var/lib/scaffold/integration-seams',
  defaultStore: 'scaffold',
  layerfsSandbox: 'sandbox-alpha',
  layerfsHostWorkspace: '',
  layerfsIsolation: 'process',
})

// Network seam 1: W2M (bridge or W2mAdapter). Empty allowedTargets denies every send.
const w2m = ctx.integrationSeams.createW2mSeam({
  id: 'w2m-fleet',
  bridge: { call: async (tool, args) => ({ tool, args, ok: true }), isReady: () => true },
  allowedTargets: ['p2p:owned-device-1', 'team:infra-*'],
})
console.log((await w2m.send({ target: 'p2p:owned-device-1', text: 'ping' })).ok) // true
console.log((await w2m.send({ target: 'p2p:unknown-device', text: 'ping' })).ok) // false (not sent)

// Network seam 2: IM2A (external Go service over HTTP; token read from env only).
const im2a = ctx.integrationSeams.createIm2aSeam({
  id: 'im2a-ingress',
  endpoint: 'http://127.0.0.1:18080',
  tokenEnv: 'SCAFFOLD_IM2A_TOKEN',
  allowedTargets: ['conv-ops-*'],
})
void im2a

// Execution seam (LayerFS) + verification seam (Rattle) attached to ctx.executionBroker:
// ctx.integrationSeams.attachToBroker({
//   layerfs: runtime.layerFs,
//   rattle: { policy: { requireX86Model: true } },
// })

console.log(toLayerProject('my-project', 'scaffold')) // 'scaffold/my-project'
```

Mapping rationale (four components onto three seam categories):

| Seam category | External components | Contract on `ctx` / broker | Why this mapping |
| --- | --- | --- | --- |
| Network seam | W2M, IM2A | `NetworkSeam` (`allowsTarget`, `health`, `send`, `close`; IM2A also `poll`) | Both are external communication/message transports. Keeping them behind one network contract with per-provider `allowedTargets` allowlists and independent targets avoids cross-talk between bots or fleets. |
| Execution seam | LayerFS | `ExecutionBackend` (`LayerFsWorkspaceBackend`) and `LayerFsCheckpointBridge` (`LayerFsCheckpointBridgeAdapter`) | LayerFS versions workspaces and checkpoints, so it plugs directly into ExecutionBroker's `registerBackend` and `attachLayerFs` rather than into the agent core. |
| Verification seam | Rattle | `RattlePromotionGate` (`createPromotionGate()`) and `RattleVerificationSeam` (`verifyBundle`, `prove`) | Rattle/AnTT/x86-model proofs verify promotion candidates before branch publish, which is exactly ExecutionBroker's `attachPromotionGate` port. |

Configuration (`IntegrationSeamsService.Config`):

| Key | Default | Meaning |
| --- | --- | --- |
| `dataDir` | `''` (resolved to `<cwd>/.scaffold/integration-seams`) | Directory for the hash-chained `audit.jsonl` log. |
| `defaultStore` | `'scaffold'` | Store segment prepended to LayerFS `project` values that do not contain `/`. |
| `layerfsSandbox` | `''` | Default LayerFS `sandbox` name used by `createLayerFsBackend` / `attachToBroker` when no sandbox is passed explicitly. |
| `layerfsHostWorkspace` | `''` | Explicit absolute host directory allowed for `workspace mount` with `host: true` (empty = never mount host cwd). |
| `layerfsIsolation` | `'process'` | Descriptor `isolation` advertised by the LayerFS backend (`process`, `container`, `vm`, `none`). |

## Fail-closed security rules

- **Network targets**: `allowedTargets` must explicitly match the target (exact string or `*` wildcard segments). An empty allowlist denies 100% of sends (`TARGET_NOT_ALLOWED`). Policy denials return `{ ok: false, code: 'TARGET_NOT_ALLOWED' }` without invoking the provider, and never throw into the message loop.
- **IM2A credentials and transport**: tokens are read only from `process.env[tokenEnv]`. If `tokenEnv` is configured but unset, sends fail with `CREDENTIAL_MISSING`. Tokens travel only in `Authorization: Bearer` headers and are never echoed in results, audit entries or error details. Every send sets an `Idempotency-Key` header. `poll` extracts only string `id`/`from`/`text` fields, deduplicates by `id` (bounded memory) and never throws on transport errors.
- **LayerFS workspace mount**: `prepare` fails closed (`LAYERFS_MOUNT_FAILED`) unless an explicit `sandbox` or an absolute `hostWorkspacePath` is configured; it never mounts the host current working directory implicitly. `exec` rejects NUL bytes, commands over 16 KiB, absolute `cwd` paths and `..` segments (`exitCode: 126`), filters environment variable names to `KEY=VALUE` identifiers, and maps `exitCode` to non-zero on failure. `project`, `branch`, `agentId` and `label` are sanitized to LayerFS name patterns (`NAME_PATTERN`, `<store>/<project>`), preventing `LayerFS_INVALID_ARGUMENT` throws on broker-generated labels and projects.
- **LayerFS snapshot/restore/promote**: `snapshot` runs `workspace commit` then `checkpoint save` with persisted `{ commit, manifestHash }`. `restore` reads checkpoint state back from LayerFS, verifies the recomputed `manifestHash` matches, and checks `history get` that the immutable commit exists before returning the hash to broker (which itself compares hashes and fails on mismatch). `promote` requires both `approvedByUser` and `testsPassed` and calls `branch publish` (`force: false`).
- **Rattle promotion gate**: `verifyBundle` delegates to the shared deterministic `evaluateProofGate` (`scaffold.proof/1`, `x86_64` `abi: none` only, AnTT `proved`, all obligations `proved`, pinned toolchain versions, x86-model `verified` unless `requireX86Model: false`, optional `expectedEnvironment` drift check). With `requireProvedCache: true`, bundles must additionally have been produced by `seam.prove()` on this instance within `cacheTtlMs`. `prove()` never trusts the external prover's self-reported `allowed` flag alone — it re-evaluates the returned bundle locally.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- `src/types.ts` — `IntegrationSeamsError` (extends `HarnessError`), `IntegrationSeamsConfig`, `NetworkSeamInfo` and shared types.
- `src/network-seam.ts` — `isTargetAllowed`, `W2mNetworkSeam` (supports structural `W2mAdapter` or raw `W2mBridge` ports without importing AgentOS into `tsconfig` references) and `Im2aNetworkSeam` (injected `Im2aTransport`, `AbortSignal.timeout`, bounded `seenIds` deduplication).
- `src/layerfs-seam.ts` — `sanitizeLayerName` (8-char sha256 suffix on truncation), `toLayerProject`, `LayerFsPort` (method-shorthand structural port so the real `LayerFsService` is assignable via method parameter bivariance), `LayerFsWorkspaceBackend` and `LayerFsCheckpointBridgeAdapter`.
- `src/rattle-seam.ts` — `RattleVerificationSeam` and `createPromotionGate()`, importing `evaluateProofGate` and `hashProofBundle` via the `@deepseek-ai/dsh-comm/src/proof-gate.ts` subpath export.
- `src/service.ts` — `IntegrationSeamsService` (`ctx.integrationSeams`), registry/lookup helpers, `attachToBroker` and `HashChainAuditLog` persistence. No Cordis `Events` or `MessageSourceMap` merge is declared.

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- IM2A is an external project (`TwinsEarth/im2agent`, Go) outside this repository. The IM2A network seam talks to it over configurable HTTP paths (`/v1/messages` send/poll, `/health` health by default) through an injected or `fetch` transport and was verified against a mocked HTTP transport and unit fixtures, not a live IM2A server deployment.
- LayerFS `restore` restores and verifies checkpoint state and immutable commit existence (returning the verified `manifestHash` that broker checks); LayerFS exposes no public "reset existing workspace tree to arbitrary commit" method, so callers needing a fresh file tree should mount or fork a new workspace at that commit reference.
- `IntegrationSeamsService` is not mounted in the default `base` bundle or any desktop/web profile by default; profiles opt in explicitly. Network sends and polls are caller-driven — `Im2aNetworkSeam` starts no background polling timer on its own.

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
