---
description: "Package map for the IM capability family: the formal IM gateway and its optional product bundle."
kind: "package-group"
---

# im/ — formal IM integration

English | [中文](README.zh.md)

## Summary

The `im/` group contains the formal productized IM layer. `im-gateway` adds final-reply rendering, durable delivery, webhooks, writer locks, and approval cards on top of the existing IM host and connectors; `im-bundle` composes those pieces as an optional product bundle. See the [IM subsystem](../../docs/subsystems/im.md) for the host and connector contracts.

## Table of Contents

- [Packages](#packages)
- [Dev Note](#dev-note)

-----

<a id="packages"></a>
## Packages

| Package | Role | ctx key |
|---|---|---|
| [`im-gateway/`](im-gateway/README.md) | Formal IM gateway with final-reply delivery, outbox, webhooks, locks, and approval cards | `ctx.imGateway` |
| [`im-bundle/`](im-bundle/README.md) | Optional Host Cordis patch composing existing IM packages with the formal gateway | — |

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
