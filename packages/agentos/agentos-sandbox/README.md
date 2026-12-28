---
description: "AgentOS sandbox routing: local workspace snapshots, wengcheng offloading, and container-isolated execution for untrusted external tasks."
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-sandbox

English | [中文](README.zh.md)

## Summary

Route agent execution to a local snapshot-isolated provider, a wengcheng sandbox clone, or a container runtime adapter. Untrusted external tasks fail closed with `AGENTOS_CONTAINER_REQUIRED` when no container runtime is available, never falling back to process or directory sandboxes. Wengcheng offloading isolates aggressive tasks from the host workspace and snapshots file changes for review before promotion.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Create a `SandboxManager` with host-probed container availability and provider options, then dispatch tasks by isolation label. Supply a `ContainerRuntimeAdapter` when container execution is supported and a `WengchengBridge` when wengcheng clone execution is configured.

### When to choose it

Choose this package when untrusted external work or aggressive agent tasks must execute away from the host working tree. Do not treat `LocalSandboxProvider` as an untrusted-task sandbox: local mode is workspace copy and snapshot isolation for trusted or owner-approved tasks only.

### Key exports

- **`SandboxManager`** — selects provider route and refuses external untrusted runs without container isolation.
- **`ContainerSandboxProvider` and `ContainerRuntimeAdapter`** — execute inside container runtime boundary and collect outputs.
- **`WengchengSandboxProvider` and `WengchengBridge`** — offload aggressive tasks to a wengcheng clone with tool mapping.
- **`writeSnapshot`, `diffSnapshotAgainstBase`, and `applySnapshotChanges`** — filesystem snapshot diff and reviewed promotion helpers.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

Container availability is decided exclusively from the manager options (`containerRuntime !== undefined` in the host options), never from tool call arguments or caller-supplied booleans. When a task is marked external and untrusted and no container runtime adapter is present, `SandboxManager` throws `AGENTOS_CONTAINER_REQUIRED` before spawning any local process. Snapshot promotion computes a diff against the base workspace so callers can approve changes explicitly before applying them.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Barrel re-export of manager, providers, container adapter, and fs overlay helpers. |
| [`src/manager.ts`](src/manager.ts) | `SandboxManager` route selection and fail-closed untrusted guard. |
| [`src/container.ts`](src/container.ts) | `ContainerRuntimeAdapter` contract and container sandbox provider. |
| [`src/wengcheng.ts`](src/wengcheng.ts) | `WengchengBridge` contract and wengcheng sandbox provider. |
| [`src/local-provider.ts`](src/local-provider.ts) | `LocalSandboxProvider` for workspace snapshot isolation. |
| [`src/fs-overlay.ts`](src/fs-overlay.ts) | Snapshot capture, digest map, diff, and promotion functions. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Continue with policy decisions and host sandbox wiring.

- [AgentOS policy gate](../agentos-policy/README.md) — classifies untrusted external tasks and requests container isolation.
- [AgentOS host plugin](../agentos/README.md) — supplies container runtime facts from the host environment.
- [AgentOS Universe](../agentos-universe/README.md) — dispatches universe missions that use sandbox providers.

-----

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define current sandbox execution behavior. They are constraints rather than a task backlog.

- **Local provider is not an OS security sandbox** — local mode isolates via workspace snapshots and does not provide syscall or kernel confinement.
- **Container execution requires a runtime adapter** — without a configured container runtime, external untrusted tasks are always refused.
- **Wengcheng requires a live bridge** — wengcheng offloading fails rather than silently falling back to host workspace execution when the bridge is unavailable.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Keep container probing in the host runtime; unit tests pass container adapters explicitly to test both fail-closed and container paths.

</details>
