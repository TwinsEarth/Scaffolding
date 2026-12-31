---
description: "Execution broker: a unified environment capability matrix and prepare/exec/snapshot/restore/promote lifecycle over local, SSH, and AgentOS sandbox backends, with LayerFS checkpoints and a promotion gate."
kind: "package-reference"
---

# @deepseek-ai/dsh-execution-broker

English | [中文](README.zh.md)

## Summary

This plugin provides `ctx.executionBroker`. It describes each registered backend with file boundaries, network policy, persistence, snapshot support, isolation level, platform, architecture, and cost, then exposes a single `prepare`, `exec`, `snapshot`, `restore`, and `promote` lifecycle. Built-in backends cover local processes, SSH transports, and AgentOS sandbox providers; untrusted tasks fail closed unless container or VM isolation is available. Risk tasks take LayerFS checkpoints before and after execution, and promotion requires explicit approval plus, for code or required tasks, a Rattle proof gate.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `ExecutionBrokerService` and register `LocalExecutionBackend`, `SshExecutionBackend`, or `AgentOsSandboxBackend` instances. Attach a `LayerFsCheckpointBridge` for risk-task checkpoints and a promotion gate for Rattle verification. Inspect `environments()` for the live capability matrix and `auditEvents()` for the decision trail.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- `src/index.ts` defines environment descriptors, backend contracts, local/SSH/AgentOS sandbox adapters, directory hashing, untrusted isolation checks, checkpoint hooks, snapshot/restore hash verification, and promotion approval gates.
- `tests/execution-broker.spec.ts` covers the capability matrix, untrusted fail-closed behavior, cross-backend command consistency, snapshot/restore hash equality, promotion approval checks, risk checkpoints, and Rattle gate rejection/acceptance.

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

Real Docker, SSH, and LayerFS binaries are injected through backend providers/transports; environments without them exercise the broker through fakes and fail closed for untrusted or risk tasks.

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
