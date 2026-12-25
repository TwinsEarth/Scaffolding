/**
 * `PersonalAgentMesh` facade: the unified control plane for one commander across
 * devices. It wires node cards and leader leases, a fenced append-only event log,
 * deterministic placement, proactive observation, capability routing and approvals.
 *
 * @module @deepseek-ai/dsh-agentos-mesh/control
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import { AgentOsError } from '@deepseek-ai/dsh-agentos-core'
import { MeshApprovalInbox } from './approval-inbox.ts'
import { CapabilitySeam } from './capability-seam.ts'
import { MeshEventLog } from './log.ts'
import { ProactiveEngine } from './proactive.ts'
import { MeshRegistry } from './registry.ts'
import { MeshScheduler } from './scheduler.ts'
import {
  MESH_PROTOCOL_VERSION,
  type MeshLogAppendInput,
  type MeshLeader,
  type MeshLogEvent,
  type MeshQuietHours,
  type MeshSnapshot,
  type ProactiveRule,
} from './types.ts'

/**
 * Options for constructing the Personal Agent Mesh control plane.
 */
export interface PersonalAgentMeshOptions {
  readonly dataDir: string
  readonly commanderId?: string
  readonly displayName?: string
  readonly rules?: readonly ProactiveRule[]
  readonly quietHours?: MeshQuietHours | null
  readonly utcOffsetMinutes?: number
  readonly dailyTokenBudget?: number
  readonly approvalTtlMs?: number
  readonly now?: () => number
  readonly audit?: AuditLedger
}

/**
 * Control plane facade for a single commander's personal agent mesh.
 */
export class PersonalAgentMesh {
  /** Node, trust, lease and leader-epoch registry backed by `registry.json`. */
  readonly registry: MeshRegistry
  /** Append-only hash-chained event log shared across node streams. */
  readonly log: MeshEventLog
  /** Deterministic placement planner and DAG ordering over eligible nodes. */
  readonly scheduler: MeshScheduler
  /** Proactive event rule engine returning intents under budgets and quiet hours. */
  readonly proactive: ProactiveEngine
  /** Capability provider seam enforcing sandbox and allowed-root containment. */
  readonly capabilities: CapabilitySeam
  /** Unified approval inbox for G2 requests with G3 hard rejection and single-use consumption. */
  readonly approvals: MeshApprovalInbox

  /**
   * Construct the mesh control plane under an isolated data directory.
   * @param options - data directory, commander identity, proactive settings, clock and audit.
   */
  constructor(options: PersonalAgentMeshOptions) {
    if (options.dataDir.trim() === '') {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', 'PersonalAgentMesh 需要非空 dataDir')
    }
    mkdirSync(options.dataDir, { recursive: true })
    const now = options.now ?? (() => Date.now())
    const audit = options.audit
    const auditOption = audit !== undefined ? { audit } : {}

    this.registry = new MeshRegistry({
      filePath: join(options.dataDir, 'registry.json'),
      ...(options.commanderId !== undefined ? { commanderId: options.commanderId } : {}),
      ...(options.displayName !== undefined ? { displayName: options.displayName } : {}),
      now,
      ...auditOption,
    })
    this.log = new MeshEventLog({
      filePath: join(options.dataDir, 'log.jsonl'),
      now,
      authorizeAppend: (nodeId, epoch) => {
        this.registry.assertLeader(nodeId, epoch)
      },
      ...auditOption,
    })
    this.scheduler = new MeshScheduler({ registry: this.registry, now })
    this.proactive = new ProactiveEngine({
      stateFilePath: join(options.dataDir, 'proactive-state.json'),
      now,
      ...(options.rules !== undefined ? { rules: options.rules } : {}),
      ...(options.quietHours !== undefined ? { quietHours: options.quietHours } : {}),
      ...(options.utcOffsetMinutes !== undefined ? { utcOffsetMinutes: options.utcOffsetMinutes } : {}),
      ...(options.dailyTokenBudget !== undefined ? { dailyTokenBudget: options.dailyTokenBudget } : {}),
      ...auditOption,
    })
    this.capabilities = new CapabilitySeam({
      dataFilePath: join(options.dataDir, 'capabilities.json'),
      now,
      ...auditOption,
    })
    this.approvals = new MeshApprovalInbox({
      dataFilePath: join(options.dataDir, 'approvals.json'),
      now,
      ...(options.approvalTtlMs !== undefined ? { defaultTtlMs: options.approvalTtlMs } : {}),
      ...auditOption,
    })
  }

  /**
   * Append a mesh log event fenced by the currently active leader lease.
   * @param input - stream, event type and optional payload/id (node and epoch are filled from the active leader).
   * @returns persisted event copy.
   */
  appendAsLeader(input: Omit<MeshLogAppendInput, 'nodeId' | 'epoch'>): MeshLogEvent {
    const leader = this.leader()
    if (leader === null) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '没有活动 leader 租约，拒绝追加网格事件')
    }
    this.registry.assertLeader(leader.nodeId, leader.epoch)
    return this.log.append({
      ...input,
      nodeId: leader.nodeId,
      epoch: leader.epoch,
    })
  }

  /**
   * Return the active leader lease, or null when absent/expired.
   * @returns active leader copy or null.
   */
  leader(): MeshLeader | null {
    return this.registry.activeLeader()
  }

  /**
   * Build a diagnostics/UI snapshot containing no raw secrets or payloads.
   * @returns mesh snapshot.
   */
  snapshot(): MeshSnapshot {
    return {
      protocolVersion: MESH_PROTOCOL_VERSION,
      identity: this.registry.getIdentity(),
      leader: this.registry.activeLeader(),
      nodes: this.registry.listNodes(),
      streams: this.log.streamSummaries(),
      pendingApprovals: this.approvals.pendingCount(),
    }
  }
}
