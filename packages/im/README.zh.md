---
description: "IM 能力族的包映射：正式 IM 网关及其可选产品组合包。"
kind: "package-group"
---

# im/：正式 IM 集成

[English](README.md) | 中文

## 概述

`im/` 组包含产品化的正式 IM 层。`im-gateway` 在现有 IM 宿主与连接器之上增加最终回复渲染、持久投递、Webhook、单写者锁与审批卡片；`im-bundle` 将这些能力组合为可选产品组合包。宿主与连接器契约见 [IM 子系统](../../docs/subsystems/im.zh.md)。

## 目录

- [包](#packages)
- [开发备注](#dev-note)

-----

<a id="packages"></a>
## 包

| 包 | 角色 | ctx 键 |
|---|---|---|
| [`im-gateway/`](im-gateway/README.zh.md) | 提供最终回复投递、outbox、Webhook、锁与审批卡片的正式 IM 网关 | `ctx.imGateway` |
| [`im-bundle/`](im-bundle/README.zh.md) | 将现有 IM 包与正式网关组合的可选宿主 Cordis patch | — |

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
