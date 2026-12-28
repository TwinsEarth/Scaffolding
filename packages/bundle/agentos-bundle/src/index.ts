/**
 * @deepseek-ai/dsh-agentos-bundle — Scaffold AgentOS profile bundle. Its loader
 * payload is `cordis.patch.yml` (declared through `dsh.bundle.patch`), which
 * mounts `@deepseek-ai/dsh-agentos`; this module exports only pure constants
 * and bundle-list helpers for Desktop profile management and the transactional
 * profile installer.
 * @module @deepseek-ai/dsh-agentos-bundle
 */

export * from './scaffold-profile.ts'
