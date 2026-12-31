---
description: "正式可选 IM 产品组合包，将现有 IM 宿主与连接器同正式 IM 网关组合，供 Desktop、Web 或 scaffold profile 安装。"
kind: "package-reference"
---

# @deepseek-ai/dsh-im-gateway-bundle

[English](README.md) | 中文

## 概述

本组合包是一个宿主 Cordis patch，将现有 IM 宿主、连接器、会话命令与界面连接器同正式的 `@deepseek-ai/dsh-im-gateway` 一同挂载。它是可选的产品组合，不替换实验性 IM 包。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在 Desktop、Web 或 scaffold profile 中需要 IM 集成时选择本组合包。通过常规 profile 配置提供连接器凭据与网关设置；飞书、Lark 与 QQ 连接器已声明为组合包开发依赖。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

- `cordis.patch.yml` 将现有 IM 宿主/连接器与 `im-gateway` 条目组合。
- `src/index.ts` 为空包入口；配置由 Cordis patch 负责。

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

连接器可用性仍取决于已安装的连接器包及其凭据。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
