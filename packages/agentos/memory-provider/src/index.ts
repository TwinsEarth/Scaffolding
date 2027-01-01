/**
 * External memory provider federation (P2-1): the MemoryProvider seam
 * (recall / remember / forget / explain), a federation service enforcing tenant
 * isolation, data residency, retention and conflict resolution, the built-in
 * AgentOS memory provider as the default provider, and MCP plus native
 * Mem0 / RetainDB / Supermemory adapters.
 *
 * @module @deepseek-ai/dsh-memory-provider
 */

import { MemoryFederationService } from './federation.ts'

export * from './types.ts'
export * from './federation.ts'
export * from './agentos-provider.ts'
export * from './mcp-provider.ts'
export * from './http-providers.ts'
export * from './json.ts'

export default MemoryFederationService
