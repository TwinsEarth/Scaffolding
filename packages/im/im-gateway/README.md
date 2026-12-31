---
description: "Formal IM gateway: automatic final-reply delivery, durable outbox recovery, signed and deduplicated webhooks, single-writer locks, and in-chat approval cards."
kind: "package-reference"
---

# @deepseek-ai/dsh-im-gateway

English | [中文](README.zh.md)

## Summary

This plugin provides `ctx.imGateway`. It builds on the existing IM host and connectors without replacing them: it registers a default final-reply renderer and fallback delivery policy so agent answers reach IM chats without relying on the model to call `im_send`, keeps a durable outbox that recovers pending deliveries after restart, accepts signed webhook events with persistent idempotency keys, coordinates multiple processes with single-writer locks, and presents approval-hub requests as interactive IM cards with approve/reject actions. Channels are ordered Feishu, Lark, and QQ first, followed by WeCom, DingTalk, Slack, Discord, and Email.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `ImGatewayService` with `dataDir` and optional `webhookSecrets` / `enabledChannels`. The gateway integrates with `ctx.im` when present and with `ctx.approvalHub`; inject a custom delivery or approval-card transport for tests or alternate transports. Webhook endpoints call `handleWebhook(channel, request)` and verify `x-signature` or `x-hub-signature-256` when a secret is configured.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- `src/index.ts` implements the final-reply renderer and default policy, durable outbox, delivery transports, channel priority, signed webhook handling with shared idempotency state, file-based writer locks, and approval card presentation/action routing.
- `tests/im-gateway.spec.ts` covers default final replies and turn dedupe, outbox restart recovery, channel ordering, webhook signature/idempotency/lock coordination, stale lock takeover, approval cards, one-shot grants, expiry, and multi-bot session isolation.

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

Live IM sending depends on the installed IM host and connector transports; tests inject fake delivery and card transports.

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
