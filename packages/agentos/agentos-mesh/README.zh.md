---
description: "AgentOS 个人智能体网格：队长身份、leader 租约、哈希链事件日志、异构放置、主动观察、能力接缝与统一审批。"
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-mesh

[English](README.md) | 中文

## 概述

个人智能体网格的控制面：单一队长身份、leader 栅栏哈希链事件日志、异构节点放置、主动意图评估、能力接缝路由与统一审批。全部状态持久化在本地 `personal-mesh` 目录，并复用宿主审计账本。调度、审批与能力解析均为确定性逻辑且失败关闭。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

使用数据目录与可选审计账本构造 `PersonalAgentMesh`，再通过 `AgentOsRuntime.mesh` 暴露。使用 `MeshRegistry` 注册节点、认领 leader epoch，以 leader 身份追加脱敏事件，规划放置，评估主动意图，绑定能力提供者，并通过 `MeshApprovalInbox` 统一路由审批。

### 何时选择本包

当多台设备或隔离 Worker 需要共享一个队长身份、可重放事实流、能力隔离与单一审批队列时选择本包。不要将其当作多写者共识协议：事件日志在每个 epoch 内仅允许单一写者并拒绝分叉。

### 关键导出

- **`PersonalAgentMesh`** — 组合注册表、事件日志、调度器、主动引擎、能力接缝与审批收件箱的门面。
- **`MeshRegistry`** — 节点注册、信任与心跳状态、过期与 leader epoch 租约。
- **`MeshEventLog`** — 仅追加的 SHA-256 哈希链 JSONL 事件流，支持游标导入导出与分叉。
- **`MeshScheduler`** — 基于合格节点的确定性放置计划与 DAG 排序。
- **`ProactiveEngine`** — 规则匹配、去重、抑制窗口与 Token 预算，仅产出意图。
- **`CapabilitySeam`** — 提供者绑定以及失败关闭的文件系统、Shell、CUA 解析。
- **`MeshApprovalInbox`** — G2 审批队列、G3 硬拒绝与摘要绑定的单次消费。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

`PersonalAgentMesh` 在其 `dataDir` 下保存 `registry.json`、`log.jsonl`、`proactive-state.json`、`approvals.json` 与 `capabilities.json`，并复用宿主 `AuditLedger` 记录安全相关状态转换。事件先脱敏再参与哈希；日志在每个 leader epoch 内强制单一写者，导入时拒绝摘要分歧或断链。放置先按归属、信任、隐私、能力、隔离、负载与延迟过滤节点，再进行确定性评分。能力查询要求绝对路径位于规范化后的允许根内，无匹配绑定时失败关闭。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 网格门面与子系统类型的桶导出。 |
| [`src/control.ts`](src/control.ts) | `PersonalAgentMesh` 组合、快照与 leader 栅栏追加。 |
| [`src/registry.ts`](src/registry.ts) | `MeshRegistry` 身份、节点、信任、租约与持久化。 |
| [`src/log.ts`](src/log.ts) | `MeshEventLog` 哈希链事件流、导入导出、校验与分叉。 |
| [`src/scheduler.ts`](src/scheduler.ts) | `MeshScheduler` 放置评分与 DAG 计划。 |
| [`src/proactive.ts`](src/proactive.ts) | `ProactiveEngine` 规则、抑制与预算状态。 |
| [`src/capability-seam.ts`](src/capability-seam.ts) | `CapabilitySeam` 提供者绑定与路径包含校验。 |
| [`src/approval-inbox.ts`](src/approval-inbox.ts) | `MeshApprovalInbox` 队列状态、过期与消费。 |
| [`src/types.ts`](src/types.ts) | 共享网格常量与类型定义。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

查看宿主运行时与相邻 AgentOS 包如何集成网格。

- [AgentOS 宿主运行时](../agentos/README.zh.md) — 将 `PersonalAgentMesh` 挂载为 `<dataDir>/personal-mesh/` 下的 `AgentOsRuntime.mesh`。
- [AgentOS 核心](../agentos-core/README.zh.md) — 提供严格错误码、脱敏、摘要与共享审计账本。
- [AgentOS 沙箱](../agentos-sandbox/README.zh.md) — 网格放置与能力绑定所引用的执行隔离层级。

-----

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

以下约束界定 v3.2.1 M0 控制面的边界。

- **本地单进程持久化** — 注册表、日志、主动状态、能力绑定与审批均为本地 JSON/JSONL 文件；分布式共识与远程传输延期。
- **不包含执行或工具层** — 调度器只产出计划、主动引擎只产出意图、审批只做门禁；它们都不直接执行动作。
- **文件权限校验为词法级** — 能力路径包含只做词法规范化，不解析符号链接或挂载别名。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

Vitest 覆盖 leader 栅栏、日志分叉检测与篡改校验、确定性放置、主动抑制、能力路径逃逸与审批单次消费。多设备与 Relay 验证在 M0 仍为 NOT_RUN。

</details>
