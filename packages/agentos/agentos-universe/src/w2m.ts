import { AgentOsError, sha256Hex, canonicalJson, isRecord, toIso } from '@deepseek-ai/dsh-agentos-core'
import { isPathInside, resolveRealpathSafe } from '@deepseek-ai/dsh-agentos-policy'
import type { AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import { jsonValue } from './json.ts'

/**
 * Bridge to the mounted W2M joint-fleet plugin tools (`@twinsearth/w2m-dsh-plugin`).
 */
export interface W2mBridge {
  /** Optional readiness probe from the host plugin mount state. */
  isReady?: () => boolean | Promise<boolean>
  /** Invoke a W2M tool by name. */
  call: (toolName: string, args: Record<string, unknown>) => Promise<unknown>
}

/**
 * W2M tool name mapping (configurable; defaults target w2m-dsh-plugin 3.10.1).
 */
export interface W2mToolMap {
  readonly devices: string
  readonly status: string
  readonly run: string
  readonly jointPlan: string
  readonly council: string
  readonly tasks: string
  readonly chat: string
}

/**
 * Default W2M tool names (adapter mapping; real-device mapping is NOT_RUN on TOFUTURE).
 */
export const DEFAULT_W2M_TOOL_MAP: W2mToolMap = {
  devices: 'w2m_devices',
  status: 'w2m_status',
  run: 'w2m_run',
  jointPlan: 'w2m_joint_plan',
  council: 'w2m_council',
  tasks: 'w2m_tasks',
  chat: 'w2m_chat',
}

/**
 * Options for W2mAdapter.
 */
export interface W2mAdapterOptions {
  readonly bridge?: W2mBridge
  readonly ownedDeviceIds?: readonly string[]
  readonly allowedRootPaths?: readonly string[]
  readonly toolMap?: Partial<W2mToolMap>
  readonly isSessionId?: (value: string) => boolean
  readonly audit?: AuditLedger
  readonly now?: () => number
}

/**
 * One normalized fleet dispatch record (mirrored from W2M, never double-owned).
 */
export interface FleetExecutionRecord {
  readonly machineId: string
  readonly taskId: string
  readonly attempt: number
  readonly exit_code: number
  readonly artifactDigest: string
  readonly scope: 'fleet'
}

const SUPPORTED_MODES = ['split', 'replicate', 'pipeline', 'broadcast'] as const
/**
 * W2mDispatchMode type contract.
 */
export type W2mDispatchMode = (typeof SUPPORTED_MODES)[number]

/**
 * W2M joint-fleet adapter enforcing strict owned-device and path whitelists:
 *
 * - Only explicit user-owned machine ids are accepted (`AGENTOS_W2M_DEVICE_NOT_OWNED` otherwise);
 * - AgentNet `ag_...` ids and Agent session ids are never valid W2M machine ids;
 * - Working paths must stay inside whitelisted roots (`AGENTOS_W2M_PATH_FORBIDDEN`);
 * - Fleet task ownership stays in W2M: local records are read-only mirrors with origin-tracking fields.
 */
function textOr(value: unknown, fallback: string): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback
}

function firstText(values: readonly unknown[], fallback: string): string {
  for (const value of values) {
    if (value === undefined || value === null) continue
    return textOr(value, fallback)
  }
  return fallback
}

/**
 * Adapter connecting TaskMesh fleet collaboration to the W2M plugin through an explicit tool bridge.
 */
export class W2mAdapter {
  private readonly bridge: W2mBridge | undefined
  private readonly ownedDeviceIds: Set<string>
  private allowedRootPaths: string[]
  private readonly tools: W2mToolMap
  private readonly isSessionId: ((value: string) => boolean) | undefined
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number
  private readonly records: FleetExecutionRecord[] = []

  /**
   * Construct W2mAdapter.
   * @param options - bridge, whitelists, tool mapping, and audit hook.
   */
  constructor(options: W2mAdapterOptions = {}) {
    this.bridge = options.bridge
    this.ownedDeviceIds = new Set(options.ownedDeviceIds ?? [])
    this.allowedRootPaths = (options.allowedRootPaths ?? []).map(p => resolveRealpathSafe(p))
    this.tools = { ...DEFAULT_W2M_TOOL_MAP, ...options.toolMap }
    this.isSessionId = options.isSessionId
    this.audit = options.audit
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * Replace the owned device whitelist (user-configured only).
   * @param deviceIds - user-owned machine ids.
   * @returns void.
   */
  setOwnedDevices(deviceIds: readonly string[]): void {
    this.ownedDeviceIds.clear()
    for (const id of deviceIds) {
      if (id.trim() !== '') this.ownedDeviceIds.add(id)
    }
  }

  /**
   * Replace the allowed working-directory roots.
   * @param roots - absolute root paths.
   * @returns void.
   */
  setAllowedRoots(roots: readonly string[]): void {
    this.allowedRootPaths = roots.map(p => resolveRealpathSafe(p))
  }

  /**
   * Assert device ids are owned local/fleet machines and never agents or sessions.
   * @param deviceIds - candidate machine ids.
   * @returns void.
   */
  assertOwnedDevices(deviceIds: readonly string[]): void {
    if (deviceIds.length === 0) {
      throw new AgentOsError('AGENTOS_W2M_DEVICE_NOT_OWNED', 'W2M 调度目标设备列表为空（拒绝广播到未授权机器）')
    }
    for (const id of deviceIds) {
      if (
        typeof id !== 'string'
        || id.trim() === ''
        || id.startsWith('ag_')
        || (this.isSessionId !== undefined && this.isSessionId(id))
        || !this.ownedDeviceIds.has(id)
      ) {
        throw new AgentOsError('AGENTOS_W2M_DEVICE_NOT_OWNED', `设备 ${id} 不在用户自有设备白名单内或属于 Agent/会话标识`, {
          deviceId: id,
        })
      }
    }
  }

  /**
   * Assert paths stay within configured allowed roots (fail-closed when roots empty).
   * @param paths - candidate working directories or file paths.
   * @returns void.
   */
  assertPathsAllowed(paths: readonly string[]): void {
    for (const p of paths) {
      if (typeof p !== 'string' || p.trim() === '') {
        throw new AgentOsError('AGENTOS_W2M_PATH_FORBIDDEN', 'W2M 路径参数非法')
      }
      const real = resolveRealpathSafe(p)
      if (this.allowedRootPaths.length === 0 || !this.allowedRootPaths.some(root => isPathInside(root, real))) {
        throw new AgentOsError('AGENTOS_W2M_PATH_FORBIDDEN', `路径 ${real} 不在 W2M 允许的工作目录白名单内`, { path: real })
      }
    }
  }

  private async requireBridge(): Promise<W2mBridge> {
    if (this.bridge === undefined) {
      throw new AgentOsError('AGENTOS_W2M_UNAVAILABLE', 'W2M 联合舰队插件桥未挂载（未安装/未启用 @twinsearth/w2m-dsh-plugin）')
    }
    if (this.bridge.isReady !== undefined) {
      const ready = await this.bridge.isReady()
      if (!ready) throw new AgentOsError('AGENTOS_W2M_UNAVAILABLE', 'W2M 联合舰队桥当前不可用')
    }
    return this.bridge
  }

  private collectPathParams(params: Record<string, unknown>): string[] {
    const out: string[] = []
    for (const key of ['cwd', 'workingDir', 'path', 'workdir']) {
      const v = params[key]
      if (typeof v === 'string') out.push(v)
    }
    const paths = params['paths']
    if (Array.isArray(paths)) {
      for (const item of paths) if (typeof item === 'string') out.push(item)
    }
    return out
  }

  private normalizeRecords(raw: unknown, fallbackIds: readonly string[]): FleetExecutionRecord[] {
    let source: unknown[] = []
    if (Array.isArray(raw)) {
      source = raw
    } else if (isRecord(raw) && Array.isArray(raw['results'])) {
      source = raw['results']
    } else if (isRecord(raw) && Array.isArray(raw['devices'])) {
      source = raw['devices']
    } else if (isRecord(raw)) {
      source = [raw]
    }
    const out: FleetExecutionRecord[] = []
    for (const item of source) {
      if (!isRecord(item)) continue
      const machineId = firstText([item['machine_id'], item['machineId'], item['device_id'], item['deviceId']], firstText([fallbackIds[0]], 'unknown'))
      const taskId = firstText([item['task_id'], item['taskId'], item['id']], `w2m-${machineId}`)
      const rawAttempt = item['attempt']
      const attempt = typeof rawAttempt === 'number' && Number.isFinite(rawAttempt) ? rawAttempt : 1
      const rawExit = item['exit_code'] ?? item['exitCode']
      const exitCode = typeof rawExit === 'number' && Number.isFinite(rawExit) ? rawExit : 0
      const rawDigest = item['artifactDigest'] ?? item['artifact_digest'] ?? item['digest']
      const artifactDigest = typeof rawDigest === 'string' && rawDigest !== '' ? rawDigest : sha256Hex(canonicalJson(jsonValue(item)))
      out.push({ machineId, taskId, attempt, exit_code: exitCode, artifactDigest, scope: 'fleet' })
    }
    return out
  }

  /**
    * Dispatch a fleet task via `w2m_run` in one of `split | replicate | pipeline | broadcast`. Records read-only mirror origin fields
    * (`machineId/taskId/attempt/exit_code/artifactDigest`) without creating a second owning TaskMesh task (ownership stays in W2M).
   * @param input - dispatch parameters.
   * @returns dispatch outcome and mirrored records.
   */
  async dispatch(input: {
    mode: W2mDispatchMode
    deviceIds: readonly string[]
    prompt: string
    cwd?: string
    taskId?: string
  }): Promise<Record<string, unknown>> {
    if (!SUPPORTED_MODES.includes(input.mode)) {
      throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', `W2M mode 必须是 split/replicate/pipeline/broadcast，收到 ${input.mode}`)
    }
    this.assertOwnedDevices(input.deviceIds)
    if (input.cwd !== undefined) this.assertPathsAllowed([input.cwd])
    const bridge = await this.requireBridge()
    const args: Record<string, unknown> = {
      mode: input.mode,
      device_ids: [...input.deviceIds],
      prompt: input.prompt,
    }
    if (input.cwd !== undefined) args['cwd'] = input.cwd
    if (input.taskId !== undefined) args['task_id'] = input.taskId
    this.assertPathsAllowed(this.collectPathParams(args))
    const raw = await bridge.call(this.tools.run, args)
    const records = this.normalizeRecords(raw, input.deviceIds)
    this.records.push(...records)
    this.audit?.append('fleet.dispatch', {
      mode: input.mode,
      deviceCount: input.deviceIds.length,
      records: records.map(r => ({ ...r })),
    }, 'main-agent', this.now())
    return {
      dispatched: true,
      mode: input.mode,
      scope: 'fleet',
      records: records.map(r => ({ ...r })),
      result: jsonValue(raw),
    }
  }

  /**
   * Call `w2m_joint_plan` to synthesize a multi-device plan.
   * @param input - goal and candidate owned device ids.
   * @returns bridge result as plain JSON.
   */
  async jointPlan(input: { goal: string; deviceIds: readonly string[] }): Promise<Record<string, unknown>> {
    this.assertOwnedDevices(input.deviceIds)
    const bridge = await this.requireBridge()
    const raw = await bridge.call(this.tools.jointPlan, { goal: input.goal, device_ids: [...input.deviceIds] })
    return { result: jsonValue(raw) }
  }

  /**
   * Call `w2m_council` to convene a multi-device council review.
   * @param input - topic, owned device ids, and optional working cwd.
   * @returns bridge result as plain JSON.
   */
  async council(input: { topic: string; deviceIds: readonly string[]; cwd?: string }): Promise<Record<string, unknown>> {
    this.assertOwnedDevices(input.deviceIds)
    if (input.cwd !== undefined) this.assertPathsAllowed([input.cwd])
    const bridge = await this.requireBridge()
    this.assertPathsAllowed(this.collectPathParams({ cwd: input.cwd }))
    const raw = await bridge.call(this.tools.council, {
      topic: input.topic,
      device_ids: [...input.deviceIds],
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    })
    return { result: jsonValue(raw) }
  }

  /**
   * Send a W2M chat message in P2P (`peerDeviceId`) or Teams (`teamId` + `teamPeerDeviceIds`) form.
   * @param input - target identifiers and message text.
   * @returns bridge result as plain JSON.
   */
  async chat(input: {
    targetType: 'p2p' | 'team'
    text: string
    peerDeviceId?: string
    teamId?: string
    teamPeerDeviceIds?: readonly string[]
  }): Promise<Record<string, unknown>> {
    const bridge = await this.requireBridge()
    let args: Record<string, unknown>
    if (input.targetType === 'p2p') {
      if (input.peerDeviceId === undefined) {
        throw new AgentOsError('AGENTOS_W2M_DEVICE_NOT_OWNED', 'W2M P2P chat 需要 peerDeviceId')
      }
      this.assertOwnedDevices([input.peerDeviceId])
      args = { type: 'p2p', peer_id: input.peerDeviceId, text: input.text }
    } else {
      const peers = input.teamPeerDeviceIds ?? []
      this.assertOwnedDevices(peers)
      if (input.teamId === undefined || input.teamId.trim() === '') {
        throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', 'W2M Teams chat 需要非空 teamId')
      }
      args = { type: 'team', team_id: input.teamId, member_ids: [...peers], text: input.text }
    }
    const raw = await bridge.call(this.tools.chat, args)
    return { result: jsonValue(raw) }
  }

  /**
   * Read W2M devices and status (read-only, fail-soft when W2M is offline).
   * @returns device/status payload and local mirror summary.
   */
  async status(): Promise<Record<string, unknown>> {
    if (this.bridge === undefined) {
      return { available: false, reason: 'w2m-bridge-not-mounted', mirrorRecords: this.records.map(r => ({ ...r })) }
    }
    const ready = this.bridge.isReady !== undefined ? await this.bridge.isReady() : true
    if (!ready) {
      return { available: false, reason: 'w2m-bridge-not-ready', mirrorRecords: this.records.map(r => ({ ...r })) }
    }
    try {
      const [devicesRaw, statusRaw, tasksRaw] = await Promise.all([
        this.bridge.call(this.tools.devices, {}),
        this.bridge.call(this.tools.status, {}),
        this.bridge.call(this.tools.tasks, {}),
      ])
      return {
        available: true,
        devices: jsonValue(devicesRaw),
        status: jsonValue(statusRaw),
        fleetTasks: jsonValue(tasksRaw),
        mirrorRecords: this.records.map(r => ({ ...r })),
        checkedAt: toIso(this.now()),
      }
    } catch (error) {
      return {
        available: false,
        reason: error instanceof Error ? error.message : String(error),
        mirrorRecords: this.records.map(r => ({ ...r })),
      }
    }
  }
}
