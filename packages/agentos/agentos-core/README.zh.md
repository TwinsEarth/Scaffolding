---
description: "共享 AgentOS 基础原语：类型化错误码、特性开关、规范化哈希、密钥脱敏与仅追加审计账本。"
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-core

[English](README.md) | 中文

## 概述

使用 AgentOS 核心原语在 AgentOS 领域包之间共享稳定的机器错误码、G0–G3 分阶段特性开关、确定性 JSON 哈希、密钥脱敏与防篡改审计记录。默认特性开关在显式启用且前置阶段开启之前保持所有阶段关闭。规范化哈希拒绝非 JSON 值，密钥脱敏会从审计负载中移除凭据形态的字符串。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

当任何 AgentOS 模块需要共享常量、类型化错误码、特性开关解析、哈希、脱敏或审计链时，从 `@deepseek-ai/dsh-agentos-core` 桶导出导入。

### 何时选择本包

当代码必须抛出带 `AGENTOS_*` 机器码的 `AgentOsError`，或基于 `FeatureFlags` 折叠门禁状态时，选择本包作为 AgentOS 领域包的依赖根。它不注册任何 Cordis 插件、服务、工具或 Session 事件，只通过函数导入使用。

### 关键导出

- **`AgentOsError` 与 `isAgentOsError`** — 携带稳定 `AgentOsErrorCode` 机器码与可读详情的类型化错误。
- **`effectiveStageFlags` 与 `stageEnabled`** — 解析 G0–G3 开关，仅当本阶段开启且前置阶段也开启时判定阶段生效。
- **`canonicalJson`、`sha256Hex` 与 `redactSecrets`** — 确定性序列化、SHA-256 摘要与凭据脱敏辅助函数。
- **`AuditLedger`** — 仅追加的哈希链审计条目，支持防篡改校验。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

所有导出均为无副作用函数或自包含类。特性开关解析会传递关闭下游阶段（`master: false` 关闭全部阶段，G1 依赖 G0，G2 依赖 G1，G3 依赖 G2），审计条目通过前一条记录的规范化哈希串联。领域库不依赖 Cordis 生命周期状态；宿主集成位于 `@deepseek-ai/dsh-agentos`。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 核心原语桶导出；无运行时副作用。 |
| [`src/error.ts`](src/error.ts) | `AgentOsError`、`AgentOsErrorCode` 联合类型与类型守卫。 |
| [`src/flags.ts`](src/flags.ts) | `FeatureFlags`、`effectiveStageFlags`、`parseFeatureFlags` 与阶段判定。 |
| [`src/hash.ts`](src/hash.ts) | 规范化 JSON 序列化、SHA-256 哈希与标识/令牌辅助函数。 |
| [`src/redact.ts`](src/redact.ts) | 字符串与结构化负载的密钥模式脱敏。 |
| [`src/audit.ts`](src/audit.ts) | 带哈希链校验的仅追加 `AuditLedger`。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

阅读以下同组包了解核心原语如何被消费。

- [AgentOS Token 智能](../agentos-token/README.zh.md)——在预算策略中消费核心错误、开关与哈希。
- [AgentOS 策略门禁](../agentos-policy/README.zh.md)——抛出核心定义的 `AGENTOS_*` 类型化错误码。
- [AgentOS 宇宙](../agentos-universe/README.zh.md)——折叠特性开关与 Session 投影状态。

-----

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


以下约束描述当前核心库的行为边界，属于有意设计而非任务积压。

- **仅纯模块 API** — 本包不导出 `apply` 或 `Config`，不向 Cordis 装配挂载任何内容。
- **特性开关为内存值** — 持久化与设置结构暴露归 `@deepseek-ai/dsh-agentos` 负责。
- **审计账本由调用方持有** — 账本写入调用方提供的接收器，自身不写 Session 事件。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

保持本包不依赖 Cordis 与运行时插件，使所有上层 AgentOS 模块可无环依赖导入。

</details>
