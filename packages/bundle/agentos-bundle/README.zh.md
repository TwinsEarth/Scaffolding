---
description: "Scaffold AgentOS profile 组合包：向 Scaffold Desktop 与默认 `scaffold` profile 插入 AgentOS 宿主插件行，不改动上游模板。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-agentos-bundle

[English](README.md) | 中文

## 概述

通过单条静态 patch 配置行把 AgentOS 宿主插件行加入 Scaffold Desktop 与默认 `scaffold` profile。Scaffold 组合包辅助函数只面向 Desktop 与 `scaffold` 两个 profile；上游 `acp`、`web`、`headless`、`sdk`、`sdk-preset`、`sdk-minimal` 与 `cua-mcp` 模板保持不变。第三方 Fang 与 W2M 组合包由 Desktop 默认插件配置固定为 `3.13.5` 与 `3.10.1`。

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

在 profile 的 `bundles` 列表中把 `@deepseek-ai/dsh-agentos-bundle` 与 `@deepseek-ai/dsh-base` 及表层组合包放在一起。启动器在基础组合包之后叠放 `cordis.patch.yml`，从而以默认配置挂载 `@deepseek-ai/dsh-agentos` 所在的 `agentos` 配置行。

### 何时选择本包

为需要原生 AgentOS 宇宙工具与权限预设表层的 Scaffold Desktop 与 Scaffold 默认 profile 选择本组合包层。不要把它加入上游 web 或 headless profile 模板，也不要把 timemachine、ai-prison、dsh-2xray、dsh-im 或 dshmarket 加入默认组合包元组。

### 关键导出

- **`withScaffoldAgentosBundle`** — 仅对 `desktop` 或 `scaffold` profile 名追加 AgentOS 组合包，并去除重复项。
- **`withScaffoldDefaultBundles`** — 返回 Scaffold 默认 profile 组合包列表（`base` 加 AgentOS 组合包）。
- **`isScaffoldProfileTarget` 与 `isUpstreamProfileTemplateName`** — 区分 Scaffold 目标与上游模板的纯 profile 名守卫函数。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本组合包的本体是 `cordis.patch.yml`，其中声明一条 `insert` 行：`id: agentos`、`name: @deepseek-ai/dsh-agentos`。外部包 `@twinsearth/fang-dsh-plugin@3.13.5` 与 `@twinsearth/w2m-dsh-plugin@3.10.1` 由 Desktop 默认插件配置和 AgentOS 安装器写入 profile 的 `dependencies` 与 `pnpm-lock.yaml`，而非写入本 workspace 组合包的 `dependencies`，因此 workspace 锁文件解析在离线检查时绝不会尝试拉取外部 npm 包。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`cordis.patch.yml`](cordis.patch.yml) | 插入 `@deepseek-ai/dsh-agentos` 的 `agentos` 行的静态 patch。 |
| [`src/scaffold-profile.ts`](src/scaffold-profile.ts) | Profile 目标守卫与 Scaffold 组合包列表辅助函数。 |
| [`src/index.ts`](src/index.ts) | 重导出 profile 辅助函数的包入口。 |
| [`tests/scaffold-profile.spec.ts`](tests/scaffold-profile.spec.ts) | 覆盖 patch 声明、上游模板隔离与组合包辅助函数的测试。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

阅读宿主插件 README 与基础组合包了解本层叠放组合的各行。

- [AgentOS 宿主插件](../../agentos/agentos/README.zh.md)——被插入的 `agentos` 配置行的行为归属包。
- [基础组合包](../base/README.zh.md)——在本组合包之前叠放的共享核心层。
- [组合包分组映射](../README.zh.md)——全部可安装 profile 组合包层列表。

-----

<a id="model-experience"></a>
## 模型体验

间接地，通过插入 profile 的 `agentos` 宿主插件行发挥作用，所有工具结构、配置与模型可见行为均由该行的归属包负责。

#### KV Cache 影响

本 patch 层自身不添加任何提示词文本；所有请求前缀或 KV 缓存影响均来自挂载 AgentOS 宿主插件行。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


以下限制约束本组合包的 profile 叠放规则，属于当前约束而非任务积压。

- **整行 patch 覆盖语义** — 后续同 id 的 profile 或用户 patch 会替换整行配置而非深度合并。
- **外部组合包不以 tarball 内嵌** — Fang 与 W2M 包作为精确 pin 的 profile 依赖解析，加载前必须已由真实安装或离线缓存提供。
- **组合包存在不等于阶段开启** — 即便组合包层存在，宿主插件内的 G0–G3 特性开关仍控制灰度启用。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

包名 `@deepseek-ai/dsh-agentos-bundle` 遵循 workspace 发布族命名约定，而非早期设计稿中的 `@twinsearth/dsh-agentos-bundle` 命名空间。

</details>
