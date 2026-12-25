/**
 * Capability broker for Personal Agent Mesh v3.2.1: validates node trust,
 * resolves a CapabilitySeam binding, enforces single-use G2 approvals for
 * shell/CUA execution, and confines local filesystem access inside bound roots.
 */

import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, relative, resolve, sep } from 'node:path'
import { AgentOsError, type AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import type { CapabilityProviderBinding, MeshCapabilityKind, PersonalAgentMesh } from '@deepseek-ai/dsh-agentos-mesh'

/**
 * One capability request executed by {@link MeshCapabilityBroker}.
 */
export interface MeshCapabilityRequest {
  readonly kind: MeshCapabilityKind
  readonly targetNodeId: string
  readonly sandboxId?: string
  readonly path?: string
  readonly readOnly?: boolean
  /** Filesystem operation (defaults to `read`). */
  readonly operation?: 'read' | 'write'
  /** UTF-8 content used by filesystem `write` operations. */
  readonly content?: string
  readonly command?: string
  readonly cwd?: string
  readonly cuaAction?: string
  readonly cuaArgs?: Readonly<Record<string, unknown>>
  readonly approval?: {
    readonly requestId: string
    readonly actionKind: string
    readonly actionDigest: string
  }
  readonly signal?: AbortSignal
}

/**
 * Execution request passed to a registered {@link MeshCapabilityProvider}.
 */
export type MeshCapabilityExecutionRequest = MeshCapabilityRequest

/**
 * Pluggable capability provider bound by `providerId` through the CapabilitySeam binding table.
 */
export interface MeshCapabilityProvider {
  readonly providerId: string
  readonly kind: MeshCapabilityKind
  execute(request: MeshCapabilityExecutionRequest): Promise<unknown>
}

/**
 * Narrow shell execution port injected by the host (no Electron/desktop imports here).
 */
export interface MeshShellPort {
  exec(input: {
    command: string
    cwd?: string
    signal?: AbortSignal
  }): Promise<{ exitCode: number; stdout: string; stderr: string }>
}

/**
 * Narrow CUA invocation port injected by the host.
 */
export interface MeshCuaPort {
  invoke(input: {
    action: string
    args?: Readonly<Record<string, unknown>>
    signal?: AbortSignal
  }): Promise<unknown>
}

/**
 * Options for constructing a {@link MeshCapabilityBroker}.
 */
export interface MeshCapabilityBrokerOptions {
  readonly mesh: PersonalAgentMesh
  readonly audit: AuditLedger
  readonly nodeId: string
  readonly providers?: readonly MeshCapabilityProvider[]
  readonly shell?: MeshShellPort
  readonly cua?: MeshCuaPort
  readonly sandbox?: unknown
}

/**
 * Diagnostic capability broker snapshot.
 */
export interface MeshCapabilityBrokerSnapshot {
  readonly providers: readonly { readonly providerId: string; readonly kind: MeshCapabilityKind }[]
  readonly invocations: number
  readonly succeeded: number
  readonly failed: number
}

interface InternalExecutionResult {
  readonly value: unknown
  readonly providerId: string
  readonly sandboxId: string | null
}

function errorCodeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') return error.code
  return 'UNKNOWN'
}

function isDeniedCode(code: string): boolean {
  return code.startsWith('AGENTOS_POLICY_DENIED')
    || code.startsWith('AGENTOS_APPROVAL_')
    || code === 'AGENTOS_MESH_CAPABILITY_UNAVAILABLE'
}

function resolveRealTarget(targetPath: string): string | null {
  let current = targetPath
  const tail: string[] = []
  while (true) {
    let exists = false
    try {
      lstatSync(current)
      exists = true
    } catch (error) {
      if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'ENOENT') return null
    }
    if (exists) {
      try {
        return resolve(realpathSync(current), ...tail.reverse())
      } catch {
        return null
      }
    }
    const parent = dirname(current)
    if (parent === current) return null
    tail.push(basename(current))
    current = parent
  }
}

function isPathInsideRoot(targetPath: string, root: string): boolean {
  let rootReal: string
  try {
    rootReal = resolve(realpathSync(root))
  } catch {
    rootReal = resolve(root)
  }
  const rel = relative(rootReal, targetPath)
  if (rel === '') return true
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('/') && !/^[A-Za-z]:/u.test(rel)
}

function assertTargetWithinRoots(targetPath: string, allowedRoots: readonly string[], reason: string): string {
  const real = resolveRealTarget(targetPath)
  if (real === null || !allowedRoots.some(root => isPathInsideRoot(real, root))) {
    throw new AgentOsError('AGENTOS_MESH_CAPABILITY_UNAVAILABLE', `能力目标路径越出允许根目录（${reason}）`, {
      path: targetPath,
      reason,
    })
  }
  return real
}

/**
 * Compute the canonical SHA-256 action digest bound to a G2 shell/CUA approval.
 * @param request - capability request.
 * @returns stable hex digest over kind, target node, sandbox, path, readOnly, command, cwd and CUA action.
 */
export function capabilityActionDigest(request: MeshCapabilityRequest): string {
  const canonical = {
    kind: request.kind,
    targetNodeId: request.targetNodeId,
    sandboxId: request.sandboxId ?? null,
    path: request.path ?? null,
    readOnly: request.readOnly ?? false,
    command: request.command ?? null,
    cwd: request.cwd ?? null,
    cuaAction: request.cuaAction ?? null,
  }
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

/**
 * Trust-gated capability broker over `PersonalAgentMesh` and its `CapabilitySeam`.
 */
export class MeshCapabilityBroker {
  private readonly mesh: PersonalAgentMesh
  private readonly audit: AuditLedger
  private readonly nodeId: string
  private readonly providers = new Map<string, MeshCapabilityProvider>()
  private readonly shell: MeshShellPort | undefined
  private readonly cua: MeshCuaPort | undefined
  private invocations = 0
  private succeeded = 0
  private failed = 0

  /**
   * @param options - mesh control plane, audit ledger, local node id and optional ports/providers.
   */
  constructor(options: MeshCapabilityBrokerOptions) {
    this.mesh = options.mesh
    this.audit = options.audit
    this.nodeId = options.nodeId
    this.shell = options.shell
    this.cua = options.cua
    for (const provider of options.providers ?? []) this.registerProvider(provider)
  }

  /**
   * Register an explicit capability provider keyed by provider id.
   * @param provider - provider implementation.
   */
  registerProvider(provider: MeshCapabilityProvider): void {
    if (provider.providerId.trim() === '') {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '能力提供者必须提供非空 providerId')
    }
    if (this.providers.has(provider.providerId)) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', `能力提供者 ${provider.providerId} 已注册`, {
        providerId: provider.providerId,
      })
    }
    this.providers.set(provider.providerId, provider)
  }

  /**
   * Remove a registered capability provider.
   * @param providerId - provider id to remove.
   * @returns true when removed.
   */
  unregisterProvider(providerId: string): boolean {
    return this.providers.delete(providerId)
  }

  /**
   * Execute one capability request, failing closed on untrusted nodes, missing bindings/ports,
   * invalid paths, or unapproved shell/CUA actions.
   * @param request - capability request.
   * @returns structured capability result.
   */
  async execute(request: MeshCapabilityRequest): Promise<unknown> {
    this.invocations += 1
    try {
      const result = await this.executeInternal(request)
      this.succeeded += 1
      this.audit.append('mesh.capability.invoked', {
        kind: request.kind,
        nodeId: request.targetNodeId,
        providerId: result.providerId,
        sandboxId: result.sandboxId,
        agentNodeId: this.nodeId,
        outcome: 'ok',
      }, 'host')
      return result.value
    } catch (error) {
      this.failed += 1
      const code = errorCodeOf(error)
      this.audit.append('mesh.capability.invoked', {
        kind: request.kind,
        nodeId: request.targetNodeId,
        providerId: null,
        sandboxId: request.sandboxId ?? null,
        agentNodeId: this.nodeId,
        outcome: isDeniedCode(code) ? 'denied' : 'error',
        code,
      }, 'host')
      if (error instanceof AgentOsError) throw error
      throw new AgentOsError('AGENTOS_MESH_CAPABILITY_UNAVAILABLE', `能力执行失败：${error instanceof Error ? error.message : String(error)}`, {
        kind: request.kind,
        targetNodeId: request.targetNodeId,
      })
    }
  }

  /**
   * Return registered providers and invocation counters without secrets.
   * @returns broker diagnostic snapshot.
   */
  snapshot(): MeshCapabilityBrokerSnapshot {
    return {
      providers: [...this.providers.values()]
        .map(provider => ({ providerId: provider.providerId, kind: provider.kind }))
        .sort((left, right) => left.providerId.localeCompare(right.providerId)),
      invocations: this.invocations,
      succeeded: this.succeeded,
      failed: this.failed,
    }
  }

  private async executeInternal(request: MeshCapabilityRequest): Promise<InternalExecutionResult> {
    const node = this.mesh.registry.getNode(request.targetNodeId)
    if (node === undefined || node.status !== 'online' || !node.owned || node.trust !== 'trusted') {
      throw new AgentOsError('AGENTOS_MESH_CAPABILITY_UNAVAILABLE', `节点 ${request.targetNodeId} 未满足 owned/trusted/online 条件`, {
        targetNodeId: request.targetNodeId,
        reason: 'node-not-eligible',
        status: node?.status ?? null,
        owned: node?.owned ?? false,
        trust: node?.trust ?? null,
      })
    }
    const seamPath = request.kind === 'shell' ? (request.path ?? request.cwd) : request.path
    const binding = this.mesh.capabilities.resolve({
      kind: request.kind,
      targetNodeId: request.targetNodeId,
      ...(request.sandboxId !== undefined ? { sandboxId: request.sandboxId } : {}),
      ...(seamPath !== undefined ? { path: seamPath } : {}),
    })
    const registered = this.providers.get(binding.providerId)
    const provider = registered !== undefined && registered.kind === binding.kind ? registered : undefined
    switch (request.kind) {
      case 'filesystem':
        return this.executeFilesystem(request, binding, provider)
      case 'shell':
        return this.executeShell(request, binding, provider)
      case 'cua':
        return this.executeCua(request, binding, provider)
      default:
        throw new AgentOsError('AGENTOS_MESH_CAPABILITY_UNAVAILABLE', `不支持的能力类型：${String(request.kind)}`)
    }
  }

  private async executeFilesystem(
    request: MeshCapabilityRequest,
    binding: CapabilityProviderBinding,
    provider: MeshCapabilityProvider | undefined,
  ): Promise<InternalExecutionResult> {
    if (request.path === undefined) {
      throw new AgentOsError('AGENTOS_MESH_CAPABILITY_UNAVAILABLE', 'filesystem 能力必须提供 path', {
        reason: 'path-required',
      })
    }
    const targetReal = assertTargetWithinRoots(request.path, binding.allowedRoots, 'filesystem-path-escape')
    const operation = request.operation ?? 'read'
    const readOnly = binding.readOnly || request.readOnly === true
    if (operation === 'write' && readOnly) {
      throw new AgentOsError('AGENTOS_POLICY_DENIED', '只读能力绑定拒绝文件写入', {
        path: targetReal,
        reason: 'read-only-binding',
      })
    }
    if (provider !== undefined) {
      const value = await provider.execute(request)
      return { value, providerId: binding.providerId, sandboxId: binding.sandboxId }
    }
    if (operation === 'write') {
      const content = request.content ?? ''
      writeFileSync(targetReal, content, 'utf8')
      return {
        value: {
          kind: 'filesystem',
          providerId: binding.providerId,
          nodeId: request.targetNodeId,
          sandboxId: binding.sandboxId,
          path: targetReal,
          operation,
          bytes: Buffer.byteLength(content, 'utf8'),
        },
        providerId: binding.providerId,
        sandboxId: binding.sandboxId,
      }
    }
    let content: string
    try {
      content = readFileSync(targetReal, 'utf8')
    } catch (error) {
      throw new AgentOsError('AGENTOS_MESH_CAPABILITY_UNAVAILABLE', `读取文件失败：${request.path}`, {
        path: request.path,
        reason: error instanceof Error ? error.message : 'read-failed',
      })
    }
    return {
      value: {
        kind: 'filesystem',
        providerId: binding.providerId,
        nodeId: request.targetNodeId,
        sandboxId: binding.sandboxId,
        path: targetReal,
        operation,
        content,
        bytes: Buffer.byteLength(content, 'utf8'),
      },
      providerId: binding.providerId,
      sandboxId: binding.sandboxId,
    }
  }

  private consumeApproval(request: MeshCapabilityRequest, actionKind: string, digest: string): void {
    const approval = request.approval
    if (approval === undefined) {
      throw new AgentOsError('AGENTOS_POLICY_DENIED', `${actionKind} 需要已批准的 G2 审批`, {
        actionKind,
        reason: 'approval-required',
      })
    }
    if (approval.actionKind !== actionKind || approval.actionDigest !== digest) {
      throw new AgentOsError('AGENTOS_POLICY_DENIED', '审批绑定的动作类型或摘要与当前能力请求不匹配', {
        actionKind,
        reason: 'approval-mismatch',
      })
    }
    this.mesh.approvals.consume(approval.requestId, actionKind, digest)
  }

  private async executeShell(
    request: MeshCapabilityRequest,
    binding: CapabilityProviderBinding,
    provider: MeshCapabilityProvider | undefined,
  ): Promise<InternalExecutionResult> {
    if (provider === undefined && this.shell === undefined) {
      throw new AgentOsError('AGENTOS_MESH_CAPABILITY_UNAVAILABLE', '未注入 shell 执行端口，拒绝执行 shell 能力', {
        reason: 'shell-port-missing',
      })
    }
    if (typeof request.command !== 'string' || request.command.trim() === '') {
      throw new AgentOsError('AGENTOS_POLICY_DENIED', 'shell 能力必须提供非空 command', { reason: 'command-required' })
    }
    if (request.cwd !== undefined) {
      assertTargetWithinRoots(request.cwd, binding.allowedRoots, 'shell-cwd-escape')
    }
    const digest = capabilityActionDigest(request)
    this.consumeApproval(request, 'capability.shell', digest)
    if (provider !== undefined) {
      const value = await provider.execute(request)
      return { value, providerId: binding.providerId, sandboxId: binding.sandboxId }
    }
    if (this.shell === undefined) {
      throw new AgentOsError('AGENTOS_MESH_CAPABILITY_UNAVAILABLE', '未注入 shell 执行端口，拒绝执行 shell 能力', {
        reason: 'shell-port-missing',
      })
    }
    const output = await this.shell.exec({
      command: request.command,
      ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    })
    return {
      value: {
        kind: 'shell',
        providerId: binding.providerId,
        nodeId: request.targetNodeId,
        sandboxId: binding.sandboxId,
        exitCode: output.exitCode,
        stdout: output.stdout,
        stderr: output.stderr,
      },
      providerId: binding.providerId,
      sandboxId: binding.sandboxId,
    }
  }

  private async executeCua(
    request: MeshCapabilityRequest,
    binding: CapabilityProviderBinding,
    provider: MeshCapabilityProvider | undefined,
  ): Promise<InternalExecutionResult> {
    if (provider === undefined && this.cua === undefined) {
      throw new AgentOsError('AGENTOS_MESH_CAPABILITY_UNAVAILABLE', '未注入 CUA 端口，拒绝执行 CUA 能力', {
        reason: 'cua-port-missing',
      })
    }
    if (typeof request.cuaAction !== 'string' || request.cuaAction.trim() === '') {
      throw new AgentOsError('AGENTOS_POLICY_DENIED', 'CUA 能力必须提供非空 cuaAction', { reason: 'cua-action-required' })
    }
    const digest = capabilityActionDigest(request)
    this.consumeApproval(request, 'capability.cua', digest)
    if (provider !== undefined) {
      const value = await provider.execute(request)
      return { value, providerId: binding.providerId, sandboxId: binding.sandboxId }
    }
    if (this.cua === undefined) {
      throw new AgentOsError('AGENTOS_MESH_CAPABILITY_UNAVAILABLE', '未注入 CUA 端口，拒绝执行 CUA 能力', {
        reason: 'cua-port-missing',
      })
    }
    const result = await this.cua.invoke({
      action: request.cuaAction,
      ...(request.cuaArgs !== undefined ? { args: request.cuaArgs } : {}),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    })
    return {
      value: {
        kind: 'cua',
        providerId: binding.providerId,
        nodeId: request.targetNodeId,
        sandboxId: binding.sandboxId,
        result,
      },
      providerId: binding.providerId,
      sandboxId: binding.sandboxId,
    }
  }
}
