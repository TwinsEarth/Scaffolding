---
description: "外部记忆 Provider 联邦：MemoryProvider seam（recall/remember/forget/explain）、内置 AgentOS 记忆 Provider、MCP 与 Mem0/RetainDB/Supermemory 原生适配器，以及租户隔离、数据驻留、保留期与冲突解决。"
kind: "package-reference"
---

# @deepseek-ai/dsh-memory-provider

[English](README.md) | 中文

## 概述

该插件提供 `ctx.memoryFederation`（`MemoryFederationService`）。它定义 `MemoryProvider` seam（`recall`、`remember`、`forget`、`explain`），把内置的 AgentOS 记忆内核注册为默认 Provider，让外部记忆服务通过通用 MCP 适配器或 Mem0 / RetainDB / Supermemory 原生 HTTP 适配器接入，并在每次联邦调用上落实租户隔离、数据驻留、保留期上限与 fact-key 冲突解决。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

按联邦配置挂载 `MemoryFederationService`：

```ts
import { Context } from '@deepseek-ai/cordis'
import MemoryFederationService, { McpMemoryProvider, Mem0MemoryProvider } from '@deepseek-ai/dsh-memory-provider'

const ctx = new Context()
await ctx.plugin(MemoryFederationService, {
  tenantId: 'acme',
  defaultProvider: 'agentos',
  builtinDataDir: '/var/lib/scaffold/memory-federation/agentos-memory',
  allowedRegions: ['sg'],
  conflictResolution: 'priority',
  providerPriority: ['agentos', 'mem0'],
})

// External provider over an MCP memory server.
ctx.memoryFederation.register(new McpMemoryProvider({
  id: 'mem0-mcp',
  residency: { local: false, region: 'sg' },
  client: mcpClient, // { callTool(name, args): Promise<unknown> }
  tools: { recall: 'memory_search', remember: 'memory_add', forget: 'memory_delete', explain: 'memory_get' },
}))

// Or a native vendor adapter (apiKey + optional baseUrl / transport).
ctx.memoryFederation.register(new Mem0MemoryProvider({ apiKey, residency: { local: false, region: 'sg' } }))

const scope = { tenantId: 'acme', userId: 'u1', projectId: 'p1' }
await ctx.memoryFederation.remember({ scope, content: 'Deploy freeze starts on Friday', factKey: 'deploy:freeze' })
const recalled = await ctx.memoryFederation.recall({ scope, query: 'deploy freeze' })
const explained = await ctx.memoryFederation.explain({ scope, id: recalled.items[0]!.sources[0]!.id })
await ctx.memoryFederation.forget({ scope, ids: [recalled.items[0]!.sources[0]!.id], reason: 'user_request' })
```

配置（`MemoryFederationService.Config`）：

| 配置项 | 默认值 | 含义 |
| --- | --- | --- |
| `tenantId` | `default` | 本联邦服务的租户；每个请求范围必须携带同一 id。 |
| `defaultProvider` | `agentos` | `remember` 未指定 Provider 时写入的目标。 |
| `builtinDataDir` | `.scaffold/memory-federation/agentos-memory` | 内置 AgentOS 记忆 Provider 的数据目录。 |
| `builtin` | `true` | 是否自动注册内置 AgentOS Provider。 |
| `allowRemotePrivate` | `false` | 是否允许 `private` 范围访问非本地驻留的 Provider。 |
| `allowedRegions` | `[]` | 远程 Provider 必须声明的允许区域；为空表示允许已声明的任意区域，非空时未声明或不匹配的 Provider 会被跳过（失败关闭）。 |
| `retentionMaxAgeDays` | `0` | 宿主机全局保留期上限（天，0 表示关闭）；召回时取宿主机与 Provider `retention.maxAgeDays` 中更严格者。 |
| `conflictResolution` | `priority` | 同一 `factKey` 内容不一致时的策略：`priority`、`recency`、`confidence` 或 `union`。 |
| `providerPriority` | `[]` | `priority` 策略下按优先级从高到低排列的 Provider id。 |
| `providerTimeoutMs` | `5000` | 单个 Provider 的 recall、forget、explain 超时（毫秒）。 |

策略保证：

- **租户隔离**：`scope.tenantId` 必须等于配置的 `tenantId`（否则 `TENANT_MISMATCH`）；`tenantId`、`userId`、`projectId` 必填（否则 `INVALID_SCOPE`）；`shared` 可见性必须给出 `sharedNamespace`。外部厂商收到带租户前缀的 id（`<tenantId>:<userId>`、`<tenantId>:<projectId>`）。
- **数据驻留**：默认 `private` 范围不会触达声明 `residency.local: false` 的 Provider（除非开启 `allowRemotePrivate`）；显式对受限 Provider 发起的 `remember`/`forget`/`explain` 会抛 `RESIDENCY_DENIED`；recall 以 `residency` 原因跳过。
- **保留期**：`expiresAt` 已过期，或 `updatedAt` 早于宿主机与 Provider `maxAgeDays` 更严格上限的条目会在召回时丢弃，并计入 `dropped`。
- **去重与冲突**：多个 Provider 返回的相同规范化内容合并为一个联邦条目（合并 sources、tags 取并集、score 取最大、confidence 取最大且缺省 0.5、`updatedAt` 取最新、过期时间取最早、`factKey` 取首个）。共享 `factKey` 但内容不同的变体按配置策略裁决；每个冲突都会给出 `winner` 与 `losers`，`union` 策略保留全部变体且 `resolved: false`。
- **故障隔离**：失败或超时的 Provider 会记入 `skipped`（`error` / `timeout`），不会让整个召回失败；缺少能力的 Provider 以 `capability` 原因跳过。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

- `src/types.ts` —— `MemoryProvider` seam（`recall` / `remember` / `forget` / `explain`）、Provider 描述符（capabilities、residency、retention、priority）、范围、联邦请求与结果结构、冲突与跳过诊断、配置，以及 `MemoryFederationError`。
- `src/federation.ts` —— `MemoryFederationService`（`ctx.memoryFederation`）：Provider 注册表（`register`、`unregister`、`providers`）、范围与租户校验、驻留策略、单 Provider 超时、保留期过滤、内容去重与 fact-key 冲突解决，以及联邦 `recall` / `remember` / `forget` / `explain`。挂载时自动注册内置 Provider。
- `src/agentos-provider.ts` —— `AgentOsMemoryProvider`：把 AgentOS 记忆内核（`@deepseek-ai/dsh-agentos-memory` 的 `AgentMemorySystem`）适配到该 seam；写入走 `writeCandidate`（去重、冲突与安全流水线），读取走 `retrieve`，删除走 `forget({ mode: 'logical' })`，`explain` 通过 `getRecord` 读取记录溯源信息。
- `src/mcp-provider.ts` —— `McpMemoryProvider`：通过 `{ callTool(name, args) }` 客户端把四类操作映射到 MCP 工具；能力由配置的工具集合推导；解析裸数组以及 `items` / `results` / `memories` 信封。
- `src/http-providers.ts` —— 基于可注入 `MemoryHttpTransport`（默认全局 `fetch`）的原生适配器：`Mem0MemoryProvider`（`POST /v1/memories/`、`POST /v2/memories/search/`、`GET|DELETE /v1/memories/{id}/`、`Authorization: Token`）、`RetainDbMemoryProvider`（`POST /v1/memory`、`POST /v1/memory/search`、`GET|DELETE /v1/memory/{id}`、`Authorization: Bearer`、`project` + `user_id`）、`SupermemoryMemoryProvider`（`POST /v3/memories`、`POST /v3/search`、`GET|DELETE /v3/memories/{id}`、`Authorization: Bearer`、`containerTags`）。
- `tests/memory-provider.spec.ts` 覆盖内置 Provider 的 remember → recall → explain → forget 闭环、重启持久化、租户与范围守卫、驻留与允许区域门禁、保留期丢弃、全部冲突策略、失败/超时/无能力 Provider 隔离、MCP 合并/explain/forget，以及每个原生适配器配假 transport 的验证。

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- Mem0、RetainDB、Supermemory 原生适配器只用注入的假 transport 验证过，未调用真实厂商账号。请求路径依据实现时各厂商公开 API 文档编写，可能发生漂移（例如 Supermemory 可能已演进到 v3 之后）。厂商 API 不一致时请覆盖 `baseUrl` 或注入 `transport`。
- RetainDB 写入是异步的，返回 trace id 而非记忆 id，因此其 `remember` 返回 `id: null`。
- 内置 AgentOS Provider 依赖数据目录边界加联邦租户校验，不会在 AgentOS 内核内加租户前缀。
- 本包只提供 seam、适配器与联邦策略；面向模型的工具、回合开始自动召回与回合结束候选写入不在此接线。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
