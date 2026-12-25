/**
 * Capability Seam: routes filesystem, shell and CUA capability requests to a bound
 * provider on a specific device or sandbox. Resolution is fail-closed for missing
 * bindings, expired bindings, insufficient isolation and paths outside allowed roots.
 *
 * @module @deepseek-ai/dsh-agentos-mesh/capability-seam
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, posix, relative, resolve, sep } from 'node:path'
import {
  AgentOsError,
  isRecord,
  type AuditLedger,
} from '@deepseek-ai/dsh-agentos-core'
import type {
  BindCapabilityInput,
  CapabilityProviderBinding,
  CapabilityResolveRequest,
  MeshCapabilityKind,
  MeshIsolationTier,
} from './types.ts'

const ISOLATION_RANK: Readonly<Record<MeshIsolationTier, number>> = {
  directory: 0,
  process: 1,
  wengcheng: 2,
  container: 3,
}

const CAPABILITY_KINDS: readonly MeshCapabilityKind[] = ['filesystem', 'shell', 'cua']
const ISOLATION_TIERS: readonly MeshIsolationTier[] = ['directory', 'process', 'wengcheng', 'container']

function isolationRank(tier: MeshIsolationTier): number {
  return ISOLATION_RANK[tier]
}

function normalizeLexicalPath(raw: string): string {
  let path = raw.trim().replace(/\\/g, '/')
  while (path.includes('//')) path = path.replace(/\/\//g, '/')
  const driveMatch = /^([A-Za-z]):(?:\/(.*))?$/.exec(path)
  if (driveMatch !== null) {
    const drive = `${driveMatch[1] ?? ''}:`
    const restRaw = driveMatch[2] ?? ''
    const normalized = posix.normalize(`/${restRaw}`)
    const trimmed = normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized
    return trimmed === '/' ? `${drive}/` : `${drive}${trimmed}`
  }
  const normalized = posix.normalize(path)
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized
}

function isAbsoluteLexicalPath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:\//.test(path)
}

function isRealPathWithinRoot(targetPath: string, root: string): boolean {
  const rel = relative(root, targetPath)
  if (rel === '') return true
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function realRootPath(root: string): string | null {
  try {
    const stat = lstatSync(root)
    if (stat.isSymbolicLink()) {
      try {
        return resolve(realpathSync(root))
      } catch {
        return null
      }
    }
    return resolve(realpathSync(root))
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return root
    }
    return null
  }
}

function resolveContainedTarget(targetPath: string): string | null {
  let current = targetPath
  const tail: string[] = []
  while (true) {
    let statExists = false
    try {
      lstatSync(current)
      statExists = true
    } catch (error) {
      if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'ENOENT') {
        return null
      }
    }
    if (statExists) {
      try {
        const real = realpathSync(current)
        return resolve(real, ...tail.reverse())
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

/**
 * Options for `CapabilitySeam`.
 */
export interface CapabilitySeamOptions {
  readonly dataFilePath?: string
  readonly audit?: AuditLedger
  readonly now?: () => number
}

/**
 * Capability provider binding table and fail-closed resolver.
 */
export class CapabilitySeam {
  private readonly bindings = new Map<string, CapabilityProviderBinding>()
  private readonly dataFilePath: string | undefined
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number

  /**
   * Construct a capability seam and restore bindings when a persisted file exists.
   * @param options - optional JSON store path, audit ledger and clock.
   */
  constructor(options: CapabilitySeamOptions = {}) {
    this.dataFilePath = options.dataFilePath
    this.audit = options.audit
    this.now = options.now ?? (() => Date.now())
    if (this.dataFilePath !== undefined && existsSync(this.dataFilePath)) {
      this.load()
    }
  }

  /**
   * Bind a capability provider to a node and optional sandbox.
   * `providerId` is the identity key; rebinding replaces the previous binding.
   * @param input - provider binding details.
   * @returns persisted binding copy.
   */
  bind(input: BindCapabilityInput): CapabilityProviderBinding {
    if (input.providerId.trim() === '' || input.nodeId.trim() === '') {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '能力绑定必须提供非空 providerId 与 nodeId')
    }
    if (!CAPABILITY_KINDS.includes(input.kind)) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', `非法能力类型：${input.kind}`)
    }
    if (!ISOLATION_TIERS.includes(input.isolation)) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', `非法隔离等级：${input.isolation}`)
    }
    if (input.expiresAtMs !== undefined && (!Number.isFinite(input.expiresAtMs) || input.expiresAtMs <= 0)) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', 'expiresAtMs 必须为正数或省略')
    }
    const allowedRoots: string[] = []
    for (const root of input.allowedRoots ?? []) {
      if (root.trim() === '') {
        throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', 'allowedRoots 不能包含空路径')
      }
      const normalized = normalizeLexicalPath(root)
      if (!isAbsoluteLexicalPath(normalized)) {
        throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', `allowedRoots 必须为绝对路径：${root}`, { root })
      }
      if (!allowedRoots.includes(normalized)) allowedRoots.push(normalized)
    }
    const binding: CapabilityProviderBinding = {
      providerId: input.providerId,
      kind: input.kind,
      nodeId: input.nodeId,
      sandboxId: input.sandboxId ?? null,
      isolation: input.isolation,
      allowedRoots,
      readOnly: input.readOnly ?? false,
      expiresAtMs: input.expiresAtMs ?? null,
    }
    this.bindings.set(binding.providerId, binding)
    this.persist()
    this.audit?.append('mesh.capability.bound', {
      providerId: binding.providerId,
      kind: binding.kind,
      nodeId: binding.nodeId,
      sandboxId: binding.sandboxId,
      isolation: binding.isolation,
      rootCount: binding.allowedRoots.length,
      readOnly: binding.readOnly,
    }, 'host', this.now())
    return this.cloneBinding(binding)
  }

  /**
   * Remove a capability provider binding.
   * @param providerId - provider id to remove.
   * @returns true when a binding was removed.
   */
  unbind(providerId: string): boolean {
    const removed = this.bindings.delete(providerId)
    if (removed) {
      this.persist()
      this.audit?.append('mesh.capability.unbound', { providerId }, 'host', this.now())
    }
    return removed
  }

  /**
   * List bindings in deterministic provider-id order.
   * @returns binding copies.
   */
  listBindings(): CapabilityProviderBinding[] {
    return [...this.bindings.values()]
      .sort((left, right) => left.providerId.localeCompare(right.providerId))
      .map(binding => this.cloneBinding(binding))
  }

  /**
   * Resolve the provider binding for a capability request, failing closed on any gap.
   * @param request - capability kind, target node, optional sandbox/path/min isolation.
   * @returns matching binding copy.
   */
  resolve(request: CapabilityResolveRequest): CapabilityProviderBinding {
    const nowMs = this.now()
    const minIsolation = request.minIsolation ?? 'directory'
    const path = request.path === undefined ? undefined : normalizeLexicalPath(request.path)
    const reject = (reason: string, details: Readonly<Record<string, unknown>> = {}): never => {
      this.audit?.append('mesh.capability.denied', {
        kind: request.kind,
        targetNodeId: request.targetNodeId,
        sandboxId: request.sandboxId ?? null,
        reason,
      }, 'host', nowMs)
      throw new AgentOsError('AGENTOS_MESH_CAPABILITY_UNAVAILABLE', `能力路由拒绝（${reason}）`, {
        kind: request.kind,
        targetNodeId: request.targetNodeId,
        sandboxId: request.sandboxId ?? null,
        reason,
        ...details,
      })
    }

    if (!CAPABILITY_KINDS.includes(request.kind)) reject('unsupported-kind')
    if (request.targetNodeId.trim() === '') reject('missing-node')
    if (path !== undefined && !isAbsoluteLexicalPath(path)) reject('relative-path', { path: request.path })
    if (request.kind === 'filesystem' && path === undefined) reject('path-required')
    let resolvedTarget: string | undefined
    if (path !== undefined) {
      const resolved = resolveContainedTarget(path)
      if (resolved === null) return reject('broken-symlink-or-unresolvable-path', { path: request.path })
      if (!isAbsoluteLexicalPath(resolved)) return reject('relative-realpath', { path: request.path })
      resolvedTarget = resolved
    }

    const candidates = [...this.bindings.values()]
      .filter(binding => binding.kind === request.kind && binding.nodeId === request.targetNodeId)
      .filter(binding => request.sandboxId === undefined || binding.sandboxId === request.sandboxId)
      .filter(binding => binding.expiresAtMs === null || binding.expiresAtMs > nowMs)
      .filter(binding => isolationRank(binding.isolation) >= isolationRank(minIsolation))
      .filter((binding) => {
        if (path === undefined) {
          // Shell/CUA without an explicit path still require configured roots so a
          // binding cannot silently operate outside declared workspace boundaries.
          if (request.kind === 'filesystem') return false
          if (request.kind === 'shell') return binding.allowedRoots.length > 0
          return true
        }
        if (binding.allowedRoots.length === 0) return false
        if (resolvedTarget === undefined) return false
        return binding.allowedRoots.some((root) => {
          const realRoot = realRootPath(root)
          return realRoot !== null && isRealPathWithinRoot(resolvedTarget, realRoot)
        })
      })

    if (candidates.length === 0) {
      reject('no-eligible-binding', {
        minIsolation,
        ...(path !== undefined ? { normalizedPath: path } : {}),
      })
    }
    candidates.sort((left, right) => {
      const leftExact = request.sandboxId !== undefined && left.sandboxId === request.sandboxId ? 0 : 1
      const rightExact = request.sandboxId !== undefined && right.sandboxId === request.sandboxId ? 0 : 1
      if (leftExact !== rightExact) return leftExact - rightExact
      const isolationDiff = isolationRank(left.isolation) - isolationRank(right.isolation)
      if (isolationDiff !== 0) return isolationDiff
      return left.providerId.localeCompare(right.providerId)
    })
    const selected = candidates[0]
    if (selected === undefined) return reject('no-eligible-binding')
    this.audit?.append('mesh.capability.resolved', {
      providerId: selected.providerId,
      kind: selected.kind,
      nodeId: selected.nodeId,
      sandboxId: selected.sandboxId,
      isolation: selected.isolation,
    }, 'host', nowMs)
    return this.cloneBinding(selected)
  }

  private cloneBinding(binding: CapabilityProviderBinding): CapabilityProviderBinding {
    return { ...binding, allowedRoots: [...binding.allowedRoots] }
  }

  private persist(): void {
    if (this.dataFilePath === undefined) return
    mkdirSync(dirname(this.dataFilePath), { recursive: true })
    const temp = `${this.dataFilePath}.${String(process.pid)}.tmp`
    writeFileSync(temp, JSON.stringify({ bindings: this.listBindings() }, null, 2), 'utf8')
    renameSync(temp, this.dataFilePath)
  }

  private load(): void {
    if (this.dataFilePath === undefined) return
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.dataFilePath, 'utf8'))
    } catch (error) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '能力绑定状态文件无法解析', {}, { cause: error })
    }
    if (!isRecord(raw) || !Array.isArray(raw['bindings'])) {
      throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '能力绑定状态文件结构非法')
    }
    for (const item of raw['bindings']) {
      if (!isRecord(item)) throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '能力绑定条目不是对象')
      const providerId = item['providerId']
      const kind = item['kind']
      const nodeId = item['nodeId']
      const sandboxId = item['sandboxId']
      const isolation = item['isolation']
      const allowedRoots = item['allowedRoots']
      const readOnly = item['readOnly']
      const expiresAtMs = item['expiresAtMs']
      if (
        typeof providerId !== 'string'
        || typeof nodeId !== 'string'
        || !CAPABILITY_KINDS.includes(kind as MeshCapabilityKind)
        || (sandboxId !== null && typeof sandboxId !== 'string')
        || !ISOLATION_TIERS.includes(isolation as MeshIsolationTier)
        || !Array.isArray(allowedRoots)
        || allowedRoots.some(root => typeof root !== 'string')
        || typeof readOnly !== 'boolean'
        || (expiresAtMs !== null && typeof expiresAtMs !== 'number')
      ) {
        throw new AgentOsError('AGENTOS_MESH_STATE_INVALID', '能力绑定条目字段非法')
      }
      this.bindings.set(providerId, {
        providerId,
        kind: kind as MeshCapabilityKind,
        nodeId,
        sandboxId,
        isolation: isolation as MeshIsolationTier,
        allowedRoots: allowedRoots as string[],
        readOnly,
        expiresAtMs,
      })
    }
  }
}
