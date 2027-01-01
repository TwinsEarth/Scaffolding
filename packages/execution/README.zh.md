---
description: "执行能力族的包映射：面向本地、远程与沙箱环境的统一执行代理。"
kind: "package-group"
---

# execution/：执行环境后端

[English](README.md) | 中文

## 概述

`execution/` 组包含执行环境抽象。`execution-broker` 描述后端能力，并在本地进程、SSH 与 AgentOS 沙箱之上提供统一的 prepare/exec/snapshot/restore/promote 生命周期，包括 checkpoint 与推广门禁。底层隔离与宿主契约见 [沙箱子系统](../../docs/subsystems/sandbox.zh.md) 和 [exec-host 子系统](../../docs/subsystems/exec-host.zh.md)。

## 目录

- [包](#packages)
- [开发备注](#dev-note)

-----

<a id="packages"></a>
## 包

| 包 | 角色 | ctx 键 |
|---|---|---|
| [`execution-broker/`](execution-broker/README.zh.md) | 面向本地、SSH 与沙箱提供方的统一执行环境代理 | `ctx.executionBroker` |

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
