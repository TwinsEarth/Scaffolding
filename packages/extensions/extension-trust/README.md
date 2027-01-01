---
description: "Extension trust and compatibility governance: unified capability manifest for plugins, MCP, connectors and Skills, permission authorization, Ed25519 signatures and allowlists, upstream DSH rc contract tests, canary rollout and one-click rollback."
kind: "package-reference"
---

# @deepseek-ai/dsh-extension-trust

English | [中文](README.zh.md)

## Summary

This plugin provides `ctx.extensionTrust` (`ExtensionTrustService`). It defines one capability manifest covering file, network, credential and execution permissions for plugins, MCP servers, connectors and Skills; extracts manifests from each source format; enforces allowlist or Ed25519 signature trust; captures workspace baselines and runs contract tests against upstream DSH rc upgrades with scoped waivers; and manages persistent canary rollouts, one-click rollback and a tamper-evident hash-chained audit log.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `ExtensionTrustService` with a data directory and trust policy:

```ts
import { Context } from '@deepseek-ai/cordis'
import ExtensionTrustService, { manifestFromMcpServer } from '@deepseek-ai/dsh-extension-trust'

const ctx = new Context()
await ctx.plugin(ExtensionTrustService, {
  dataDir: '/var/lib/scaffold/extension-trust',
  mode: 'signature-or-allowlist',
  trustedKeys: { 'd8f2...': process.env.EXTENSION_SIGNING_PUBLIC_KEY_PEM ?? '' },
  allowlist: ['plugin:@deepseek-ai/*'],
  blocklist: ['plugin:untrusted-plugin'],
})

const manifestInput = manifestFromMcpServer('fs', { command: 'node', args: ['server.js'], env: { FS_TOKEN: 'secret' } })
// The raw env value is never written into the manifest; only the ref 'env:FS_TOKEN' is recorded.

// Allow or reject a concrete runtime operation against manifest + rollout + trust policy.
const decision = ctx.extensionTrust.authorize({
  manifest: manifestInput,
  operation: { kind: 'exec.spawn', target: 'node' },
})
if (!decision.allowed) console.log(decision.code, decision.reason)

// Upstream DSH rc compatibility gate (compares two workspace baselines).
const before = ctx.extensionTrust.captureBaseline('/path/to/scaffold', { dshVersion: '0.4.0-rc.1' })
const after = ctx.extensionTrust.captureBaseline('/path/to/scaffold', { dshVersion: '0.5.0-rc.1' })
const report = ctx.extensionTrust.runContractTests(before, after)
if (!report.passed) console.error(`contract gate failed: ${report.breaking.length} breaking findings`)

// Canary rollout (explicit cohort or deterministic bucket hash) and one-click rollback.
const rollout = ctx.extensionTrust.startRollout({
  kind: 'mcp',
  subjectId: 'fs',
  candidateVersion: '2.0.0',
  previousVersion: '1.9.0',
  percentage: 10,
  actor: 'operator',
})
ctx.extensionTrust.rolloutDecision('mcp', 'fs', 'user-123')
ctx.extensionTrust.rollbackRollout(rollout.id, 'operator', 'error rate spike')
```

Configuration (`ExtensionTrustService.Config`):

| Key | Default | Meaning |
| --- | --- | --- |
| `dataDir` | `''` (resolved to `<cwd>/.scaffold/extension-trust`) | Directory for `rollouts.json` and the append-only `audit.jsonl` chain. |
| `mode` | `signature-or-allowlist` | Trust mode: `allowlist`, `signature`, or `signature-or-allowlist`. |
| `trustedKeys` | `{}` | Map of keyId to Ed25519 SPKI public key PEM trusted for manifest signatures. |
| `allowlist` | `[]` | Subject key patterns in `<kind>:<id>` form (e.g. `plugin:@deepseek-ai/*`, `mcp:notion`) trusted in allowlist modes. |
| `blocklist` | `[]` | Subject id patterns always denied (checked before every other rule). |
| `pinnedHashes` | `{}` | Map of subject id to pinned `sha256` hex digest; pinned subjects require a matching hash. |
| `allowUnsignedBuiltin` | `true` | Trust `origin: 'builtin'` manifests without signature in non-signature-only modes. |
| `allowAbsolutePaths` | `false` | Allow absolute filesystem paths in manifest permissions. |
| `allowBroadFilesystem` | `false` | Allow bare `**` or `/` root filesystem patterns in manifest validation. |
| `allowBroadNetwork` | `false` | Allow `*` / `0.0.0.0` wildcard egress patterns in manifest validation. |
| `allowUnsandboxedExec` | `false` | Allow manifests declaring `execution.sandbox: 'none'`. |
| `allowHighRiskCombinations` | `false` | Allow broad network + credential + shell combinations (off by default). |

Policy guarantees:

- **Manifest normalization and hygiene**: filesystem patterns strip leading `./`, convert `\` to `/`, and reject `..` traversal; credential refs must use `env:`, `credential:`, `oauth:` or `keychain:` schemes (raw secrets such as `sk-` / `ghp_` are rejected, URLs with embedded `user:pass@` are rejected); permission arrays are sorted and deduplicated.
- **High-risk combination blocking**: broad wildcard network egress combined with credential refs or shell execution is rejected (`HIGH_RISK_COMBINATION`); shell execution requires an explicit `exec.shell` permission plus command matching against `execution.spawn`.
- **Source extractors**: `manifestFromPluginPackage` (`capabilities` / `dsh.capabilities` and `engines.dsh`), `manifestFromMcpServer` (stdio command to `exec.spawn` with `sandbox: 'required'`, env keys to `env:<KEY>` without values, sensitive headers to `credential:header/<key>`, URLs to origins, `allowedTools` to `mcp__<server>__<tool>`), `manifestFromConnector` (`domains` to origins, OAuth refs, scopes in metadata), and `manifestFromSkill` (frontmatter `capabilities` plus Claude-style `allowed-tools` such as `Bash(git:*)`, `Read(...)`, `Write(...)`, `WebFetch(domain:...)`).
- **Trust order**: blocklist → pinned hash → builtin shortcut (when enabled) → allowlist (in non-signature-only modes) → Ed25519 signature verification over `dsh-extension-trust:v1:<manifestDigest>`.
- **Contract tests**: detects `SERVICE_KEY_REMOVED`, `PACKAGE_REMOVED`, `EXPORT_REMOVED`, `PEER_RANGE_UNSATISFIED`, `PEER_DEPENDENCY_REMOVED`, `ENGINE_DSH_UNSUPPORTED`, `ENGINE_RANGE_NARROWED`, and narrowing/removal of peer dependencies on the target Cordis version (`includePrerelease: true` semver semantics). Waivers apply only when `rule` and optional `subject` match, `owner` and `reason` are non-empty, and `expiresAt` is strictly in the future.
- **Canary and rollback**: `rolloutDecision` never routes to `canary`/`rolling-out` candidates without a `bucketKey` (unless the subject/version is in explicit `cohort`) to avoid per-call flapping. `halted` blocks the subject; `rolled-back` serves `previousVersion` and `authorize` rejects the candidate version (`ROLLOUT_ROLLED_BACK`). `rollbackAll` rolls back every active rollout atomically on disk before returning.
- **Audit integrity**: every trust decision, rollout change and rollback appends a hash-chained record (`prevHash` + `hash`) fsynced to `audit.jsonl`; chain corruption on load raises `AUDIT_CORRUPT`, and rollout state parse/shape failure raises `STATE_CORRUPT` (fail closed).

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- `src/types.ts` — capability manifest, four permission domains, subject kinds (`plugin`, `mcp`, `connector`, `skill`), trust policy and config types, contract baseline/finding/waiver types, rollout types, audit entries, and `ExtensionTrustError` (extends `HarnessError`).
- `src/canonical.ts` — canonical JSON (sorted keys, finite numbers only, circular structure rejection via `WeakSet`), SHA-256 and canonical digests, path glob matching (`*` within a segment, `**` across segments), network allow-entry matching (scheme/host/port normalization), and subject pattern matching.
- `src/manifest.ts` — `validateCapabilityManifest` (normalization, limits and risk checks), the four source extractors, `normalizeFsPattern`, and `authorizeManifestOperation` (`write` implies `read`, traversal rejected, `exec.shell` checked against `spawn` and shell metacharacters).
- `src/trust.ts` — `exportPublicKeyPem`, `keyIdForPublicKey`, `signCapabilityManifest`, `verifyManifestSignature` (discriminated union result) and `evaluateTrust` (blocklist, pinned hash, builtin, allowlist, signature).
- `src/contract.ts` — read-only `collectWorkspaceBaseline` (scans workspace package manifests, resolves relative `export *` / `export {}` re-exports and `Context` interface merges), `compareContractBaseline`, `checkEngineDshCompatibility`, and waiver filtering.
- `src/audit.ts` — `HashChainAuditLog` (JSONL append with open/fsync/close per write, full-chain verification on open).
- `src/service.ts` — `ExtensionTrustService` (`ctx.extensionTrust`): atomic `rollouts.json` persistence via temp file + fsync + rename with in-memory rollback on failure, rollout state machine, `authorize` combining rollout gate, trust gate and permission check, and hash-chained audit emission. No custom Cordis event scope is declared.

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- This package provides the trust policy service and gates; it does not intercept MCP or Skill execution at the transport level automatically. Callers (`extensions`, MCP host, Skill loader, plugin loader) must call `ctx.extensionTrust.authorize(...)` before performing privileged operations to get runtime enforcement.
- `collectWorkspaceBaseline` performs lightweight static source scanning (regex-based export and `Context` interface extraction, resolving relative re-exports) rather than full TypeScript type-checker symbol resolution; complex type re-export indirections or computed keys are not modeled.
- Signature signing uses caller-supplied Ed25519 PEM private keys passed per `signManifest` call; the package does not run a KMS or store private keys, and key rotation distribution is left to configuration management.
- Hash-chain audit verifies single-writer local append integrity; it does not replicate across processes or write to external WORM storage.

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
