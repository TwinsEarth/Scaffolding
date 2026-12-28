---
description: "Scaffold AgentOS v3.2.1 包分组：用于智能体宇宙权限预设、Token 预算、沙箱路由与宇宙工具的领域库和宿主插件。"
kind: "package-group"
---

# agentos/ — AgentOS 原生框架包分组

[English](README.md) | 中文

## 概述

`agentos/` 分组实现 Scaffold v3.2.1 的 AgentOS 原生设计框架：八个领域库分别负责核心原语、Token 预算、策略门禁、沙箱路由、任务与积分网格、跨用户网络授权、宇宙控制器与 Personal Agent Mesh 控制面，外加 Cordis 宿主插件在 G0–G3 特性开关门控下把它们挂载进 Scaffold Desktop 与默认 `scaffold` profile。

## 目录

- [包](#packages)
- [相关文档](#related-documentation)
- [开发备注](#dev-note)

<a id="packages"></a>
## 包

| 包 | 职责 |
|---|---|
| [`agentos-core`](agentos-core/README.zh.md) | 核心错误、G0–G3 特性开关、哈希、脱敏与审计账本 |
| [`agentos-token`](agentos-token/README.zh.md) | Token 首次确认、每日/单任务预算、Flash 路由与账本 |
| [`agentos-policy`](agentos-policy/README.zh.md) | 确定性策略分类、法币禁令、审批存储与能力目录 |
| [`agentos-sandbox`](agentos-sandbox/README.zh.md) | 容器、瓮城与本地快照沙箱提供方及路由 |
| [`agentos-task-mesh`](agentos-task-mesh/README.zh.md) | 任务信封、租约、确定性校验与仅积分奖励 |
| [`agentos-network`](agentos-network/README.zh.md) | 显式跨用户 NetworkConsent、签名信封与隔离接收 |
| [`agentos-universe`](agentos-universe/README.zh.md) | 宇宙控制器、27 个主 Agent 工具、任务服务与 W2M 桥 |
| [`agentos-mesh`](agentos-mesh/README.zh.md) | Personal Agent Mesh 控制面：队长身份、leader 租约、哈希链日志、放置、主动意图、能力接缝与审批 |
| [`agentos-memory`](agentos-memory/README.zh.md) | Agent Memory 记忆系统：写入流水线、安全隔离、可重建索引、生命周期管理、上下文工程与记忆进化 |
| [`agentos-teamagent`](agentos-teamagent/README.zh.md) | TeamAgent 团队级 AI 编程智能体舰队控制面：执行器、角色、SOP、沙箱、会话、交付、定时任务、洞察、RSI 与本地宿主安装 |
| [`agentos`](agentos/README.zh.md) | 挂载工具、钩子与 `agent-universe` 实时预设的 Cordis 宿主插件 |

<a id="related-documentation"></a>
## 相关文档

- [权限预设](../interaction/permission-presets/README.zh.md)——`agent-universe` 使用的 `registerLivePreset` 与准入门禁。
- [AgentOS 组合包](../bundle/agentos-bundle/README.zh.md)——面向 Scaffold Desktop 与 `scaffold` 的 profile 组合包层。
- [包分组映射](../README.zh.md)——全部 workspace 包分组。

<a id="dev-note"></a>
## 开发备注

保持十个领域包不含 Cordis `apply` 入口；只有 `packages/agentos/agentos` 是 Cordis 插件。
