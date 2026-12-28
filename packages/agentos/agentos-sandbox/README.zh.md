---
description: "AgentOS 沙箱路由：本地工作区快照、瓮城分身下沉与面向不可信外部任务的容器隔离执行。"
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-sandbox

[English](README.md) | 中文

## 概述

将智能体执行路由到本地快照隔离提供方、瓮城沙箱分身或容器运行时适配器。没有容器运行时时，不可信外部任务以 `AGENTOS_CONTAINER_REQUIRED` 失败关闭，绝不回退到进程或目录沙箱。激进任务下沉瓮城沙箱分身，与工作区隔离，并在晋升前对文件变更做快照评审。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

以宿主探测到的容器可用性与各提供方选项创建 `SandboxManager`，再按隔离标签分派任务。支持容器执行时提供 `ContainerRuntimeAdapter`，配置了瓮城分身执行时提供 `WengchengBridge`。

### 何时选择本包

当不可信外部工作或激进智能体任务必须在宿主工作树之外执行时选择本包。不要把 `LocalSandboxProvider` 当作不可信任务沙箱：本地模式只提供面向可信或用户批准任务的工作区副本与快照隔离。

### 关键导出

- **`SandboxManager`** — 选择提供方路由，并在缺少容器隔离时拒绝外部不可信任务运行。
- **`ContainerSandboxProvider` 与 `ContainerRuntimeAdapter`** — 在容器运行时边界内执行并回收输出。
- **`WengchengSandboxProvider` 与 `WengchengBridge`** — 将激进任务连同工具映射一起下沉到瓮城分身。
- **`writeSnapshot`、`diffSnapshotAgainstBase` 与 `applySnapshotChanges`** — 文件快照差异与评审后晋升辅助函数。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

容器可用性只由管理器选项决定（宿主选项中 `containerRuntime !== undefined`），绝不读取工具调用参数或调用方传入的布尔标志。当任务被标记为外部不可信且没有容器运行时适配器时，`SandboxManager` 在派生任何本地进程之前抛出 `AGENTOS_CONTAINER_REQUIRED`。快照晋升会对基础工作区计算差异，供调用方显式批准后再应用。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 管理器、提供方、容器适配器与文件叠加工具桶导出。 |
| [`src/manager.ts`](src/manager.ts) | `SandboxManager` 路由选择与失败关闭不可信守卫。 |
| [`src/container.ts`](src/container.ts) | `ContainerRuntimeAdapter` 契约与容器沙箱提供方。 |
| [`src/wengcheng.ts`](src/wengcheng.ts) | `WengchengBridge` 契约与瓮城沙箱提供方。 |
| [`src/local-provider.ts`](src/local-provider.ts) | `LocalSandboxProvider` 工作区快照隔离。 |
| [`src/fs-overlay.ts`](src/fs-overlay.ts) | 快照捕获、摘要映射、差异计算与晋升函数。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

继续阅读策略决策与宿主沙箱接入。

- [AgentOS 策略门禁](../agentos-policy/README.zh.md)——识别不可信外部任务并要求容器隔离。
- [AgentOS 宿主插件](../agentos/README.zh.md)——向沙箱管理器提供来自宿主环境的容器运行时事实。
- [AgentOS 宇宙](../agentos-universe/README.zh.md)——分派使用沙箱提供方的宇宙任务。

-----

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


以下限制界定当前沙箱执行行为，属于约束而非任务积压。

- **本地提供方不是 OS 安全沙箱** — 本地模式通过工作区快照隔离，不提供系统调用或内核级隔离。
- **容器执行需要运行时适配器** — 未配置容器运行时时，外部不可信任务始终被拒绝。
- **瓮城下沉需要可用桥接** — 桥接不可用时瓮城下沉直接失败，绝不静默回退到宿主工作区执行。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

容器探测保持在宿主运行时；单元测试显式注入容器适配器以同时覆盖失败关闭与容器执行路径。

</details>
