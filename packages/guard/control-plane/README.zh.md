---
description: "控制面收敛与统一 trace：schedule、approval、sandbox、memory 四域各自唯一权威 owner，委托链与运行时审计，覆盖七个域并支持 W3C 上下文与密钥脱敏的统一 trace 存储。"
kind: "package-reference"
---

# @deepseek-ai/dsh-control-plane

[English](README.md) | 中文

## 概述

本插件提供 `ctx.controlPlane`（`ControlPlaneService`）。它把四个控制域——`schedule`、`approval`、`sandbox` 与 `memory`——各自收敛到唯一权威 owner，网关和适配器只能以委托者身份登记且委托链必须终止于该域权威 owner，并维护哈希链防篡改审计。同时实现 P2-3 统一 trace 规范，覆盖 `turn`、`step`、`tool`、`model`、`memory`、`approval` 与 `delivery` 七个域，支持 W3C Trace Context 传播、自动密钥脱敏、JSONL 持久化与域覆盖度检查。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

挂载 `ControlPlaneService` 指定持久化目录，并对运行时收敛情况做审计：

```ts
import { Context } from '@deepseek-ai/cordis'
import ControlPlaneService, { formatTraceparent, parseTraceparent } from '@deepseek-ai/dsh-control-plane'

const ctx = new Context()
await ctx.plugin(ControlPlaneService, { dataDir: '/var/lib/scaffold/control-plane' })

// 1. Four domains each have exactly one authority.
const scheduleSpec = ctx.controlPlane.specification('schedule')
console.log(scheduleSpec.authorityId) // 'dsh:schedule'

// 2. Adapters/gateways delegate upward; only the authority itself passes assertAuthoritative.
ctx.controlPlane.assertAuthoritative('approval', 'dsh:approval-hub')
// Throws ControlPlaneError with code NOT_AUTHORITY and writes an authority.denied audit record:
// ctx.controlPlane.assertAuthoritative('approval', 'dsh:user-approval')

// 3. Register an external memory provider under the federation gateway (NOT as a second local authority).
ctx.controlPlane.registerParticipant({
  domain: 'memory',
  id: 'external:mem0:tenant-a',
  role: 'adapter',
  delegatesTo: 'scaffold:memory-federation',
  description: 'Mem0 provider scoped to tenant-a',
})
const chain = ctx.controlPlane.delegationChain('memory', 'external:mem0:tenant-a')
// ['external:mem0:tenant-a', 'scaffold:memory-federation', 'agentos:memory']

// 4. Unified trace across the seven domains with W3C propagation.
const turn = ctx.controlPlane.traceSpan('turn', 'user-turn', { sessionId: 's-1' })
const headers = { traceparent: turn.traceparent() }
const remoteCtx = parseTraceparent(headers.traceparent)
const step = turn.child('step', 'model-step')
const model = step.child('model', 'chat-completions', { apiKey: 'sk-never-store-this' })
model.end('ok')
step.end('ok')
turn.end('ok')
console.log(formatTraceparent({ traceId: turn.traceId, spanId: turn.spanId }), remoteCtx?.spanId)
console.log(ctx.controlPlane.traceCoverage('s-1').missing) // other domains not yet traced
```

默认域权威映射（`DEFAULT_DOMAIN_OWNERSHIP`）：

| 域 | 唯一权威（`authorityId`） | 运行时服务键 | 网关与适配器（`delegatesTo` 链） |
| --- | --- | --- | --- |
| `schedule` | `dsh:schedule` | `ctx.schedule`（`ScheduleService`） | `teamagent:schedule`（`TeamScheduleAdapter`）委托给 `dsh:schedule` |
| `approval` | `dsh:approval-hub` | `ctx.approvalHub`（`ApprovalHubService`） | `dsh:user-approval`、`agentos:policy` 与 `teamagent:human-gate` 委托给 `dsh:approval-hub` |
| `sandbox` | `dsh:sandbox` | `ctx.sandbox`（`SandboxProvider`） | `dsh:execution-broker` 与 `agentos:sandbox` 委托给 `dsh:sandbox` |
| `memory` | `agentos:memory` | `AgentOsRuntime.memory`（`AgentMemorySystem`，不在 `ctx` 顶层） | `scaffold:memory-federation`（`ctx.memoryFederation`）作为网关委托给 `agentos:memory`；外部 provider 委托给该网关 |

配置项（`ControlPlaneService.Config`）：

| 键 | 默认值 | 含义 |
| --- | --- | --- |
| `dataDir` | `''`（解析为 `<cwd>/.scaffold/control-plane`） | `ownership.json`、`trace.jsonl` 与哈希链 `audit.jsonl` 所在目录。 |
| `maxInMemoryTraces` | `5000` | 内存环形缓冲容量上限（最小 16）。 |
| `persistTraces` | `true` | 将 trace 追加写入 `trace.jsonl` 并在启动时读回。 |
| `redactAttributes` | `true` | 对 trace 属性中的敏感键、内联 token 与嵌套对象脱敏。 |
| `maxAttributeLength` | `512` | 单条 trace 字符串属性最大长度。 |
| `registerDefaults` | `true` | 首次初始化时写入默认非权威参与者。 |

-----

## 所有权不变量

- **每域唯一权威**：在同一域注册另一个不同 `id` 的 `authority` 会抛出 `ControlPlaneError`（code 为 `OWNER_CONFLICT`）。变更权威必须调用带非空 `reason` 的 `overrideAuthority(domain, newAuthorityId, reason)`，它会将原权威降级为委托给新权威的适配器以保持既有委托链收敛，并记录 `authority.override` 审计。
- **拓扑序委托链**：非权威参与者（`gateway` 或 `adapter`）必须提供非空 `delegatesTo`，且目标必须是**同一域内已注册**的参与者。按注册顺序天然构成 DAG；环、悬空目标与跨域跳转不可能发生，分别以 `OWNER_CONFLICT`、`DELEGATION_ORPHAN` 或 `INVALID_PARTICIPANT` 拒绝（链长上限 64）。
- **严格权威语义**：仅当 `role === 'authority'` 且 `id` 等于该域 `authorityId` 时，`isAuthoritative` / `assertAuthoritative` 才返回 true。网关（`scaffold:memory-federation`）和适配器（`teamagent:schedule`、`dsh:user-approval`、`dsh:execution-broker` 等）必须委托给权威服务，不能成为第二 owner。
- **运行时审计**：`auditRuntime({ requireMountedAuthorities })` 检查各域单权威完整性、每个参与者委托链是否收敛到该域权威，以及参与者之间是否存在 `ctx.<serviceKey>` 键冲突；当 `requireMountedAuthorities: true` 时，若某权威声明的 `ctx` 服务键未挂载也会判为不收敛。

## Trace 规范与脱敏

- **覆盖域**：`turn`、`step`、`tool`、`model`、`memory`、`approval`、`delivery`（`REQUIRED_TRACE_DOMAINS`）。`traceCoverage(sessionId?)` 返回 `required`、`observed`、`missing` 和 `complete`。
- **W3C 上下文**：`formatTraceparent` 与 `parseTraceparent` 校验 32 位十六进制 traceId 与 16 位十六进制 spanId，拒绝全零、`ff` 版本号与大写十六进制；`TraceSpan.child(...)` 自动继承 `traceId` 并设置 `parentSpanId`。对同一个 span 重复调用 `.end()` 直接返回首次记录的事件，不会重复追加。
- **脱敏规则**：键名命中 `token`、`secret`、`password`、`apiKey`、`authorization`、`cookie`、`credential`、`privateKey`、`sessionId` 或 `signing` 时置为 `[REDACTED]`；字符串中的 `sk-*`、`gh*_`、`xox*`、`Bearer`/`Basic` 令牌、JWT 与 `password=`/`token=` 赋值会打码，并按 `maxAttributeLength` 截断；嵌套对象/数组替换为 `sha256` 摘要指纹，绝不原样展开。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

- `src/types.ts` — `ControlDomain`、`ParticipantRole`、`DomainOwnershipSpec`、`ControlParticipant`、trace 类型（`TraceDomain`、`TraceEvent`、span 选项、`TraceCoverage`）、`ControlPlaneConfig`，以及 `ControlPlaneError`（继承 `HarnessError`）。
- `src/ownership.ts` — `CONTROL_DOMAINS`、`DEFAULT_DOMAIN_OWNERSHIP`、`DEFAULT_ADAPTERS`、`OwnershipRegistry`（拓扑注册、委托链校验、`overrideAuthority`、`audit`）、`parseOwnershipSnapshot` 与 `registryOptionsFromSnapshot`（安全重启恢复）。
- `src/trace.ts` — `REQUIRED_TRACE_DOMAINS`、W3C trace/span id 工具、`redactTraceAttributes`、`TraceSpan` 与 `UnifiedTraceStore`（有界环形缓冲 + JSONL 追加与尾部读回）。
- `src/service.ts` — `ControlPlaneService`（`ctx.controlPlane`）：`ownership.json` 通过临时文件 + fsync + rename 原子写入；复用 `dsh-extension-trust` 的 `HashChainAuditLog` 记录防篡改审计；提供 trace 委托方法。不声明自定义 Cordis `Events` 作用域，也不修改 `MessageSourceMap`。

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- `ctx.controlPlane` 在调用方主动询问（`isAuthoritative`、`assertAuthoritative`、`registerParticipant`）时执行所有权判定并审计运行时挂载情况，但不会自动改写 `ScheduleService`、`ApprovalService` 或 `AgentOsRuntime` 内部的所有调用点去强制路由到 `approvalHub` 或 `ctx.sandbox`。把各子系统具体调用点接到权威服务属于后续分步接线工作。
- 所有权与审计持久化使用本地原子重命名和单进程 JSONL 哈希链；多个进程并发写同一个 `dataDir` 时本包不提供跨进程文件锁协调。
- trace 存储写入本地 `trace.jsonl`，本身不直接向 OpenTelemetry collector 导出 OTLP span（`packages/telemetry/otel`）；若需导出 OTLP，由调用方接入对应的 exporter sink。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
