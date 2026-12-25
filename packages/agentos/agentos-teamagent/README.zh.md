---
description: "AgentOS TeamAgent：团队级 AI 编程智能体舰队控制面，覆盖执行器、角色、可视化 SOP、沙箱、人工门、共享会话、定时任务、需求交付、工程洞察、RSI 进化与 LoopForge Local 安装。"
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-teamagent

[English](README.md) | 中文

## 概述

TeamAgent 是 AgentOS v3.2.4 的团队级 AI 编程智能体舰队控制面。它注册十种编程 CLI 执行器配置、带版本历史的可复用角色、带五类节点/失败与回退边/校验/发布的可视化 SOP、Docker Socket 与本地目录沙箱驱动、人工门、支持 Main Bot 排队与 Steer 的共享会话、需求到 MR 的交付闭环、统一审批收件箱、定时任务与版本化任务模板市场、工程洞察、RSI 处方进化、通知与 LoopForge Local 宿主安装。控制面状态以原子 JSON 分片持久化在 `<stateDir>` 下并复用宿主审计账本。外部 CLI、Git 托管平台、Socket 与本地宿主加载均为可注入端口并带离线默认实现。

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

使用状态目录、可选审计账本、端口、沙箱驱动和时钟构造 `TeamAgentSystem`，再直接使用各领域服务或通过 `AgentOsRuntime.teamAgent` 调用。用 `directory` 注册账号和项目，用 `executors` 选择编程 CLI，用 `roles` 定义可复用角色，用 `sops` 设计并发布 SOP，用 `sandboxes` 创建工作区并绑定会话，用 `runs` 启动运行，用 `approvals` 审批门禁，用 `chat` 协作，用 `delivery` 交付需求，用 `schedules` 配置定时任务，用 `insights` 查看指标，用 `evolution` 进化 SOP 与角色。

### 何时选择本包

当团队需要确定性编排 AI 编程智能体时选择本包：可复用角色资产、带回退与人工复核的门禁 SOP 流水线、共享会话工作区、队列水位与可审计交付状态。它不是托管 HTTP 服务、MCP JSON-RPC 服务器、真实 Docker 守护进程测试套件，也不替代十种外部编程 CLI。

### 关键导出

- **`TeamAgentSystem`** — 组装所有领域服务的门面，同时提供 OpenAPI 文档构建器、MCP 工具描述、双语管理翻译、通知和 `local` 辅助方法。
- **`TeamExecutorRegistry`** — 十种内置编程 CLI 描述（`codebuddy`、`codex`、`claude-code`、`opencode`、`cursor-cli`、`antigravity`、`kimi-code`、`pi`、`deepseek-harness`、`zcode`）与自定义注册。
- **`TeamRoleLibrary` / `TeamSopDesigner`** — 带版本历史的角色 CRUD；支持 agent、script、human_gate、sub_sop、preview 五类节点及 next/failure/rollback 边、校验、草稿、发布和四套内置 SOP 的 SOP 设计器。
- **`TeamSandboxManager`** — Docker Socket 与本地目录驱动、工作区创建、会话一对一绑定、快照、暂停/恢复/归档与 exec。
- **`TeamSopRunEngine`** — 同步推进运行、角色/执行器/模型/MCP/Skill 覆盖、产物历史、权限门、人工门、带回退上限的失败自愈、子 SOP、暂停/恢复/接管/取消。
- **`TeamChatService` / `TeamDeliveryService`** — 共享会话、Main Bot @ 引用、排队与 Steer、生成文件预览；需求、合并请求、合并审批、冲突修复 SOP 派发与集成批次。
- **`TeamScheduleService` / `TeamInsightsService` / `TeamEvolutionService`** — 带固定 UTC 偏移的五字段 cron 定时任务、版本化任务模板市场与水位跳过；指标/成本/业务域报告与 SVG/HTML 导出；RSI 复盘、处方与一键应用为新 SOP/角色版本。
- **`installTeamLocalFlow` / `uninstallTeamLocalFlow`** — 为七个宿主安装 LoopForge Local 技能与 `/start-devflow` 命令。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

`TeamAgentSystem` 在 `stateDir` 下按领域分片存储原子 JSON 文件（`teamagent.executors.json`、`teamagent.roles.json`、`teamagent.sops.json`、`teamagent.workspaces.json`、`teamagent.workers.json`、`teamagent.approvals.json`、`teamagent.runs.json`、`teamagent.directory.json`、`teamagent.chat.json`、`teamagent.delivery.json`、`teamagent.schedules.json`、`teamagent.evolution.json`）；损坏 JSON 以 `AGENTOS_TEAMAGENT_PERSISTENCE_CORRUPT` 失败关闭。每次变更写入共享 `AuditLedger`。密码使用 scrypt 盐，会话令牌只保存 SHA-256 摘要。SOP 运行同步推进，人工门审批人角色通过项目成员目录解析，运行启动时快照角色配置，非法状态转换失败关闭。外部执行、脚本、预览、Git 托管、Git 合并与 Docker HTTP 传输均为可注入端口；离线默认模拟执行器与脚本结果，Docker Socket 调用通过可注入传输实现，本地目录工作区脚本使用真实本地 shell。

### 源码地图

| 文件 | 作用 |
|---|---|
| [`src/index.ts`](src/index.ts) | 统一导出所有 TeamAgent 服务、辅助函数与类型。 |
| [`src/errors.ts`](src/errors.ts) | 类型化 `failTeam`、必填文本与去重列表辅助。 |
| [`src/io.ts`](src/io.ts) | 原子文本写入与带 kind 校验的 `TeamStateFile<T>`。 |
| [`src/executors.ts`](src/executors.ts) | 十种内置编程 CLI 执行器配置与注册表。 |
| [`src/roles.ts`](src/roles.ts) | 可复用角色库、校验与版本快照。 |
| [`src/sop.ts`](src/sop.ts) | SOP 节点/边校验、草稿、版本、发布与四套内置 SOP。 |
| [`src/sandbox.ts`](src/sandbox.ts) | Docker Socket 协议驱动、本地目录驱动与工作区管理。 |
| [`src/workers.ts`](src/workers.ts) | 执行机注册、能力选择与并发计数。 |
| [`src/permissions.ts`](src/permissions.ts) | `confirm`、`auto-review`、`full-auto` 三模式权限守卫与风险分类。 |
| [`src/approvals.ts`](src/approvals.ts) | 人工门、权限、回退与合并的统一审批存储。 |
| [`src/artifacts.ts`](src/artifacts.ts) | 产物契约与结构化用量类型。 |
| [`src/pricing.ts`](src/pricing.ts) | 公开牌价快照查询与 Token 成本估算。 |
| [`src/ports.ts`](src/ports.ts) | 执行器、脚本、预览端口与确定性模拟器。 |
| [`src/runs.ts`](src/runs.ts) | 核心 SOP 运行引擎、节点执行、失败路由、门禁与接管。 |
| [`src/directory.ts`](src/directory.ts) | 账号、会话、项目、成员能力、主题与语言服务。 |
| [`src/chat.ts`](src/chat.ts) | 共享会话、Main Bot 处理器、排队、Steer、生成文件与归档。 |
| [`src/cron.ts`](src/cron.ts) | 五字段 cron 解析、匹配与下次触发计算。 |
| [`src/delivery.ts`](src/delivery.ts) | 需求、MR、合并审批、托管适配、Git 合并端口与集成批次。 |
| [`src/schedules.ts`](src/schedules.ts) | 内置模板市场、定时任务、tick 触发与水位跳过。 |
| [`src/insights.ts`](src/insights.ts) | 工程报表、成本拆解、业务域与静态 SVG/HTML 导出。 |
| [`src/evolution.ts`](src/evolution.ts) | 工程级 RSI 运行复盘、健康度评分、处方与应用/忽略。 |
| [`src/local.ts`](src/local.ts) | 七个编程宿主的 LoopForge Local 安装与卸载器。 |
| [`src/notifications.ts`](src/notifications.ts) | 通知机器人、渠道注册与内存渠道。 |
| [`src/system.ts`](src/system.ts) | `TeamAgentSystem` 门面、OpenAPI 描述、MCP 工具描述与双语管理消息。 |
| [`tests/teamagent.spec.ts`](tests/teamagent.spec.ts) | 覆盖执行器、角色、SOP、目录、运行、权限、会话、沙箱、定时任务、交付、洞察、RSI、本地安装与持久化的 Vitest 用例。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [AgentOS 宿主运行时](../agentos/README.zh.md) — 将 `TeamAgentSystem` 暴露为 `AgentOsRuntime.teamAgent`，状态位于 `<dataDir>/teamagent/`。
- [AgentOS 核心](../agentos-core/README.zh.md) — 共享 `AgentOsError` 错误码、哈希与 `AuditLedger`。
- [AgentOS 记忆](../agentos-memory/README.zh.md) — v3.2.2 同级控制面包，采用相同的 JSON 分片、审计与失败关闭约定。

-----

<a id="model-experience"></a>
## 模型体验

### 角色指令与收集到的产物

#### 模型看到什么

运行引擎为每个 agent 节点构建指令，内容包含节点指令、角色快照的系统提示、规则、Skills、MCP 工具以及 `consumes` 声明的上游产物；人工门上下文在审批后追加。聊天 Main Bot 回复与 `@role` 咨询默认使用确定性本地合成文本，除非宿主注入自定义 `mainBotHandler` 或执行器端口，因此生成的文本明确属于模拟控制面输出。

#### Token 影响

每次 agent 尝试都记录输入/输出 Token 数，并按公开牌价快照计价；`TeamInsightsService` 按模型、SOP 版本和会话聚合 Token 与美元总额。自定义处理器未返回 usage 时，聊天回复根据文本与生成文件大小估算用量。由于所有声明的消费产物都会内联，较大的产物正文会线性增加节点提示词长度。

#### KV Cache 影响

节点指令在每次尝试时按确定性小节顺序重建，但每个节点的指令前缀与上游产物都会变化，因此运行引擎不会跨节点共享可复用的提示前缀。角色咨询与 SOP 运行共享所配置的模型和执行器标签；聊天历史保存在按会话隔离的消息数组中，没有专门的缓存感知前缀布局。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **外部集成仅为端口与模拟器** — 十种编程 CLI、Git 托管平台（GitHub/GitLab/Gitee/工蜂）、通知渠道与预览构建器均为契约端口，带离线默认实现或描述；未使用真实网络/CLI 凭据或远程仓库进行验证。
- **无可运行的 HTTP 或 MCP 服务进程** — `openApi()` 返回 OpenAPI 3.1 文档，`mcpTools()` 返回工具描述；本包不挂载 HTTP 服务器、MCP JSON-RPC 传输或静态管理 Web UI。管理台支持仅限翻译表。
- **Docker Socket 通过传输桩验证** — 已实现 Docker Engine HTTP 协议并用注入传输覆盖，但未验证真实 Docker 守护进程或真实容器挂载。
- **Docker 沙箱 exec 与快照停留在协议层** — 容器 exec、commit/archive 与预览行为未对真实守护进程验证；归档仅在尝试驱动移除后移除工作区记录。
- **LoopForge Local 仅安装宿主指令文件** — 安装器把技能/命令 Markdown 写入七个宿主目录，不执行 `npx loopforge-cli`、不加载宿主插件，也不验证宿主是否拾取。
- **协作式 JSON 持久化** — 状态分片使用同级锁与按元素 id 的三方合并来保留并发新增并传播删除；没有 schema 迁移，通知历史仅存于内存，聊天后台工作使用进程内队列。
- **固定 UTC 偏移与本地调度 tick** — cron 使用显式分钟偏移，不采用 IANA 时区/夏令时规则；定时任务仅在调用 `tick()` 时触发。
- **确定性本地合成** — 默认执行器、脚本、预览、Git 合并与聊天输出为确定性模拟；生产环境需注入真实端口并验证输出。
- **决策时复核访问控制** — 审批决策要求项目成员资格与 `approve` 能力；非空审批人列表还必须匹配操作者 id 或角色。聊天写入与 SOP 运行启动分别要求 `workspace` 与 `run` 能力，合并必须持有已通过的 merge 审批。宿主仍负责认证其传入的操作者 id。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

`tests/teamagent.spec.ts` 中的 Vitest 用例覆盖内置执行器、角色与 SOP 校验/版本、密码认证与项目能力、带覆盖与角色解析门禁的内置 SOP 运行、回退/拒绝/暂停/恢复/接管/取消、失败边自愈上限、三模式权限、审批收件箱、会话 @ 引用与文件预览、排队与 Steer、子 SOP 编排、cron 计算、模板市场版本化、定时触发与水位跳过、需求到 MR 交付与集成冲突修复、洞察 HTML/SVG 导出、RSI 处方应用、本地宿主安装/卸载、通知与沙箱/执行机/门面行为、Docker Socket 传输协议、权限门控运行以及重开/损坏状态持久化。运行时接线由 `packages/agentos/agentos/tests/runtime.spec.ts` 的 v3.2.4 用例覆盖。

</details>