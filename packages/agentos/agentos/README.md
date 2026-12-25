---
description: "AgentOS host plugin: mounts the 27 Universe tools, G0–G3 feature flags, Token confirmation, policy hooks, live permission preset, and offline bundle installer."
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos

English | [中文](README.zh.md)

## Summary

Mount AgentOS into a Scaffold host composition to expose 27 Universe tools, enforce Token-first human confirmation on gated model calls, guard session access and plugin installation, and register the `agent-universe` live permission preset. Cross-user network stays off until explicitly configured inside the Universe. Staged rollout stays behind G0–G3 feature flags; the installer stages third-party bundles with exact version pins and lockfile sync.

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

Load `@deepseek-ai/dsh-agentos` as a Cordis row with `Config` fields controlling the master flag and stage flags G0–G3, sandbox concurrency, and adoption timeout. Mount it through `@deepseek-ai/dsh-agentos-bundle` for Scaffold Desktop and the `scaffold` profile rather than modifying upstream web or headless templates.

### When to choose it

Choose this package when composing the Scaffold AgentOS host surface. Do not add it to upstream `acp`, `web`, `headless`, `sdk`, `sdk-preset`, `sdk-minimal`, or `cua-mcp` profile templates: default enablement is scoped to Scaffold Desktop and the Scaffold default profile only.

### Key exports

- **`Config`, `inject`, `name`, and `apply`** — Cordis plugin entry, config schema, and required host service dependencies.
- **`AgentOsRuntime`** — coordinates token, policy, sandbox, network, task mesh, Agent Memory, universe controller, and tool pre-execute hooks.
- **`AgentOsInstaller`** — stages and verifies external bundles, writes exact pinned specs, and updates profile lockfile records.
- **`satisfiesSemverRange` and `updateProfileLockfile`** — pure semver range checks and profile lockfile dependency synchronization.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

During activation the runtime registers `permissionPresets.registerLivePreset` for `agent-universe` (`sandbox: workspace-write`, `approval: ask`) with a synchronous `admit` gate that refuses entry until Token policy is confirmed, so zero permission events are written on rejection and `failureMessage` prefixes errors with `[AGENTOS_*]` machine codes. Admission denial throws typed errors rather than downgrading to Full access. External third-party bundle specs are kept in profile dependencies and lockfile records by the installer, not hardcoded into the workspace bundle `dependencies`.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `Config` schema, `apply`, `inject`, and `name` plugin entry. |
| [`src/runtime.ts`](src/runtime.ts) | `AgentOsRuntime` lifecycle, hooks, live preset registration, and token gate. |
| [`src/installer.ts`](src/installer.ts) | `AgentOsInstaller` staging, lockfile sync, and integrity verification. |
| [`locale/en.json`](locale/en.json) | English settings labels for feature flags and plugin metadata. |
| [`tests/runtime.spec.ts`](tests/runtime.spec.ts) | Host runtime gate, permission admission, and Agent Memory integration tests. |
| [`tests/installer.spec.ts`](tests/installer.spec.ts) | Installer staging and lockfile update tests. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read the bundle wrapper and Universe implementation packages for the complete picture.

- [AgentOS bundle](../../bundle/agentos-bundle/README.md) — inserts the `agentos` host row into Scaffold profiles.
- [AgentOS Universe](../agentos-universe/README.md) — defines the 27 main-agent tool specs and controller.
- [Permission presets](../../interaction/permission-presets/README.md) — hosts `registerLivePreset` and admission hooks.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the host tool registration bridge that exposes the 27 Universe tool schemas to the model loop when G0 and Universe admission are active.

#### KV Cache effect

Mounting the 27 tool schemas extends the static tool list of sessions that enable the Universe surface; once mounted for a session, the tool schema block stays stable so cached prefixes are not invalidated by prompt text.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define current host plugin scope and rollout state. They are package constraints rather than a task backlog.

- **Feature flags gate stages** — `master: false` or an upstream stage off closes downstream stages; stage G1 requires G0, G2 requires G1, and G3 requires G2.
- **Live preset is opt-in per session** — `agent-universe` appears in current-session catalogs after Auto and never in the configured default-preset table.
- **No new standalone Token or Network status Remote** — UI precheck guidance relies on real host denial codes rather than a separate query projection.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Installer profile lockfile updates preserve pre-existing dependencies and write both specifier and resolved version fields.

</details>
