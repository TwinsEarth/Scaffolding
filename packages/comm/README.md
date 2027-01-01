---
description: "Package map for the Scaffold communication family: the in-process agent communication layer, external SDK gateway, audit chain, and Rattle proof gate."
kind: "package-group"
---

# comm/ — Scaffold communication

English | [中文](README.zh.md)

## Summary

The `comm/` group contains the Scaffold main communication layer added on top of DeepSeek Harness. It provides tree-scoped agent messaging, a permission-gated external SDK gateway, tamper-evident audit verification, and Rattle proof gates with promotion controls. See the [comm subsystem](../../docs/subsystems/comm.md) for the shared contract.

## Table of Contents

- [Packages](#packages)
- [Dev Note](#dev-note)

-----

<a id="packages"></a>
## Packages

| Package | Role |
|---|---|
| [`comm/`](comm/README.md) | Internal agent communication protocol, external SDK gateway, shared audit chain, and Rattle proof gate |

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This group is maintained by Scaffold outside the upstream DeepSeek Harness package hierarchy.

</details>
