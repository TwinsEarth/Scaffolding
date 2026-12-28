/**
 * TeamAgent execution ports: coding CLI executor adapter, script runner and
 * preview builder, plus deterministic local simulation implementations.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/ports
 */

import { canonicalJson } from '@deepseek-ai/dsh-agentos-core'
import type { TeamArtifact, TeamToolTrace } from './artifacts.ts'
import type { TeamExecutorDefinition, TeamResolvedExecutorCommand } from './executors.ts'
import { computeTeamUsage } from './pricing.ts'
import type { TeamArtifactContract, TeamArtifactKind, TeamRoleDefinition } from './roles.ts'

/** Input handed to the executor port for one agent-node attempt. */
export interface TeamExecutorRequest {
  /** Run identifier. */
  readonly runId: string
  /** Node identifier. */
  readonly nodeId: string
  /** Project identifier. */
  readonly projectId: string
  /** Optional conversation identifier. */
  readonly conversationId?: string
  /** Role snapshot used for the node. */
  readonly role: TeamRoleDefinition
  /** Executor definition selected for the role. */
  readonly executor: TeamExecutorDefinition
  /** Resolved CLI command and prompt transport. */
  readonly resolvedCommand: TeamResolvedExecutorCommand
  /** Model identifier recorded for pricing. */
  readonly model: string
  /** Rendered instruction (node instruction + upstream artifacts + gate context). */
  readonly instruction: string
  /** Upstream artifacts made available to the node. */
  readonly inputs: Readonly<Record<string, TeamArtifact>>
  /** Artifact contracts the node must satisfy. */
  readonly artifactContracts: readonly TeamArtifactContract[]
  /** Optional workspace sandbox identifier. */
  readonly workspaceId?: string
  /** Optional host workspace directory for local workers. */
  readonly workspacePath?: string
  /** Permission mode of the originating conversation. */
  readonly permissionMode?: string
}

/** Artifact payload returned by an executor or preview port. */
export interface TeamPortArtifact {
  /** Artifact slot name. */
  readonly name: string
  /** Artifact kind. */
  readonly kind: TeamArtifactKind
  /** Artifact content. */
  readonly content: string
  /** Optional short summary. */
  readonly summary?: string
}

/** Result of one executor attempt. */
export interface TeamExecutorResult {
  /** Whether the executor completed successfully. */
  readonly ok: boolean
  /** Optional process exit code. */
  readonly exitCode?: number
  /** Short human-readable summary. */
  readonly summary: string
  /** Concise output text used for logs. */
  readonly output: string
  /** Artifacts produced by the executor. */
  readonly artifacts: readonly TeamPortArtifact[]
  /** Optional tool call traces. */
  readonly toolCalls?: readonly TeamToolTrace[]
  /** Token counts before pricing; pricing is applied by the run engine. */
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number }
  /** Optional failure reason. */
  readonly error?: string
}

/** Coding CLI executor adapter port. */
export interface TeamExecutorPort {
  /** Execute one role/node attempt; implementations must not leak credentials into logs. */
  execute(request: TeamExecutorRequest): Promise<TeamExecutorResult>
}

/** Input handed to a script node runner. */
export interface TeamScriptRequest {
  /** Run identifier. */
  readonly runId: string
  /** Node identifier. */
  readonly nodeId: string
  /** Script body. */
  readonly script: string
  /** Shell selection. */
  readonly shell: 'bash' | 'sh' | 'pwsh'
  /** Optional workspace sandbox identifier. */
  readonly workspaceId?: string
  /** Optional host workspace path. */
  readonly workspacePath?: string
  /** Optional timeout in milliseconds. */
  readonly timeoutMs?: number
  /** Upstream artifacts available to the script runner. */
  readonly inputs: Readonly<Record<string, TeamArtifact>>
}

/** Result of a script node run. */
export interface TeamScriptResult {
  /** Process exit code; 0 means passed. */
  readonly exitCode: number
  /** Captured standard output. */
  readonly stdout: string
  /** Captured standard error. */
  readonly stderr: string
  /** Whether the command timed out. */
  readonly timedOut: boolean
}

/** Script node runner port. */
export interface TeamScriptPort {
  /** Execute a script node in the workspace or an isolated fallback. */
  run(request: TeamScriptRequest): Promise<TeamScriptResult>
}

/** Input handed to a preview builder. */
export interface TeamPreviewRequest {
  /** Run identifier. */
  readonly runId: string
  /** Node identifier. */
  readonly nodeId: string
  /** Preview build command. */
  readonly command: string
  /** Upstream artifacts. */
  readonly inputs: Readonly<Record<string, TeamArtifact>>
  /** Optional workspace sandbox identifier. */
  readonly workspaceId?: string
  /** Optional host workspace path. */
  readonly workspacePath?: string
}

/** Result of a preview build. */
export interface TeamPreviewResult {
  /** Whether the build succeeded. */
  readonly ok: boolean
  /** Optional preview URL or local path. */
  readonly url?: string
  /** Concise build output. */
  readonly output: string
  /** Optional failure reason. */
  readonly error?: string
}

/** Preview build port. */
export interface TeamPreviewPort {
  /** Build a preview for a preview node. */
  build(request: TeamPreviewRequest): Promise<TeamPreviewResult>
}

function computeSimulatedTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4))
}

function simulatedArtifactContent(
  contract: TeamArtifactContract,
  role: TeamRoleDefinition,
  model: string,
  instruction: string,
  inputs: Readonly<Record<string, TeamArtifact>>,
): string {
  const inputNames = Object.keys(inputs).sort().join(', ') || '(none)'
  if (contract.kind === 'json') {
    return `${canonicalJson({ artifact: contract.name, role: role.id, model, instruction, inputs: Object.keys(inputs).sort() })}\n`
  }
  if (contract.kind === 'patch') {
    return [
      `--- a/${role.id}.txt`,
      `+++ b/${role.id}.txt`,
      '@@ -1 +1 @@',
      `-<!-- simulated previous output for ${contract.name} -->`,
      `+<!-- simulated patch by ${role.id} (${model}) for ${contract.name}: ${instruction.slice(0, 80)} -->`,
      '',
    ].join('\n')
  }
  if (contract.kind === 'test-report') {
    return [
      `# ${contract.name}`,
      '',
      `- role: ${role.id}`,
      `- model: ${model}`,
      `- inputs: ${inputNames}`,
      '- exitCode: 0',
      '',
    ].join('\n')
  }
  return [
    `# ${role.name} · ${contract.name}`,
    '',
    `- role: ${role.id}`,
    `- model: ${model}`,
    `- inputs: ${inputNames}`,
    '',
    contract.description.length > 0 ? contract.description : '实现说明与验证证据。',
    '',
    instruction,
    '',
  ].join('\n')
}

/**
 * Deterministic offline executor simulator used by tests and default local operation.
 * It never launches real external CLIs or touches credentials.
 */
export class SimulatedTeamExecutorPort implements TeamExecutorPort {
  /**
   * Execute one simulated role attempt.
   * @param request - executor request.
   * @returns successful deterministic result with contract-satisfying artifacts.
   */
  execute(request: TeamExecutorRequest): Promise<TeamExecutorResult> {
    const promptText = `${request.role.systemPrompt}\n${request.instruction}\n${canonicalJson(Object.keys(request.inputs).sort())}`
    const inputTokens = computeSimulatedTokens(promptText)
    const artifacts: TeamPortArtifact[] = request.artifactContracts.map(contract => ({
      name: contract.name,
      kind: contract.kind,
      content: simulatedArtifactContent(contract, request.role, request.model, request.instruction, request.inputs),
      summary: `${request.role.name} 生成 ${contract.name}`,
    }))
    const output = [
      `[simulated:${request.executor.id}/${request.model}] ${request.role.name} 完成节点 ${request.nodeId}`,
      `artifacts: ${artifacts.map(item => item.name).join(', ') || '(none)'}`,
    ].join('\n')
    const outputTokens = computeSimulatedTokens(output + artifacts.map(item => item.content).join('\n'))
    const toolCalls: TeamToolTrace[] = [
      { tool: 'executor.resolve', summary: `${request.resolvedCommand.command} ${request.resolvedCommand.args.length} args`, ok: true, at: new Date().toISOString() },
      { tool: 'sandbox.inspect', summary: request.workspaceId ?? request.workspacePath ?? 'no-workspace', ok: true, at: new Date().toISOString() },
    ]
    return Promise.resolve({
      ok: true,
      exitCode: 0,
      summary: `${request.role.name} 模拟完成`,
      output,
      artifacts,
      toolCalls,
      usage: { inputTokens, outputTokens },
    })
  }
}

/**
 * Deterministic offline script simulator that always returns exit code 0.
 */
export class SimulatedTeamScriptPort implements TeamScriptPort {
  /**
   * Simulate a passing script node.
   * @param request - script request.
   * @returns exit code 0 output.
   */
  run(request: TeamScriptRequest): Promise<TeamScriptResult> {
    void request
    return Promise.resolve({
      exitCode: 0,
      stdout: '[simulated] script passed with exit code 0',
      stderr: '',
      timedOut: false,
    })
  }
}

/**
 * Deterministic offline preview builder.
 */
export class SimulatedTeamPreviewPort implements TeamPreviewPort {
  /**
   * Simulate a successful preview build.
   * @param request - preview request.
   * @returns preview result.
   */
  build(request: TeamPreviewRequest): Promise<TeamPreviewResult> {
    return Promise.resolve({
      ok: true,
      url: `local-preview://${request.runId}/${request.nodeId}`,
      output: `[simulated] preview command: ${request.command}`,
    })
  }
}

/**
 * Compute priced usage for a result returned by an executor port.
 * @param model - model identifier.
 * @param usage - raw token counts.
 * @returns priced usage.
 */
export function priceExecutorUsage(
  model: string,
  usage: { readonly inputTokens: number; readonly outputTokens: number } | undefined,
): ReturnType<typeof computeTeamUsage> {
  if (usage === undefined) return computeTeamUsage(model, 0, 0)
  return computeTeamUsage(model, usage.inputTokens, usage.outputTokens)
}
