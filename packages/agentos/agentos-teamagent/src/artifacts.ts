/**
 * TeamAgent artifact contracts, immutable artifact versions and usage records.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/artifacts
 */

import { canonicalJson, sha256Hex } from '@deepseek-ai/dsh-agentos-core'
import type { TeamArtifactKind } from './roles.ts'

/** Immutable artifact snapshot produced by a SOP node attempt. */
export interface TeamArtifact {
  /** Artifact slot name, unique within a run. */
  readonly name: string
  /** Artifact kind. */
  readonly kind: TeamArtifactKind
  /** MIME content type. */
  readonly contentType: string
  /** Text or JSON-stringified content. */
  readonly content: string
  /** SHA-256 digest of content. */
  readonly digest: string
  /** Run identifier. */
  readonly runId: string
  /** Producing node identifier. */
  readonly nodeId: string
  /** Optional producing role identifier. */
  readonly roleId?: string
  /** Monotonic artifact version for the slot across the run. */
  readonly version: number
  /** Optional short summary. */
  readonly summary?: string
  /** Creation time. */
  readonly createdAt: string
}

/** One historical artifact version retained for backtracking and audit. */
export interface TeamArtifactVersion {
  /** Artifact slot name. */
  readonly name: string
  /** Run identifier. */
  readonly runId: string
  /** Producing node identifier. */
  readonly nodeId: string
  /** Artifact version. */
  readonly version: number
  /** Content digest. */
  readonly digest: string
  /** Snapshot content. */
  readonly content: string
  /** Creation time. */
  readonly createdAt: string
}

/** Public-price token and cost usage for one node attempt. */
export interface TeamUsage {
  /** Prompt/input tokens. */
  readonly inputTokens: number
  /** Completion/output tokens. */
  readonly outputTokens: number
  /** Computed cost in USD using public price table. */
  readonly costUsd: number
}

/** One tool call trace step recorded during a node attempt. */
export interface TeamToolTrace {
  /** Tool or command name. */
  readonly tool: string
  /** Concise summary. */
  readonly summary: string
  /** Whether the call succeeded. */
  readonly ok: boolean
  /** Call time. */
  readonly at: string
}

function contentTypeFor(kind: TeamArtifactKind): string {
  if (kind === 'json') return 'application/json'
  if (kind === 'markdown') return 'text/markdown'
  if (kind === 'patch') return 'text/x-diff'
  if (kind === 'report' || kind === 'test-report') return 'text/markdown'
  return 'text/plain'
}

/** Input used to build a TeamArtifact snapshot. */
export interface TeamArtifactInput {
  /** Slot name. */
  readonly name: string
  /** Artifact kind. */
  readonly kind: TeamArtifactKind
  /** Content. */
  readonly content: string
  /** Run identifier. */
  readonly runId: string
  /** Producing node identifier. */
  readonly nodeId: string
  /** Producing role identifier when applicable. */
  readonly roleId?: string
  /** Monotonic artifact version. */
  readonly version: number
  /** Creation time. */
  readonly createdAt: string
  /** Optional summary. */
  readonly summary?: string
}

/**
 * Create an immutable artifact snapshot with digest and content type.
 * @param input - artifact fields.
 * @returns artifact snapshot.
 */
export function createTeamArtifact(input: TeamArtifactInput): TeamArtifact {
  return {
    name: input.name,
    kind: input.kind,
    contentType: contentTypeFor(input.kind),
    content: input.content,
    digest: sha256Hex(input.content),
    runId: input.runId,
    nodeId: input.nodeId,
    ...(input.roleId !== undefined ? { roleId: input.roleId } : {}),
    version: input.version,
    ...(input.summary !== undefined ? { summary: input.summary } : {}),
    createdAt: input.createdAt,
  }
}

/**
 * Serialize an artifact value deterministically for JSON artifacts.
 * @param value - JSON-compatible value.
 * @returns canonical JSON text.
 */
export function stringifyArtifactJson(value: unknown): string {
  return canonicalJson(value)
}
