---
description: "AgentOS TeamAgent: team-level AI coding-agent fleet control plane with executors, roles, visual SOPs, sandboxes, human gates, shared chat, schedules, delivery, insights, RSI evolution and LoopForge Local installation."
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-teamagent

English | [中文](README.zh.md)

## Summary

TeamAgent is the AgentOS v3.2.4 team-level AI coding-agent fleet control plane. It registers ten coding CLI executor profiles, reusable roles with version history, visual SOPs with five node types, failure/rollback edges, validation and publishing, Docker Socket and local-directory sandbox drivers, human gates, shared chat with Main Bot queuing and Steer, requirements-to-MR delivery, unified approvals, schedules and versioned task templates, engineering insights, RSI prescription evolution, notifications and LoopForge Local host installation. Control-plane state persists as atomic JSON slices under `<stateDir>` and shares the host audit ledger. External CLIs, Git trackers, sockets and local host loaders are injectable ports with offline defaults.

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

Construct `TeamAgentSystem` with a state directory, optional audit ledger, ports, sandbox driver and clock, then use its domain services directly or through `AgentOsRuntime.teamAgent`. Register accounts and projects with `directory`, pick a coding CLI with `executors`, define reusable roles with `roles`, design and publish SOPs with `sops`, provision and bind workspaces with `sandboxes`, start runs with `runs`, approve gates with `approvals`, collaborate through `chat`, deliver requirements through `delivery`, schedule tasks with `schedules`, inspect metrics with `insights` and evolve SOPs/roles with `evolution`.

### When to choose it

Choose this package when a team needs deterministic orchestration of AI coding agents: reusable role assets, gated SOP pipelines with rollback and human review, shared chat workspaces, queue watermarks and auditable delivery state. It is not a hosted HTTP service, MCP JSON-RPC server, real Docker daemon client test suite, or a replacement for the ten external coding CLIs.

### Key exports

- **`TeamAgentSystem`** — facade composing every domain service, OpenAPI document builder, MCP tool descriptors, bilingual admin messages, notifications and `local` helpers.
- **`TeamExecutorRegistry`** — ten built-in coding CLI descriptors (`codebuddy`, `codex`, `claude-code`, `opencode`, `cursor-cli`, `antigravity`, `kimi-code`, `pi`, `deepseek-harness`, `zcode`) and custom registration.
- **`TeamRoleLibrary` / `TeamSopDesigner`** — role CRUD with version history; SOP designer with agent, script, human_gate, sub_sop and preview nodes, next/failure/rollback edges, validation, drafts, publishing and four built-in SOPs.
- **`TeamSandboxManager`** — Docker Socket and local-directory drivers, workspace provisioning, one-to-one conversation binding, snapshots, pause/resume/archive and exec.
- **`TeamSopRunEngine`** — synchronous run advancement, role/executor/model/MCP/Skill overrides, artifact history, permission gates, human gates, failure self-heal with rollback limits, sub-SOP children, pause/resume/takeover/cancel.
- **`TeamChatService` / `TeamDeliveryService`** — shared conversations, Main Bot mentions, queued turns and Steer, generated-file preview; requirements, merge requests, merge approvals, conflict repair SOP dispatch and integration batches.
- **`TeamScheduleService` / `TeamInsightsService` / `TeamEvolutionService`** — five-field cron schedules with fixed UTC offsets, versioned task template market and watermarks; metrics/cost/domain reports with SVG/HTML export; RSI review, prescriptions and one-click apply into SOP/role versions.
- **`installTeamLocalFlow` / `uninstallTeamLocalFlow`** — LoopForge Local skill and `/start-devflow` command installation for seven hosts.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`TeamAgentSystem` stores one atomic JSON file per slice (`teamagent.executors.json`, `teamagent.roles.json`, `teamagent.sops.json`, `teamagent.workspaces.json`, `teamagent.workers.json`, `teamagent.approvals.json`, `teamagent.runs.json`, `teamagent.directory.json`, `teamagent.chat.json`, `teamagent.delivery.json`, `teamagent.schedules.json`, `teamagent.evolution.json`) under `stateDir`; corrupt JSON fails closed with `AGENTOS_TEAMAGENT_PERSISTENCE_CORRUPT`. Every mutation appends an event to the shared `AuditLedger`. Passwords use scrypt salts and session tokens are stored only as SHA-256 digests. SOP runs advance synchronously, resolve human-gate approver roles through the project directory, snapshot roles at run start, and fail closed on invalid transitions. External execution, script, preview, tracker, Git merge and Docker HTTP transports are injectable ports; offline defaults simulate executor and script results, while Docker Socket calls use an injectable transport and real local shells are used for local-directory workspace scripts.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Barrel re-export of all TeamAgent services, helpers and types. |
| [`src/errors.ts`](src/errors.ts) | Typed `failTeam`, required text and unique list helpers. |
| [`src/io.ts`](src/io.ts) | Atomic text writes and kind-checked `TeamStateFile<T>`. |
| [`src/executors.ts`](src/executors.ts) | Ten built-in coding CLI executor profiles and registry. |
| [`src/roles.ts`](src/roles.ts) | Reusable role library, validation and version snapshots. |
| [`src/sop.ts`](src/sop.ts) | SOP node/edge validation, drafts, versions, publishing and four built-in SOPs. |
| [`src/sandbox.ts`](src/sandbox.ts) | Docker Socket protocol driver, local directory driver and workspace manager. |
| [`src/workers.ts`](src/workers.ts) | Worker registration, capability selection and concurrency accounting. |
| [`src/permissions.ts`](src/permissions.ts) | `confirm`, `auto-review` and `full-auto` permission guard with risk classification. |
| [`src/approvals.ts`](src/approvals.ts) | Unified approval store for human gates, permissions, rollbacks and merges. |
| [`src/artifacts.ts`](src/artifacts.ts) | Artifact contracts and structured usage types. |
| [`src/pricing.ts`](src/pricing.ts) | Public price snapshot lookup and Token cost estimation. |
| [`src/ports.ts`](src/ports.ts) | Executor, script and preview ports with deterministic simulators. |
| [`src/runs.ts`](src/runs.ts) | Core SOP run engine, node execution, failure routing, gates and takeover. |
| [`src/directory.ts`](src/directory.ts) | Account, session, project, member capability, theme and locale services. |
| [`src/chat.ts`](src/chat.ts) | Shared conversations, Main Bot handler, queue, Steer, files and archive. |
| [`src/cron.ts`](src/cron.ts) | Five-field cron parser, matcher and next-fire calculation. |
| [`src/delivery.ts`](src/delivery.ts) | Requirements, MRs, merge approvals, trackers, Git merge port and integration batches. |
| [`src/schedules.ts`](src/schedules.ts) | Built-in template market, scheduled tasks, tick firing and watermarks. |
| [`src/insights.ts`](src/insights.ts) | Engineering reports, cost breakdowns, business domains and static SVG/HTML export. |
| [`src/evolution.ts`](src/evolution.ts) | Engineering RSI run review, health scoring, prescriptions and apply/dismiss. |
| [`src/local.ts`](src/local.ts) | LoopForge Local installer and uninstaller for seven coding hosts. |
| [`src/notifications.ts`](src/notifications.ts) | Notification bot, channel registry and in-memory channel. |
| [`src/system.ts`](src/system.ts) | `TeamAgentSystem` facade, OpenAPI description, MCP descriptors and bilingual admin messages. |
| [`tests/teamagent.spec.ts`](tests/teamagent.spec.ts) | Vitest coverage for executors, roles, SOPs, directory, runs, permissions, chat, sandboxes, schedules, delivery, insights, RSI, local installation and persistence. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [AgentOS host runtime](../agentos/README.md) — exposes `TeamAgentSystem` as `AgentOsRuntime.teamAgent` under `<dataDir>/teamagent/`.
- [AgentOS core](../agentos-core/README.md) — shared `AgentOsError` codes, hashing and `AuditLedger`.
- [AgentOS memory](../agentos-memory/README.md) — sibling v3.2.2 control-plane package using the same JSON-slice, audit and fail-closed conventions.

-----

<a id="model-experience"></a>
## Model Experience

### Role instructions and gathered artifacts

#### What the model sees

The run engine builds each agent node instruction from the node instruction, the role snapshot's system prompt, rules, Skills, MCP tools and the upstream artifacts declared in `consumes`; human-gate context is appended after approval. Chat Main Bot replies and `@role` consultations use deterministic local synthesis unless the host injects a custom `mainBotHandler` or executor port, so generated text is labeled as simulated control-plane output.

#### Token effect

Every agent attempt records input/output Token counts and prices them against the public price snapshot; `TeamInsightsService` aggregates Token and USD totals by model, SOP version and conversation. Chat replies estimate usage from text and generated file sizes when a custom handler omits usage. Large artifact bodies grow node prompts linearly because all declared consumed artifacts are inlined.

#### KV Cache effect

Node instructions are rebuilt per attempt in deterministic section order, but every node changes the instruction prefix and upstream artifacts, so the run engine does not share a reusable prompt prefix across nodes. Role consultations and SOP runs share the configured model and executor labels, while chat history stays in per-conversation message arrays without a dedicated cache-aware prefix layout.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **External integrations are ports and simulators** — the ten coding CLIs, Git trackers (GitHub/GitLab/Gitee/Gongfeng), notification channels and preview builders are contract ports with offline defaults or descriptors; no real network/CLI credentials or remote repositories were exercised.
- **No HTTP or MCP server process** — `openApi()` returns an OpenAPI 3.1 document and `mcpTools()` returns tool descriptors; this package does not mount an HTTP server, MCP JSON-RPC transport or static admin web UI. Admin console support is limited to translation tables.
- **Docker Socket tested via transport stub** — the Docker Engine HTTP protocol is implemented and covered with an injected transport, but no live Docker daemon or real container mount was tested.
- **Docker sandbox exec and snapshot are protocol-level** — container exec, commit/archive and preview behavior were not validated against a real daemon, and archive only removes the workspace record after attempting driver remove.
- **LoopForge Local installs host instruction files only** — the installer writes skill/command markdown into seven host directories; it does not run `npx loopforge-cli`, load host plugins or verify host pickup.
- **JSON persistence with cooperative writers** — state slices use a sibling lock plus three-way merge by element id to preserve concurrent additions and propagate deletes; there is no schema migration, notifications remain in-memory, and chat background work uses in-process queues.
- **Fixed UTC offsets and local scheduler tick** — cron uses explicit minute offsets, not IANA timezone/DST rules; schedules fire only when `tick()` is called.
- **Deterministic local synthesis** — default executor, script, preview, Git merge and chat outputs are deterministic fakes; production behavior requires injecting real ports and validating outputs.
- **Access control is rechecked at decision time** — approval decisions require project membership plus the `approve` capability; a non-empty approver list must also match the actor id or role. Chat writes and SOP run start require `workspace` and `run` capabilities, and merges require an approved merge approval. Hosts remain responsible for authenticating the actor id they pass in.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Vitest coverage in `tests/teamagent.spec.ts` verifies v3.2.4 sandbox path containment, fail-closed chat permissions, approver rechecks, mandatory merge approvals and multi-writer state merging in addition to built-in executors, role and SOP validation/versioning, password auth and project capabilities, built-in SOP runs with overrides and role-resolved gates, rollback/reject/pause/resume/takeover/cancel, failure-edge self-heal limits, three permission modes, approval inbox behavior, chat mentions and file preview, queued turns and Steer, sub-SOP orchestration, cron computation, template market versioning, scheduled firing and watermark skips, requirement-to-MR delivery and integration conflict repair, insights HTML/SVG export, RSI prescription application, local host install/uninstall, notification and sandbox/worker/facade behavior, Docker Socket transport protocol, permission-gated runs and reopen/corrupt-state persistence. Runtime wiring is covered by the v3.2.4 case in `packages/agentos/agentos/tests/runtime.spec.ts`.

</details>