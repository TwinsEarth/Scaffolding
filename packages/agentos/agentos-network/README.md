---
description: "AgentOS cross-user network: explicit NetworkConsent scopes and quotas, signed envelopes, agent cards, and quarantined inbound tasks."
kind: "package-reference"
---

# @deepseek-ai/dsh-agentos-network

English | [中文](README.zh.md)

## Summary

Exchange signed cross-user messages only when explicit `NetworkConsent` is enabled, inside scope, unexpired, and within quota and capability or action allowlists. Consent defaults to off. Inbound payloads from external peers are quarantined and treated as untrusted external tasks requiring container isolation before execution; sensitive filename patterns and unsigned or replayed envelopes are rejected.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Use `NetworkConsentStore` to record an explicit consent configuration with quotas, allowlists, and expiry, and construct `AgentNet` with a persistent local identity. Call `AgentNet` send/receive methods with real transport messages and verify every envelope signature before accepting it.

### When to choose it

Choose this package when a Universe session must communicate with another user or external agent over an explicit cross-user channel. Never enable it implicitly on host startup: cross-user network access is allowed only inside an active AgentOS universe with first-setup opt-in and configured limits.

### Key exports

- **`NetworkConsentStore`** — stores enablement, token/request quotas, capability and action allowlists, and expiry for cross-user network use.
- **`AgentNet`** — sends and receives signed envelopes, enforces consent scope/quota, and quarantines external submissions.
- **`createSignedEnvelope` and `verifyEnvelope`** — canonical envelope signing and verification with replay protection fields.
- **`loadOrCreateIdentity` and `verifyAgentCard`** — local Ed25519 identity persistence and signed agent-card verification.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

Every outbound request checks that cross-user network is enabled in the universe, that `NetworkConsent` is enabled and unexpired, that the target action and capability appear in the allowlists, and that quota remains. Consent state is read from the host-owned `NetworkConsentStore` (`network.consent.getState()`) so tool arguments cannot spoof an elevated scope or bypass consent. Inbound external artifacts enter quarantine and are flagged as untrusted so downstream policy demands a container.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Barrel re-export of consent store, network endpoint, envelopes, and identity. |
| [`src/consent.ts`](src/consent.ts) | `NetworkConsentStore` config validation, scope checks, and quota tracking. |
| [`src/network.ts`](src/network.ts) | `AgentNet` send/receive gates, quarantine handling, and sensitive filename checks. |
| [`src/envelope.ts`](src/envelope.ts) | Signed envelope construction and verification. |
| [`src/identity.ts`](src/identity.ts) | Local identity persistence, signing, and agent card verification. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read policy and sandbox packages that act on network-admitted work.

- [AgentOS policy gate](../agentos-policy/README.md) — enforces external untrusted classification and action policies.
- [AgentOS sandbox routing](../agentos-sandbox/README.md) — refuses quarantined untrusted tasks without a container.
- [AgentOS Universe](../agentos-universe/README.md) — owns Universe entry and cross-user network availability flags.

-----

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits apply to cross-user messaging. They are current package constraints, not a roadmap.

- **Transport is caller-supplied** — `AgentNet` implements envelope policy and consent gates, while network transport delivery is provided by the host.
- **Consent is never implied by Universe entry** — entering the universe alone does not enable cross-user network messaging.
- **Quarantine is not container execution** — receiving a message does not run it; execution still requires a separate container runtime.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Tests assert host-authoritative consent lookup ignores spoofed consent flags passed inside tool arguments.

</details>
