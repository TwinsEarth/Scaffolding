---
description: "面向不可信内容的上下文信任防火墙：信任等级、提示注入扫描、提权阻止与哈希链拦截审计。"
kind: "package-reference"
---

# @deepseek-ai/dsh-context-firewall

[English](README.md) | 中文

## 概述

该插件为每个模型可见内容块标注信任等级（`system`、`user`、`workspace`、`tool`、`web`、`mcp`、`im`、`memory`），扫描不可信内容中的覆盖系统指令、诱导泄露与驱动危险工具调用模式，并把决策写入会话事件和哈希链审计。会话携带不可信内容期间，危险提权会被拒绝，高风险动作需要人工审批，命中注入模式的工具结果会在下一次模型请求前被隔离。AgentOS 组合包会随记忆运行时与运行时治理器一起挂载它。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在启用了 tools、agent loop 与 session 服务的宿主上挂载本插件。`dataDir` 指定审计哈希链的持久化目录，默认位于工作目录下的 `.scaffold/agentos/context-firewall`。

- 信任分类覆盖 `agent/pre-step` 消息与 `tools/post-execute` 结果；工具来源以及 MCP/IM/Webhook 来源会映射到对应信任等级。
- 不可信内容不能触发 `danger-full-access`、不能批准自身请求、也不能安装插件。
- 每次隔离、拒绝与审批请求都会写入 `context/trust`、`context/firewall` 会话事件和 `AuditLedger`。
- [生成配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-context-firewall) 列出受支持的配置字段。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

- `src/index.ts` 包含信任映射、三类模式规则、`detectPrivilegeEscalation`、pre-step 扫描器、pre-execute 策略/提权门、post-execute 隔离以及审计账本写入。
- `packages/guard/context-firewall/tests/context-firewall.spec.ts` 覆盖信任等级、100 条生成红队样本、提权尝试与完整 agent-loop 集成。

</details>

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
