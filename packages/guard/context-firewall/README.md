---
description: "Context trust firewall for untrusted content: trust labels, prompt-injection scanning, privilege-escalation blocking, and hash-chained interception audit."
kind: "package-reference"
---

# @deepseek-ai/dsh-context-firewall

English | [中文](README.zh.md)

## Summary

This plugin labels every model-visible content block with a trust level (`system`, `user`, `workspace`, `tool`, `web`, `mcp`, `im`, `memory`), scans untrusted content for instruction-override, exfiltration, and dangerous-tool coercion patterns, and records its decisions as session events and hash-chained audit entries. While a session carries untrusted content, dangerous escalations are denied, high-risk actions require manual approval, and tool outputs matching injection patterns are quarantined before the next model request. The AgentOS bundle mounts it with the memory runtime and runtime governor.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount the plugin on a host with the tools, agent loop, and session services active. `dataDir` selects where the audit hash chain is persisted; it defaults to `.scaffold/agentos/context-firewall` under the working directory.

- Trust classification covers `agent/pre-step` messages and `tools/post-execute` results; tool provenance and MCP/IM/webhook sources are mapped to their trust level.
- Untrusted content cannot trigger `danger-full-access`, approve its own request, or install plugins.
- Every quarantine, denial, and approval request is written to `context/trust` and `context/firewall` session events and to `AuditLedger`.
- The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-context-firewall) lists accepted configuration.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- `src/index.ts` contains the trust maps, three pattern categories, `detectPrivilegeEscalation`, the pre-step scanner, the pre-execute policy/privilege gate, the post-execute quarantine, and the audit ledger writer.
- `packages/guard/context-firewall/tests/context-firewall.spec.ts` covers trust levels, 100 generated red-team samples, privilege-escalation attempts, and the full agent-loop integration.

</details>

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
