---
description: "技能蒸馏与生命周期：从成功会话抽取候选 SKILL.md，经静态检查与沙箱评测后由人工批准发布，并管理版本、灰度、复用统计、合并、废弃与回滚。"
kind: "package-reference"
---

# @deepseek-ai/dsh-skill-learning

[English](README.md) | 中文

## 概述

该插件提供 `ctx.skillLearning`。它把成功会话证据转化为隔离目录中的候选 `SKILL.md`，不会直接写入技能根目录。候选必须先通过结构化 frontmatter 与安全静态检查、沙箱评测以及显式人工批准，才能发布到项目或用户技能根目录。已发布技能支持版本归档、按确定性比例灰度、复用统计、重复检测合并、废弃与从版本归档回滚。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

挂载 `SkillLearningService` 并配置 `dataDir` 以及可选的 `projectSkillRoot` / `userSkillRoot`。对成功会话调用 `extractCandidate(...)`，执行 `runStaticChecks(...)` 与 `runSandboxEvaluation(...)`，再通过 `approveAndPublish(...)` 显式批准发布。使用 `isRolledOut`、`recordUsage`、`detectDuplicates`、`mergeCandidates`、`deprecate` 与 `rollback` 管理生命周期。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

- `src/index.ts` 实现成功门槛、frontmatter 渲染、安全静态检查、沙箱评测器接入、带版本的审批发布、灰度哈希、复用统计、重复检测合并、废弃与回滚。
- `tests/skill-learning.spec.ts` 覆盖成功门槛、候选隔离、检查/评测/审批顺序、不安全内容拒绝、沙箱命令评测、灰度与复用、重复合并、废弃与回滚。

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

发布仅在显式批准后写入配置的项目或用户技能根目录；本插件本身不负责把已发布技能加载进运行时技能注册表。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
