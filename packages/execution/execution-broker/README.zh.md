---
description: "执行环境代理：统一本地、SSH 与 AgentOS 沙箱后端的环境能力矩阵及 prepare/exec/snapshot/restore/promote 生命周期，支持 LayerFS checkpoint 与推广门禁。"
kind: "package-reference"
---

# @deepseek-ai/dsh-execution-broker

[English](README.md) | 中文

## 概述

该插件提供 `ctx.executionBroker`。它用文件边界、网络策略、持久性、快照支持、隔离级别、平台、架构与成本描述每个已注册后端，并暴露统一的 `prepare`、`exec`、`snapshot`、`restore`、`promote` 生命周期。内置后端覆盖本地进程、SSH 传输与 AgentOS 沙箱提供方；不可信任务只有在具备容器或虚拟机隔离时才可执行，否则失败关闭。风险任务在执行前后自动创建 LayerFS checkpoint，推广则需要显式审批以及（对代码或强制任务）Rattle 证明门禁。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

挂载 `ExecutionBrokerService` 并注册 `LocalExecutionBackend`、`SshExecutionBackend` 或 `AgentOsSandboxBackend`。为风险任务挂接 `LayerFsCheckpointBridge`，为 Rattle 验证挂接推广门禁。可通过 `environments()` 查看实时能力矩阵，通过 `auditEvents()` 查看决策轨迹。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

- `src/index.ts` 定义环境描述、后端契约、本地/SSH/AgentOS 沙箱适配器、目录哈希、不可信隔离检查、checkpoint 钩子、快照/恢复哈希校验与推广审批门禁。
- `tests/execution-broker.spec.ts` 覆盖能力矩阵、不可信任务失败关闭、跨后端命令一致性、快照/恢复哈希一致、推广审批校验、风险 checkpoint 以及 Rattle 门禁拒绝/通过。

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

真实 Docker、SSH 与 LayerFS 二进制通过后端提供方/传输注入；缺少这些依赖的环境通过假实现验证代理，并对不可信或风险任务失败关闭。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
