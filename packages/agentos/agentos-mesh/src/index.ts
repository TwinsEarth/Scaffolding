/**
 * AgentOS Personal Agent Mesh: cross-device commander identity, single-leader
 * epoch leases, hash-chained session event log, deterministic heterogeneous
 * placement, proactive observation intents, capability seam routing and unified
 * digest-bound approvals.
 *
 * @module @deepseek-ai/dsh-agentos-mesh
 */

export * from './types.ts'
export { MeshRegistry } from './registry.ts'
export { MeshEventLog } from './log.ts'
export { MeshScheduler, type MeshSchedulerOptions } from './scheduler.ts'
export { ProactiveEngine } from './proactive.ts'
export { CapabilitySeam, type CapabilitySeamOptions } from './capability-seam.ts'
export { MeshApprovalInbox, type MeshApprovalInboxOptions } from './approval-inbox.ts'
export { PersonalAgentMesh, type PersonalAgentMeshOptions } from './control.ts'
