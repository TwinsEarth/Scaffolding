---
description: "Formal optional IM product bundle composing the existing IM host and connectors with the formal IM gateway for Desktop, Web, or scaffold profiles."
kind: "package-reference"
---

# @deepseek-ai/dsh-im-gateway-bundle

English | [中文](README.zh.md)

## Summary

This bundle is a host Cordis patch that mounts the existing IM host, connectors, session commands, and UI connector together with the formal `@deepseek-ai/dsh-im-gateway`. It is an optional product composition rather than a replacement for the experimental IM packages.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Select this bundle in a Desktop, Web, or scaffold profile when IM integration is needed. Provide connector credentials and gateway settings through the normal profile configuration; Feishu, Lark, and QQ connectors are declared as bundle development dependencies.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- `cordis.patch.yml` composes the existing IM host/connectors with the `im-gateway` entry.
- `src/index.ts` is an empty package entry; configuration is owned by the Cordis patch.

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

Connector availability still depends on the installed connector packages and their credentials.

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
