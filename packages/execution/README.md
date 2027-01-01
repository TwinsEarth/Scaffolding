---
description: "Package map for the execution capability family: unified execution brokers over local, remote, and sandboxed environments."
kind: "package-group"
---

# execution/ — execution environment backends

English | [中文](README.zh.md)

## Summary

The `execution/` group contains the execution environment abstraction. `execution-broker` describes backend capabilities and provides a single prepare/exec/snapshot/restore/promote lifecycle over local processes, SSH, and AgentOS sandboxes, including checkpoint and promotion gates. See the [sandbox subsystem](../../docs/subsystems/sandbox.md) and [exec-host subsystem](../../docs/subsystems/exec-host.md) for the underlying confinement and host contracts.

## Table of Contents

- [Packages](#packages)
- [Dev Note](#dev-note)

-----

<a id="packages"></a>
## Packages

| Package | Role | ctx key |
|---|---|---|
| [`execution-broker/`](execution-broker/README.md) | Unified execution environment broker over local, SSH, and sandbox providers | `ctx.executionBroker` |

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
