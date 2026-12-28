---
description: "Shared AgentOS primitives: typed error codes, feature flags, canonical hashing, secret redaction, and an append-only audit ledger."
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-core

English | [中文](README.zh.md)

## Summary

Use AgentOS core primitives to share stable machine error codes, staged G0–G3 feature flags, deterministic JSON hashing, secret redaction, and tamper-evident audit records across AgentOS domain packages. Default stage flags keep every rollout stage closed until explicitly enabled and parent stages are on. Canonical hashing rejects non-JSON values and secret redaction removes credential-shaped strings from audit payloads.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Import the barrel exports from `@deepseek-ai/dsh-agentos-core` whenever an AgentOS module needs shared constants, typed error codes, feature-flag resolution, hashing, redaction, or audit chaining.

### When to choose it

Choose this package as the dependency root of the AgentOS domain family when code must throw `AgentOsError` with an `AGENTOS_*` machine code or fold gate state from `FeatureFlags`. It registers no Cordis plugin, service, tool, or Session event, so mount it only by importing its functions.

### Key exports

- **`AgentOsError` and `isAgentOsError`** — typed error carrying a stable `AgentOsErrorCode` machine code plus human-readable detail.
- **`effectiveStageFlags` and `stageEnabled`** — resolve G0–G3 flags so a stage is active only when enabled and its prerequisite stages are also enabled.
- **`canonicalJson`, `sha256Hex`, and `redactSecrets`** — deterministic serialization, SHA-256 digests, and credential redaction helpers.
- **`AuditLedger`** — append-only hash-chained audit entries with tamper-evidence verification.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

All exports are side-effect-free functions or self-contained classes. Feature-flag resolution closes dependent stages transitively (`master: false` turns every stage off, G1 requires G0, G2 requires G1, G3 requires G2), and audit entries chain each record to the canonical hash of its predecessor. This package was refactored so domain libraries do not depend on Cordis lifecycle state; host integration lives in `@deepseek-ai/dsh-agentos`.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Barrel re-export of the core primitives; no runtime side effects. |
| [`src/error.ts`](src/error.ts) | `AgentOsError`, `AgentOsErrorCode` union, and type guard. |
| [`src/flags.ts`](src/flags.ts) | `FeatureFlags`, `effectiveStageFlags`, `parseFeatureFlags`, and stage checks. |
| [`src/hash.ts`](src/hash.ts) | Canonical JSON serialization, SHA-256 hashing, and ID/token helpers. |
| [`src/redact.ts`](src/redact.ts) | Secret-pattern redaction for strings and structured payloads. |
| [`src/audit.ts`](src/audit.ts) | Append-only `AuditLedger` with hash-chain verification. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these sibling packages to see how the core primitives are consumed.

- [AgentOS token intelligence](../agentos-token/README.md) — consumes core errors, flags, and hashing for budget policy.
- [AgentOS policy gate](../agentos-policy/README.md) — throws typed `AGENTOS_*` codes from core.
- [AgentOS Universe](../agentos-universe/README.md) — folds feature flags and session projection state.

-----

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These constraints describe current core-library behavior. They are intentional boundaries rather than a task backlog.

- **Pure module API only** — the package exports no `apply` or `Config` and mounts nothing into a Cordis composition.
- **Feature flags are in-memory values** — persistence and settings-schema exposure belong to `@deepseek-ai/dsh-agentos`.
- **Audit ledger is caller-owned** — the ledger appends to caller-supplied sinks and does not write Session events itself.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Keep this package free of Cordis and runtime plugin dependencies so every higher AgentOS layer can import it without cycles.

</details>
