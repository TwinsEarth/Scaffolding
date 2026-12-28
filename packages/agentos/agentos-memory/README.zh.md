---
description: "AgentOS Agent Memory：分层工作与长期记忆，覆盖写入流水线、安全隔离、可重建索引、生命周期管理、上下文工程与记忆进化。"
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-memory

[English](README.md) | 中文

## 概述

AgentOS 的分层 Agent Memory：带滚动摘要的会话工作记忆、由哈希链原始归档支撑的持久化结构化记录、可重建的关键词/向量/图索引、用户/项目/会话/共享命名空间隔离、提示注入隔离区、抽取与去重/合并/冲突替换写入流水线、生命周期管理（更新、压缩、整合、遗忘、恢复、重平衡）、Token 预算上下文工程，以及基于任务结果的记忆进化。数据持久化在 `<dataDir>/agent-memory/`，并复用宿主审计账本。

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

使用数据目录、可选策略覆盖、架构预设、自定义 embedder 与审计账本构造 `AgentMemorySystem`，再通过 `AgentOsRuntime.memory` 暴露或直接调用。通过 `writeInput` 写入任务输入、通过 `writeCandidate` 写入显式候选；用 `retrieve` 检索；用 `assembleContext` 组装模型上下文；用 `update`、`compress`、`consolidate`、`forget`、`restore`、`promote` 与 `rebalance` 管理记录；用 `evolve` 记录任务结果并提炼记忆。

### 何时选择本包

当 Agent 同时需要短期会话上下文与持久、可校验的长期记忆，并要求严格租户隔离、来源证据、确定性写入决策（去重、合并、冲突替换）、生命周期控制与可重建检索索引时选择本包。不要将其当作分布式数据库或跨用户共享服务。

### 关键导出

- **`AgentMemorySystem`** — 组合工作记忆、存储、索引、安全、写入流水线、管理、检索、上下文组装、进化与缓存的门面。
- **`MemoryStore`** — 结构化 `records.json` 与哈希链 `raw.jsonl` 归档，支持快照恢复与篡改校验。
- **`MemoryIndexes`** — TF-IDF `KeywordIndex`、配合 `HashConceptEmbedder` 的确定性 `VectorIndex` 与一跳 `GraphIndex`；全部可由记录重建。
- **`MemorySecurityGuard`** — 租户/会话/共享命名空间授权、脱敏、提示注入隔离与不可信来源降级。
- **`MemoryWriter`** — 抽取、精确/近似去重、冲突替换与合并写入流水线。
- **`MemoryManager`** — 更新、压缩、整合、遗忘（逻辑/物理/TTL/容量）、恢复、提升、重平衡与容量驱逐。
- **`MemoryRetriever` / `ContextAssembler`** — 关键词/语义/混合重排、严格 Token 预算、来源标记与 LRU 检索缓存。
- **`MemoryEvolution`** — 确定性结果反馈、反思与情景/程序性/语义候选记忆抽取。
- **`WorkingMemory`** — 有界会话窗口与滚动 Token 预算摘要，持久化为 `working-memory.json`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节——点击展开</summary>

`AgentMemorySystem` 在 `<dataDir>/agent-memory/` 下保存 `records.json`（带内容摘要的结构化记录）、`raw.jsonl`（仅追加的哈希链原始记录快照；创世摘要为 64 个 0；物理删除时压缩并重链）、`working-memory.json`（每会话最近条目与滚动摘要）以及 `indexes/{keyword,vectors,graph,meta}.json`。打开时，索引仅在协议版本、索引数量与 generation 摘要同结构化记录一致时加载；缺失或损坏的索引由记录重建。每次写入先做范围授权、安全筛查、抽取补全，再按精确重复 → 近似重复 → 冲突替换 → 合并 → 新建决策，先持久化再返回，并使检索缓存失效。所有变更写入共享 `AuditLedger` 事件（`memory.write`、`memory.evolution`、`memory.forget` 等）。`MemoryRecord.contentDigest` 覆盖内容与来源字段，排除访问统计、tier、状态、删除与替换链接。

### 源码地图

| 文件 | 作用 |
|---|---|
| [`src/index.ts`](src/index.ts) | 记忆门面、组件与类型的统一导出。 |
| [`src/types.ts`](src/types.ts) | 全部共享类型、默认策略与严格 `resolveMemoryPolicy`。 |
| [`src/system.ts`](src/system.ts) | `AgentMemorySystem` 组合、门面方法、统计与校验。 |
| [`src/security.ts`](src/security.ts) | 范围规范化、隔离、脱敏、污染检查与降级规则。 |
| [`src/storage.ts`](src/storage.ts) | `MemoryStore` 结构化快照、原始哈希链、恢复与校验。 |
| [`src/indexing.ts`](src/indexing.ts) | `KeywordIndex`、`VectorIndex`、`GraphIndex`、`HashConceptEmbedder` 与 `MemoryIndexes`。 |
| [`src/text.ts`](src/text.ts) | 规范化、分词、相似度、切分与 Token 估算辅助函数。 |
| [`src/record.ts`](src/record.ts) | 记录创建、摘要计算、修订与过期辅助函数。 |
| [`src/extract.ts`](src/extract.ts) | 输入切分、分类、关系/实体抽取与证据构建。 |
| [`src/writer.ts`](src/writer.ts) | 写入流水线决策与冲突检测。 |
| [`src/management.ts`](src/management.ts) | 更新、压缩、整合、遗忘、恢复、提升、重平衡与容量。 |
| [`src/retrieval.ts`](src/retrieval.ts) | 访问过滤打分、重排、Token 预算、访问计数与缓存。 |
| [`src/context.ts`](src/context.ts) | 确定性提示组装、块预算核算与来源标记。 |
| [`src/working.ts`](src/working.ts) | 会话工作记忆窗口、滚动摘要与持久化。 |
| [`src/evolution.ts`](src/evolution.ts) | 结果反馈、反思与候选记忆抽取。 |
| [`src/cache.ts`](src/cache.ts) | 有界序列化 LRU 检索结果缓存。 |
| [`src/io.ts`](src/io.ts) | 同目录原子文本写入。 |
| [`tests/memory.spec.ts`](tests/memory.spec.ts) | 覆盖写入、隔离、存储、检索、上下文、工作记忆、生命周期与进化的 Vitest 用例。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [AgentOS 宿主运行时](../agentos/README.zh.md) — 将 `AgentMemorySystem` 暴露为 `<dataDir>/agent-memory/` 下的 `AgentOsRuntime.memory`。
- [AgentOS 核心](../agentos-core/README.zh.md) — 记忆写入使用的共享错误码、脱敏、哈希与审计账本。
- [AgentOS 网格](../agentos-mesh/README.zh.md) — 同样持久化本地状态并复用宿主审计账本的相邻控制面包。

-----

<a id="model-experience"></a>
## 模型体验

### 组装后的记忆提示

#### 模型看到什么

仅当宿主调用 `assembleContext` 时记忆才进入模型输入：确定性提示包含 `## Instructions`、`## Task`、`## Relevant Memory` 与 `## Tool Results` 段落。相关记忆行携带 `[memory:<id>] (kind/retention, score=..., verified|unverified)` 来源标记；工作记忆首先出现并附滚动摘要与最近条目。任何记录进入提示前都会经过访问过滤、过期检查与安全隔离。

#### Token 影响

上下文组装严格执行 `tokenBudget`、`reserveForResponse` 与检索 Token 预算并支持截断；放不下的记忆会被截断或记入 `droppedMemoryIds`。工作记忆将每个会话限制在 `workingTokenBudget` 内的 `workingWindowSize` 条目，并把更旧条目压缩进 `summaryTokenBudget` 摘要。写入或进化记忆本身不消耗模型 Token，除非宿主注入组装后的提示。

#### KV Cache 影响

段落顺序与记忆来源标记是确定性的，因此未变化的指令、任务与记忆块可保持可复用的请求前缀；追加新记忆或改变命中集合只会改变 `## Relevant Memory` 尾部，较早段落保持稳定。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **本地单进程持久化** — 结构化记录、原始归档、工作记忆与索引均为本地 JSON/JSONL 文件；未包含关系型数据库、远程向量数据库与图数据库适配器。
- **仅支持显式表示** — 安全筛查拒绝参数化与潜在记忆表示；只存储 Token 级显式记录。
- **仅同用户共享命名空间** — 共享记忆需要显式 `sharedNamespaces` 授权且仍限定在同一用户与项目内；未实现跨用户共享记忆。
- **图打分为混合信号** — 图检索只参与混合排序权重，不作为独立检索策略暴露。
- **默认 embedder 为词法级** — `HashConceptEmbedder` 提供确定性离线相似度；稠密语义词向量需要注入由提供方支持的 `MemoryEmbedder`。
- **协作式维护** — 分层重平衡、整合、保留期清理与容量驱逐仅在宿主调用时执行；没有后台调度器，除乐观 `expectedRevision` 检查外无多写者锁。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

`tests/memory.spec.ts` 的 Vitest 覆盖抽取与分类、精确/近似重复与合并/冲突替换、范围与共享命名空间隔离、隔离区与不可信降级、持久化重开、索引重建与原始归档恢复、损坏检测、关键词/语义/图混合打分、缓存与访问计数、预算上下文组装、工作记忆摘要持久化、更新/压缩/整合/遗忘/恢复/容量/重平衡/提升、进化与审计集成。运行时接线由 `packages/agentos/agentos/tests/runtime.spec.ts` 的 v3.2.2 用例覆盖。

</details>