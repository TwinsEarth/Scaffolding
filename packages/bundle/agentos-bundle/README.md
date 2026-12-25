---
description: "Scaffold AgentOS profile bundle: inserts the AgentOS host plugin row into Scaffold Desktop and the default scaffold profile without touching upstream templates."
kind: "package-bundle"
---

# @deepseek-ai/dsh-agentos-bundle

English | [中文](README.zh.md)

## Summary

Add the AgentOS host plugin row to Scaffold Desktop and the default `scaffold` profile through a single static patch entry. Scaffold Desktop and `scaffold` are the only profiles targeted by the Scaffold bundle helpers; upstream `acp`, `web`, `headless`, `sdk`, `sdk-preset`, `sdk-minimal`, and `cua-mcp` templates stay unchanged. Third-party Fang and W2M bundles stay pinned to `3.13.5` and `3.10.1` by Desktop default-plugin configuration.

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

Include `@deepseek-ai/dsh-agentos-bundle` in the profile `bundles` list alongside `@deepseek-ai/dsh-base` and surface bundles. The launcher stacks `cordis.patch.yml` after the base bundle so the `agentos` row mounts `@deepseek-ai/dsh-agentos` with its default configuration.

### When to choose it

Choose this bundle layer for Scaffold Desktop and Scaffold default profiles that want the native AgentOS Universe tool and permission-preset surface. Do not add it to upstream web or headless profile templates, and do not add timemachine, ai-prison, dsh-2xray, dsh-im, or dshmarket to the default bundle tuple.

### Key exports

- **`withScaffoldAgentosBundle`** — appends the AgentOS bundle only for the `desktop` or `scaffold` profile names and deduplicates existing entries.
- **`withScaffoldDefaultBundles`** — returns the Scaffold default profile bundle list (`base` plus the AgentOS bundle).
- **`isScaffoldProfileTarget` and `isUpstreamProfileTemplateName`** — pure profile-name guards distinguishing Scaffold targets from upstream templates.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The bundle substance is `cordis.patch.yml`, which declares one `insert` row with `id: agentos` and `name: @deepseek-ai/dsh-agentos`. External packages `@twinsearth/fang-dsh-plugin@3.13.5` and `@twinsearth/w2m-dsh-plugin@3.10.1` are written by Desktop default-plugin configuration and the AgentOS installer into profile `dependencies` and `pnpm-lock.yaml` rather than into this workspace bundle `dependencies`, so workspace lockfile resolution never tries to fetch external npm tarballs during offline checks.

### Source map

| File | Role |
|---|---|
| [`cordis.patch.yml`](cordis.patch.yml) | Static patch inserting the `agentos` row for `@deepseek-ai/dsh-agentos`. |
| [`src/scaffold-profile.ts`](src/scaffold-profile.ts) | Profile target guards and Scaffold bundle list helpers. |
| [`src/index.ts`](src/index.ts) | Package barrel entry re-exporting profile helpers. |
| [`tests/scaffold-profile.spec.ts`](tests/scaffold-profile.spec.ts) | Tests for patch declaration, upstream template isolation, and bundle helpers. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read the host plugin README and base bundle for the rows this layer composes with.

- [AgentOS host plugin](../../agentos/agentos/README.md) — behavior of the inserted `agentos` row.
- [Base bundle](../base/README.md) — shared core layer included before this bundle.
- [Bundle package map](../README.md) — the full set of installable profile layers.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the `agentos` host plugin row inserted into the profile, whose package owns all tool schemas, configuration, and model-facing behavior.

#### KV Cache effect

The patch layer itself adds no prompt text; any request-prefix or KV-cache effect comes from mounting the AgentOS host plugin row.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits govern profile layering for this bundle. They are current constraints rather than a task backlog.

- **Whole-row patch override semantics** — later profile or user patches with the same row id replace the row configuration rather than deep-merging it.
- **External bundles are not bundled tarballs** — Fang and W2M packages resolve as exact-pinned profile dependencies, so a real install or offline cache must supply them before loading.
- **No automatic stage enablement beyond flags** — G0–G3 feature flags inside the host plugin still control rollout activation even when the bundle layer is present.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Package name `@deepseek-ai/dsh-agentos-bundle` follows workspace release-family conventions rather than the earlier design-doc scope `@twinsearth/dsh-agentos-bundle`.

</details>
