---
description: "AgentOS Universe controller: session scope isolation, main-agent Universe tools, mission lifecycle, adoption registry, and W2M fleet bridge."
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-universe

English | [中文](README.zh.md)

## Summary

Run an AgentOS Universe controller that admits only confirmed Token policy sessions, exposes 27 main-agent tool specifications, and restricts main-agent session access to sessions already inside the universe, user-explicitly referenced sessions, and the main system session itself. Aggressive tasks route to wengcheng sandboxes. Persisted projection folds universe state without letting callers read arbitrary unrelated sessions.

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

Construct `UniverseController` with `UniverseHostBridge` adapters supplied by the host plugin and call `createMainAgentToolSpecs` to obtain the tool definitions mounted into the agent loop. Feed session-scoped events through `foldUniverseEvent` or `createUniverseProjectionDefinition` for UI and controller views.

### When to choose it

Choose this package when a host must coordinate Universe admission, mission steps, wengcheng offloading, session adoption, and tool routing as one state machine. It does not register Cordis tools directly; `@deepseek-ai/dsh-agentos` adapts these pure tool specs and bridge interfaces into host plugin registrations.

### Key exports

- **`UniverseController`** — admits sessions after Token confirmation, enforces session-access allowlists, and dispatches mission and tool calls.
- **`createMainAgentToolSpecs`** — returns the 27 main-agent tool schemas and routing metadata.
- **`createUniverseProjectionDefinition` and `foldUniverseEvent`** — fold durable Universe facts into `UniverseState` and `UniverseView`.
- **`AdoptionRegistry`, `MissionService`, and `W2mAdapter`** — session adoption records, mission audit steps, and W2M fleet dispatch.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

Main-agent session lookup checks three sources in order: the session currently requesting, sessions already recorded inside the Universe, and sessions explicitly referenced by the user in the current call; all other sessions are rejected with a typed denial. Token confirmation is checked before Universe entry, and policy-relaxation resets require re-confirmation before re-entry. Wengcheng dispatch goes through the sandbox manager or host bridge rather than mutating tool arguments in a pre-execute hook.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Barrel re-export of controller, projection, tools, mission, registry, and W2M bridge. |
| [`src/universe.ts`](src/universe.ts) | `UniverseController` admission, session-scope guard, and tool dispatch. |
| [`src/tools.ts`](src/tools.ts) | `MainAgentToolName` union and the 27 tool specifications. |
| [`src/projection.ts`](src/projection.ts) | Universe projection definition, event fold, and view mapper. |
| [`src/mission.ts`](src/mission.ts) | `MissionService` steps, state transitions, and retrospectives. |
| [`src/registry.ts`](src/registry.ts) | `AdoptionRegistry` session adoption tracking. |
| [`src/w2m.ts`](src/w2m.ts) | `W2mBridge` contract and W2M adapter dispatch records. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read the host plugin and sandbox bridge packages to see how the Universe mounts.

- [AgentOS host plugin](../agentos/README.md) — mounts the 27 Universe tool specs and lifecycle hooks.
- [AgentOS sandbox routing](../agentos-sandbox/README.md) — provides wengcheng and container execution backends.
- [AgentOS token intelligence](../agentos-token/README.md) — provides the Token confirmation gate required for Universe entry.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the 27 main-agent tool specifications that the host plugin registers into the model tool pipeline.

#### KV Cache effect

The 27 tool schemas add a fixed tool-prefix block when the host mounts them; conversation context and history caching remain owned by the session and loop layers.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These constraints describe current Universe controller behavior. They are package boundaries rather than a backlog.

- **Host bridge required** — the controller delegates real model, session, sandbox, and persistence effects to the host bridge it is given.
- **Session access allowlist is strict** — unrelated sessions outside the Universe and not explicitly referenced by the user are refused.
- **W2M bridge optional** — fleet dispatch through W2M requires a configured `W2mBridge`; local universe coordination works without it.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Tests assert exact membership of the 27 tool names in `MAIN_AGENT_TOOL_NAMES` and cover cross-session access denial cases.

</details>
