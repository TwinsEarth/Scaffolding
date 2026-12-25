---
description: "AgentOS 宿主插件：挂载 27 个宇宙工具、G0–G3 特性开关、Token 确认、策略钩子、`agent-universe` 实时权限预设与离线组合包安装器。"
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos

[English](README.md) | 中文

## 概述

将 AgentOS 挂载进 Scaffold 宿主装配，以暴露 27 个宇宙工具、在受门禁模型调用前强制 Token 首次人工确认、守护会话访问与插件安装，并注册 `agent-universe` 实时权限预设。跨用户网络在宇宙内显式配置前保持关闭。分阶段灰度由 G0–G3 特性开关收敛；安装器以精确版本锁定与锁文件同步分阶段安装第三方组合包。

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

将 `@deepseek-ai/dsh-agentos` 作为 Cordis 配置行加载，通过 `Config` 字段控制总开关与 G0–G3 阶段开关、沙箱并发数与收纳超时。对 Scaffold Desktop 与 `scaffold` profile 通过 `@deepseek-ai/dsh-agentos-bundle` 挂载，不要改动上游 web 或 headless 模板。

### 何时选择本包

在组合 Scaffold 的 AgentOS 宿主表层时选择本包。不要把它加入上游 `acp`、`web`、`headless`、`sdk`、`sdk-preset`、`sdk-minimal` 或 `cua-mcp` 配置模板：默认启用范围仅限 Scaffold Desktop 与 Scaffold 默认 profile。

### 关键导出

- **`Config`、`inject`、`name` 与 `apply`** — Cordis 插件入口、配置结构与所需宿主服务依赖。
- **`AgentOsRuntime`** — 协调 Token、策略、沙箱、网络、任务网格、Agent Memory、宇宙控制器与工具 pre-execute 钩子。
- **`AgentOsInstaller`** — 分阶段安装并校验外部组合包、写入精确 pin 规格并同步 profile 锁文件记录。
- **`satisfiesSemverRange` 与 `updateProfileLockfile`** — 纯函数语义化版本区间校验与 profile 锁文件依赖同步。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

激活期间，运行时为 `agent-universe`（`sandbox: workspace-write`、`approval: ask`）调用 `permissionPresets.registerLivePreset`，同步 `admit` 门禁在 Token 策略确认前拒绝进入，因此拒绝时不写入任何权限事件，且 `failureMessage` 给错误加上 `[AGENTOS_*]` 机器码前缀。准入拒绝抛出类型化错误，绝不降级为完全权限。外部第三方组合包规格由安装器写入 profile 依赖与锁文件记录，而不是硬编码进 workspace 组合包的 `dependencies`。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `Config` 结构、`apply`、`inject` 与 `name` 插件入口。 |
| [`src/runtime.ts`](src/runtime.ts) | `AgentOsRuntime` 生命周期、钩子、实时预设注册与 Token 门禁。 |
| [`src/installer.ts`](src/installer.ts) | `AgentOsInstaller` 分阶段安装、锁文件同步与来源追踪。 |
| [`locale/en.json`](locale/en.json) | 特性开关与插件元数据的英文设置文案。 |
| [`tests/runtime.spec.ts`](tests/runtime.spec.ts) | 宿主运行时门禁、权限准入与 Agent Memory 集成测试。 |
| [`tests/installer.spec.ts`](tests/installer.spec.ts) | 安装器分阶段安装与锁文件更新测试。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

阅读组合包封装与宇宙实现包了解完整链路。

- [AgentOS 组合包](../../bundle/agentos-bundle/README.zh.md)——把 `agentos` 宿主配置行插入 Scaffold profile。
- [AgentOS 宇宙](../agentos-universe/README.zh.md)——定义 27 个主 Agent 工具规格与控制器。
- [权限预设](../../interaction/permission-presets/README.zh.md)——提供 `registerLivePreset` 与准入门禁的宿主服务。

-----

<a id="model-experience"></a>
## 模型体验

间接地，通过宿主工具注册桥接在 G0 与宇宙准入生效时向模型循环暴露 27 个宇宙工具结构而发挥作用。

#### KV Cache 影响

为会话挂载这 27 个工具结构会扩展该会话的静态工具列表；挂载完成后工具结构块保持稳定，不会因提示词文本变化使已缓存前缀失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


以下限制界定当前宿主插件范围与灰度状态，属于包约束而非任务积压。

- **阶段受特性开关门控** — `master: false` 或上游阶段关闭会关闭下游阶段；G1 依赖 G0、G2 依赖 G1、G3 依赖 G2。
- **实时预设按会话显式启用** — `agent-universe` 显示在自动审查之后的当前会话目录中，绝不进入配置的默认预设表。
- **未新增独立 Token 或网络状态查询 Remote** — UI 预检引导依赖宿主真实拒绝错误码，而非单独的查询投影状态。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

安装器的 profile 锁文件更新会保留已有依赖并同时写入 specifier 与解析后版本字段。

</details>
