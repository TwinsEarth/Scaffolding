---
description: "Scaffold 通讯能力族的包映射：进程内 Agent 通信层、外部 SDK 网关、审计哈希链与 Rattle 证明门禁。"
kind: "package-group"
---

# comm/：Scaffold 通讯

[English](README.md) | 中文

## 概述

`comm/` 组包含在 DeepSeek Harness 之上新增的 Scaffold 主通讯层，提供树内 Agent 消息路由、带权限控制的外部 SDK 网关、可校验的防篡改审计，以及带晋升控制的 Rattle 证明门禁。共享契约见 [comm 子系统](../../docs/subsystems/comm.zh.md)。

## 目录

- [包](#packages)
- [开发备注](#dev-note)

-----

<a id="packages"></a>
## 包

| 包 | 职责 |
|---|---|
| [`comm/`](comm/README.zh.md) | Agent 内部通信协议、外部 SDK 网关、共享审计链与 Rattle 证明门禁 |

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文（展开查看）</summary>

本组由 Scaffold 在上游 DeepSeek Harness 包体系之外维护。

</details>
