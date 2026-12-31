---
description: "Skill distillation and lifecycle: extract candidate SKILL.md files from successful sessions, gate them through static checks and sandbox evaluation, require human approval, and manage versions, rollout, usage, merging, deprecation, and rollback."
kind: "package-reference"
---

# @deepseek-ai/dsh-skill-learning

English | [中文](README.zh.md)

## Summary

This plugin provides `ctx.skillLearning`. It turns successful session evidence into a candidate `SKILL.md` under a quarantine directory, never directly into a skill root. Candidates must pass structured frontmatter and safety static checks, sandbox evaluation, and explicit human approval before publishing to a project or user skill root. Published skills are versioned, can be rolled out by deterministic percentage, tracked for usage, merged when duplicates are detected, deprecated, and rolled back from version archives.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `SkillLearningService` with `dataDir` and optional `projectSkillRoot` / `userSkillRoot`. Call `extractCandidate(...)` for successful sessions, run `runStaticChecks(...)` and `runSandboxEvaluation(...)`, then `approveAndPublish(...)` with explicit approval. Use `isRolledOut`, `recordUsage`, `detectDuplicates`, `mergeCandidates`, `deprecate`, and `rollback` for lifecycle management.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- `src/index.ts` implements success gating, frontmatter rendering, static safety checks, sandbox evaluator integration, versioned approval and publishing, rollout hashing, usage stats, duplicate detection and merging, deprecation, and rollback.
- `tests/skill-learning.spec.ts` covers the success threshold, quarantine-only candidates, check/evaluation/approval ordering, unsafe content rejection, sandbox command evaluation, rollout and usage, duplicate merging, deprecation, and rollback.

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

Publishing writes only to the configured project or user skill root after explicit approval; the plugin does not load published skills into the runtime skill registry itself.

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
