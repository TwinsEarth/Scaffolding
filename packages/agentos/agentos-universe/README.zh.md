---
description: "AgentOS 宇宙控制器：会话访问范围隔离、主 Agent 宇宙工具、任务生命周期、收纳登记与 W2M 编队桥接。"
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-universe

[English](README.md) | 中文

## 概述

运行 AgentOS 宇宙控制器：仅接纳 Token 策略已确认的会话进入宇宙，暴露 27 个主 Agent 工具规格，并将主 Agent 会话访问限制为已进入宇宙的会话、用户显式引用的会话以及主系统会话自身。激进任务路由到瓮城沙箱。持久化投影折叠宇宙状态，调用方无法借此读取无关会话。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

以宿主插件提供的 `UniverseHostBridge` 适配器构造 `UniverseController`，并调用 `createMainAgentToolSpecs` 获取挂载进智能体循环的工具定义。通过 `foldUniverseEvent` 或 `createUniverseProjectionDefinition` 将按会话隔离的事件折叠为界面与控制器视图。

### 何时选择本包

当宿主需要将宇宙准入、任务步骤、瓮城下沉、会话收纳与工具路由统一为一个状态机协调时选择本包。本包不直接注册 Cordis 工具；由 `@deepseek-ai/dsh-agentos` 将这些纯工具规格与桥接接口适配为宿主插件注册。

### 关键导出

- **`UniverseController`** — 在 Token 确认后接纳会话、执行会话访问白名单并分派任务与工具调用。
- **`createMainAgentToolSpecs`** — 返回 27 个主 Agent 工具的输入结构与路由元数据。
- **`createUniverseProjectionDefinition` 与 `foldUniverseEvent`** — 将持久宇宙事实折叠为 `UniverseState` 与 `UniverseView`。
- **`AdoptionRegistry`、`MissionService` 与 `W2mAdapter`** — 会话收纳记录、任务审计步骤与 W2M 编队分派。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

主 Agent 会话查询按顺序核对三类来源：当前发起请求的会话、已记录进入宇宙的会话，以及用户在本次调用中显式引用的会话；其余会话一律以类型化错误拒绝。进入宇宙前检查 Token 确认状态；放宽策略导致重置后必须重新确认才能再次进入。瓮城分派经由沙箱管理器或宿主桥接完成，而非在 pre-execute 钩子中改写工具参数。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 控制器、投影、工具、任务、登记表与 W2M 桥桶导出。 |
| [`src/universe.ts`](src/universe.ts) | `UniverseController` 准入、会话范围守卫与工具分派。 |
| [`src/tools.ts`](src/tools.ts) | `MainAgentToolName` 联合类型与 27 个工具规格。 |
| [`src/projection.ts`](src/projection.ts) | 宇宙投影定义、事件折叠与视图映射。 |
| [`src/mission.ts`](src/mission.ts) | `MissionService` 步骤、状态迁移与复盘记录。 |
| [`src/registry.ts`](src/registry.ts) | `AdoptionRegistry` 会话收纳登记。 |
| [`src/w2m.ts`](src/w2m.ts) | `W2mBridge` 契约与 W2M 适配器分派记录。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

阅读宿主插件与沙箱桥接包了解宇宙如何挂载。

- [AgentOS 宿主插件](../agentos/README.zh.md)——挂载 27 个宇宙工具规格与生命周期钩子。
- [AgentOS 沙箱路由](../agentos-sandbox/README.zh.md)——提供瓮城与容器执行后端。
- [AgentOS Token 智能](../agentos-token/README.zh.md)——提供进入宇宙必需的 Token 确认门禁。

-----

<a id="model-experience"></a>
## 模型体验

间接地，通过由宿主插件注册进模型工具管线的 27 个主 Agent 工具规格发挥作用。

#### KV Cache 影响

宿主挂载这 27 个工具结构时会引入固定的工具前缀块；对话上下文与历史缓存仍由会话与循环层各自负责。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


以下约束描述当前宇宙控制器行为，属于包边界而非任务积压。

- **依赖宿主桥接** — 控制器把真实模型、会话、沙箱与持久化副作用委托给传入的宿主桥接。
- **会话访问白名单严格** — 不在宇宙内且未经用户显式引用的无关会话一律被拒绝访问。
- **W2M 桥接可选** — 通过 W2M 编队分派需要配置 `W2mBridge`；本地宇宙协同不依赖它也能运行。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

测试断言 `MAIN_AGENT_TOOL_NAMES` 的 27 个工具名精确集合，并覆盖跨会话越权拒绝用例。

</details>
