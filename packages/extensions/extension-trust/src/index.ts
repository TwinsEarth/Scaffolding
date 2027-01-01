/**
 * Extension trust and compatibility governance (P2-2): unified capability
 * manifests (file, network, credential and execution permissions) for plugins,
 * MCP servers, connectors and skills; Ed25519 signature verification, allowlists
 * and artifact hash pinning; automated upstream DSH rc compatibility contract
 * tests; and durable canary rollout with one-click rollback.
 *
 * @module @deepseek-ai/dsh-extension-trust
 */

import { ExtensionTrustService } from './service.ts'

export * from './types.ts'
export * from './service.ts'
export * from './canonical.ts'
export * from './manifest.ts'
export * from './trust.ts'
export * from './contract.ts'
export * from './audit.ts'

export default ExtensionTrustService
