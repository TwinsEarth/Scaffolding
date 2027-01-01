/**
 * LayerFS 2.0 service: macOS/Linux Beta bridge turning AgentOS tools into audited
 * `layerfs` CLI calls. Every mutating call records the calling agent as `LAYERFS_CALLER`,
 * so file writes, workspace commits, and file-system history attribute one Commit per
 * tool call.
 * @module @deepseek-ai/dsh-agentos/layerfs/service
 */

import { statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { AgentOsError, isRecord } from '@deepseek-ai/dsh-agentos-core'
import { buildLayerFsEnvironment, normalizeLayerFsCaller, resolveLayerFsBinary, runLayerFsCommand } from './cli.ts'
import { normalizeLayerFsDoctor } from './doctor.ts'
import type { LayerFsBinary, LayerFsResult, LayerFsRunner, LayerFsRunnerInput } from './types.ts'

/** Default timeout for one LayerFS CLI call. */
const DEFAULT_TIMEOUT_MS = 60_000

/** Timeout for importing a folder through `project init`. */
const INIT_TIMEOUT_MS = 30 * 60_000

/**
 * Report whether the host platform can mount LayerFS 2.0 Agent tools.
 * @param platform - Host Node.js platform identifier.
 * @returns true on macOS and Linux; Windows stays fail-closed.
 */
export function isLayerFsSupportedPlatform(platform: NodeJS.Platform): boolean {
  return platform === 'darwin' || platform === 'linux'
}

/** Default timeout for `workspace exec` commands. */
const WORKSPACE_EXEC_TIMEOUT_MS = 10 * 60_000

/** Upper bound for `workspace exec` timeouts. */
const MAX_WORKSPACE_EXEC_TIMEOUT_MS = 30 * 60_000

/** Maximum size of one `file write` payload. */
const MAX_FILE_BYTES = 1024 * 1024

/** Maximum size of one serialized Agent checkpoint state. */
const MAX_STATE_BYTES = 512 * 1024

/** Simple LayerFS name (Store, project segment, branch, sandbox, workspace name, agent id). */
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u

/** `<store>/<project>` reference. */
const PROJECT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u

/** Commit id, branch name, or cursor reference accepted by LayerFS flags. */
const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u

/** `<sandbox>:<name>` workspace reference. */
const WORKSPACE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u

/** Environment entry `KEY=VALUE`. */
const ENV_ENTRY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/u

/** Caller session id placeholder used when a direct service call carries no session. */
const FALLBACK_CALLER_SESSION = 'scaffold'

/** Raised validation failure in the LayerFS service. */
function invalid(message: string): never {
  throw new AgentOsError('LAYERFS_INVALID_ARGUMENT', message)
}

/**
 * Require a non-empty string matching a pattern.
 * @param value - raw value.
 * @param label - human-readable field label used in the error message.
 * @param pattern - allowed pattern.
 * @returns the validated value.
 */
function requireName(value: string | undefined, label: string, pattern: RegExp): string {
  if (value === undefined || !pattern.test(value)) invalid(`${label} 非法或缺失`)
  return value
}

/**
 * Validate a project file path: absolute, no backslashes, no `..` segments, no control characters.
 * @param value - project-relative path such as `/notes.md`.
 * @returns the validated path.
 */
export function requireProjectPath(value: string | undefined): string {
  if (value === undefined || value === '' || value.length > 4096) invalid('path 必须是非空的绝对项目路径')
  if (!value.startsWith('/') || value === '/') invalid('path 必须以 / 开头且不能是根目录')
  if (value.includes('\\') || value.includes('\0')) invalid('path 不能包含反斜杠或 NUL')
  const segments = value.split('/')
  for (const segment of segments) {
    if (segment === '..' || segment === '.') invalid('path 不能包含 . 或 .. 段')
  }
  return value
}

/**
 * Validate a workspace-relative directory used by `--cwd`.
 * @param value - relative directory, or undefined.
 * @returns validated value or undefined.
 */
function optionalWorkspaceCwd(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined
  if (value.length > 1024 || isAbsolute(value) || value.includes('\\') || value.includes('\0')) {
    invalid('cwd 必须是 Workspace 内的相对目录')
  }
  for (const segment of value.split('/')) {
    if (segment === '..') invalid('cwd 不能包含 ..')
  }
  return value
}

/**
 * Sanitize a Commit message into one bounded line.
 * @param value - raw message or undefined.
 * @returns sanitized message or undefined when empty.
 */
function cleanMessage(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, 500)
  return cleaned === '' ? undefined : cleaned
}

/**
 * Validate an integer bound.
 * @param value - number or undefined.
 * @param label - field label.
 * @param min - inclusive minimum.
 * @param max - inclusive maximum.
 * @returns validated number or undefined.
 */
function optionalBoundedInteger(value: number | undefined, label: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isInteger(value) || value < min || value > max) invalid(`${label} 必须是 ${min}-${max} 的整数`)
  return value
}

/** Input for `layerfs_status`. */
export interface LayerFsStatusInput {
  readonly doctor?: boolean
  readonly full?: boolean
}

/** Input for `layerfs_init`. */
export interface LayerFsInitInput {
  readonly store: string
  readonly project?: string
  readonly folder?: string
  readonly branch?: string
  readonly from?: string
  readonly at?: string
  readonly doctor?: boolean
}

/** Branch actions supported by `layerfs_branch`. */
export type LayerFsBranchAction = 'fork' | 'publish' | 'list' | 'get'

/** Input for `layerfs_branch`. */
export interface LayerFsBranchInput {
  readonly action: LayerFsBranchAction
  readonly project: string
  readonly branch?: string
  readonly from?: string
  readonly at?: string
  readonly expected?: string
  readonly force?: boolean
}

/** File actions supported by `layerfs_file`. */
export type LayerFsFileAction = 'write' | 'read' | 'history'

/** Input for `layerfs_file`. */
export interface LayerFsFileInput {
  readonly action: LayerFsFileAction
  readonly project: string
  readonly branch: string
  readonly path: string
  readonly content?: string
  readonly message?: string
  readonly create?: boolean
  readonly expected?: string
  readonly at?: string
  readonly line?: number
  readonly limit?: number
  readonly offset?: number
  readonly cursor?: string
}

/** History actions supported by `layerfs_history`. */
export type LayerFsHistoryAction = 'commits' | 'diff' | 'get'

/** Input for `layerfs_history`. */
export interface LayerFsHistoryInput {
  readonly action: LayerFsHistoryAction
  readonly project: string
  readonly branch?: string
  readonly ref?: string
  readonly from?: string
  readonly path?: string
  readonly limit?: number
  readonly cursor?: string
  readonly patch?: boolean
}

/** Workspace actions supported by `layerfs_workspace`. */
export type LayerFsWorkspaceAction = 'mount' | 'exec' | 'status' | 'changes' | 'commit' | 'unmount' | 'list'

/** Input for `layerfs_workspace`. */
export interface LayerFsWorkspaceInput {
  readonly action: LayerFsWorkspaceAction
  readonly project?: string
  readonly branch?: string
  readonly sandbox?: string
  readonly name?: string
  readonly workspace?: string
  readonly host?: boolean
  readonly path?: string
  readonly command?: string
  readonly cwd?: string
  readonly env?: readonly string[]
  readonly message?: string
  readonly expected?: string
  readonly discard?: boolean
  readonly force?: boolean
  readonly timeoutMs?: number
  readonly limit?: number
  readonly cursor?: string
}

/** Checkpoint actions supported by `layerfs_checkpoint`. */
export type LayerFsCheckpointAction = 'save' | 'restore' | 'list'

/** Input for `layerfs_checkpoint`. */
export interface LayerFsCheckpointInput {
  readonly action: LayerFsCheckpointAction
  readonly project: string
  readonly branch: string
  readonly agentId: string
  readonly label?: string
  readonly state?: unknown
  readonly message?: string
}

/** Options for constructing a {@link LayerFsService}. */
export interface LayerFsServiceOptions {
  /** Host platform; only `darwin` mounts tools. Defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform
  /** Whether the feature flag enables LayerFS; the platform restriction still applies. */
  readonly enabled?: boolean
  /** LayerFS home root passed as `LAYERFS_ROOT`. */
  readonly rootDir: string
  /** Explicit executable directory (highest priority after an injected binary). */
  readonly binDir?: string
  /** Electron `process.resourcesPath` when packaged. */
  readonly resourcesDir?: string
  /** Working directory used for development binary discovery. */
  readonly cwd?: string
  /** Host environment inspected for `SCAFFOLD_LAYERFS_BIN_DIR` and minimal forwarded variables. */
  readonly env?: NodeJS.ProcessEnv
  /** Low-level runner; defaults to spawning the real executable. */
  readonly runner?: LayerFsRunner
  /** Pre-resolved binary for tests. */
  readonly binary?: LayerFsBinary
}

/**
 * Stateless command facade plus cached binary resolution for LayerFS 2.0.
 */
export class LayerFsService {
  /** Host platform this service was constructed for. */
  readonly platform: NodeJS.Platform
  /** Feature flag state before the platform check. */
  readonly enabled: boolean
  /** LayerFS root directory used as `LAYERFS_ROOT`. */
  readonly rootDir: string
  private readonly binDir: string | undefined
  private readonly resourcesDir: string | undefined
  private readonly cwd: string
  private readonly env: NodeJS.ProcessEnv
  private readonly runner: LayerFsRunner
  private readonly binaryOverride: LayerFsBinary | undefined
  private cachedBinary: LayerFsBinary | undefined

  constructor(options: LayerFsServiceOptions) {
    this.platform = options.platform ?? process.platform
    this.enabled = options.enabled ?? true
    this.rootDir = options.rootDir
    this.binDir = options.binDir
    this.resourcesDir = options.resourcesDir ?? readResourcesPath()
    this.cwd = options.cwd ?? process.cwd()
    this.env = options.env ?? process.env
    this.runner = options.runner ?? runLayerFsCommand
    this.binaryOverride = options.binary
  }

  /**
   * Report whether LayerFS 2.0 is active on this host and optional home detail.
   * @param input - optional doctor request.
   * @param sessionId - calling session id.
   * @returns `LayerFsResult` with platform, binary, version and home state.
   */
  async status(input: LayerFsStatusInput, sessionId: string): Promise<LayerFsResult> {
    const blocked = this.gate()
    if (blocked !== undefined) return blocked
    const binary = this.binary()
    if (binary === undefined) return missingBinaryResult()
    const version = await this.run(['--version'], { sessionId })
    if (!version.ok) return version
    const home = await this.run(['home', 'get'], { sessionId })
    if (!home.ok) return home
    const homeData = home.data ?? {}
    let doctor: Record<string, unknown> | undefined
    if (input.doctor === true) {
      const doctorResult = await this.run(['home', 'doctor', ...(input.full === true ? ['--full'] : [])], {
        sessionId,
        timeoutMs: 120_000,
      })
      const rawDoctor = doctorResult.data ?? {}
      // A missing optional provider (for example Docker) can make `home doctor`
      // exit non-zero while it still emits structured diagnostics. Preserve and
      // normalize them instead of collapsing the whole doctor into an error.
      doctor = normalizeLayerFsDoctor(rawDoctor, {
        homeReady: homeData.state === 'ready',
        ...(doctorResult.ok || doctorResult.error === undefined ? {} : { commandError: { message: doctorResult.error.message } }),
      })
    }
    let versionText = ''
    if (typeof version.data?.version === 'string') versionText = `layerfs ${version.data.version}`
    else if (typeof version.data?.text === 'string') versionText = version.data.text.trim()
    return {
      ok: true,
      data: {
        supported: true,
        enabled: true,
        platform: this.platform,
        binaryPath: binary.path,
        binarySource: binary.source,
        rootDir: this.rootDir,
        version: versionText,
        versionInfo: version.data ?? {},
        initialized: homeData.state === 'ready',
        home: homeData,
        ...(doctor === undefined ? {} : { doctor }),
      },
    }
  }

  /**
   * Initialize the LayerFS home and optionally create a Store, import a folder as a project,
   * and fork an Agent branch. Existing home, Store, project, and branch steps are skipped.
   * @param input - Store/project/folder/branch creation request.
   * @param sessionId - calling session id.
   * @returns step trace and refreshed status.
   */
  async init(input: LayerFsInitInput, sessionId: string): Promise<LayerFsResult> {
    const blocked = this.gate()
    if (blocked !== undefined) return blocked
    const store = requireName(input.store, 'store', NAME_PATTERN)
    const projectName = input.project === undefined ? undefined : requireName(input.project, 'project', NAME_PATTERN)
    const branchName = input.branch === undefined ? undefined : requireName(input.branch, 'branch', NAME_PATTERN)
    const from = input.from === undefined ? undefined : requireName(input.from, 'from', NAME_PATTERN)
    const at = input.at === undefined ? undefined : requireName(input.at, 'at', REF_PATTERN)
    if (projectName !== undefined) {
      if (input.folder === undefined || input.folder === '') invalid('导入项目需要 folder 的绝对路径')
      if (!isAbsolute(input.folder)) invalid('folder 必须是本机绝对路径')
      let isDirectory = false
      try {
        isDirectory = statSync(input.folder).isDirectory()
      } catch {
        isDirectory = false
      }
      if (!isDirectory) invalid('folder 不存在或不是目录')
    }
    const steps: Array<Record<string, unknown>> = []

    const homeGet = await this.run(['home', 'get'], { sessionId })
    if (!homeGet.ok) return withSteps(homeGet, steps)
    if (isRecord(homeGet.data) && homeGet.data.state !== 'ready') {
      const homeInit = await this.run(['home', 'init'], { sessionId })
      steps.push(stepRecord('home.init', homeInit))
      if (!homeInit.ok) return withSteps(homeInit, steps)
    } else {
      steps.push({ step: 'home.init', skipped: true, reason: 'already-initialized' })
    }

    const storeGet = await this.run(['store', 'get', store], { sessionId })
    if (storeGet.ok) {
      steps.push({ step: 'store.create', skipped: true, store })
    } else {
      const storeCreate = await this.run(['store', 'create', store], { sessionId })
      steps.push(stepRecord('store.create', storeCreate))
      if (!storeCreate.ok) return withSteps(storeCreate, steps)
    }

    let projectRef: string | undefined
    if (projectName !== undefined) {
      projectRef = `${store}/${projectName}`
      const projectGet = await this.run(['project', 'get', projectRef], { sessionId })
      if (projectGet.ok) {
        steps.push({ step: 'project.init', skipped: true, project: projectRef })
      } else {
        const folder = resolve(input.folder ?? '')
        const projectInit = await this.run(['project', 'init', projectRef, folder], {
          sessionId,
          timeoutMs: INIT_TIMEOUT_MS,
        })
        steps.push(stepRecord('project.init', projectInit))
        if (!projectInit.ok) return withSteps(projectInit, steps)
      }
    }

    if (branchName !== undefined) {
      if (projectRef === undefined) invalid('branch 需要同时提供 project 名称')
      const branchGet = await this.run(['branch', 'get', projectRef, branchName], { sessionId })
      if (branchGet.ok) {
        steps.push({ step: 'branch.fork', skipped: true, project: projectRef, branch: branchName })
      } else {
        const branchFork = await this.run(
          ['branch', 'fork', projectRef, branchName, ...(from === undefined ? [] : [from]), ...(at === undefined ? [] : ['--at', at])],
          { sessionId },
        )
        steps.push(stepRecord('branch.fork', branchFork))
        if (!branchFork.ok) return withSteps(branchFork, steps)
      }
    }

    const refreshed = await this.status({ doctor: input.doctor === true }, sessionId)
    return {
      ok: refreshed.ok,
      ...(refreshed.error === undefined ? {} : { error: refreshed.error }),
      data: {
        steps,
        ...(refreshed.data === undefined ? {} : { status: refreshed.data }),
      },
    }
  }

  /**
   * Fork, publish, list, or inspect branches of one project.
   * @param input - branch action request.
   * @param sessionId - calling session id.
   * @returns CLI result.
   */
  async branch(input: LayerFsBranchInput, sessionId: string): Promise<LayerFsResult> {
    const blocked = this.gate()
    if (blocked !== undefined) return blocked
    const project = requireName(input.project, 'project', PROJECT_PATTERN)
    const branch = input.branch === undefined ? undefined : requireName(input.branch, 'branch', NAME_PATTERN)
    const from = input.from === undefined ? undefined : requireName(input.from, 'from', NAME_PATTERN)
    const at = input.at === undefined ? undefined : requireName(input.at, 'at', REF_PATTERN)
    const expected = input.expected === undefined ? undefined : requireName(input.expected, 'expected', REF_PATTERN)
    switch (input.action) {
      case 'fork':
        return this.run(
          ['branch', 'fork', project, requireName(branch, 'branch', NAME_PATTERN), ...(from === undefined ? [] : [from]), ...(at === undefined ? [] : ['--at', at])],
          { sessionId },
        )
      case 'publish':
        return this.run(
          [
            'branch', 'publish', project, requireName(branch, 'branch', NAME_PATTERN),
            ...(at === undefined ? [] : ['--at', at]),
            ...(expected === undefined ? [] : ['--expected', expected]),
            ...(input.force === true ? ['--force'] : []),
          ],
          { sessionId },
        )
      case 'list':
        return this.run(['branch', 'list', project], { sessionId })
      case 'get':
        return this.run(['branch', 'get', project, requireName(branch, 'branch', NAME_PATTERN)], { sessionId })
      default:
        invalid(`未知的 branch action: ${String((input as { action?: unknown }).action)}`)
    }
  }

  /**
   * Write, read, or list history for one file on a branch. A write is one Commit attributed
   * to the calling agent session.
   * @param input - file action request.
   * @param sessionId - calling session id.
   * @returns CLI result.
   */
  async file(input: LayerFsFileInput, sessionId: string): Promise<LayerFsResult> {
    const blocked = this.gate()
    if (blocked !== undefined) return blocked
    const project = requireName(input.project, 'project', PROJECT_PATTERN)
    const branch = requireName(input.branch, 'branch', NAME_PATTERN)
    const path = requireProjectPath(input.path)
    const at = input.at === undefined ? undefined : requireName(input.at, 'at', REF_PATTERN)
    const expected = input.expected === undefined ? undefined : requireName(input.expected, 'expected', REF_PATTERN)
    const limit = optionalBoundedInteger(input.limit, 'limit', 1, 1000)
    switch (input.action) {
      case 'write': {
        if (typeof input.content !== 'string') invalid('file write 需要字符串 content')
        const bytes = Buffer.byteLength(input.content, 'utf8')
        if (bytes > MAX_FILE_BYTES) invalid(`content 超过 ${MAX_FILE_BYTES} 字节上限`)
        const message = cleanMessage(input.message)
        return this.run(
          [
            'file', 'write', project, branch, path,
            ...(input.create === true ? ['--create'] : []),
            ...(expected === undefined ? [] : ['--expected', expected]),
            ...(message === undefined ? [] : ['-m', message]),
          ],
          { sessionId, stdin: input.content },
        )
      }
      case 'read': {
        const line = optionalBoundedInteger(input.line, 'line', 1, 100_000_000)
        const offset = optionalBoundedInteger(input.offset, 'offset', 0, 1024 * 1024 * 1024)
        if (offset !== undefined && at === undefined) invalid('file read 使用 offset 时必须提供 at')
        return this.run(
          [
            'file', 'read', project, branch, path,
            ...(at === undefined ? [] : ['--at', at]),
            ...(line === undefined ? [] : ['--line', String(line)]),
            ...(limit === undefined ? [] : ['--limit', String(limit)]),
            ...(offset === undefined ? [] : ['--offset', String(offset)]),
          ],
          { sessionId },
        )
      }
      case 'history':
        return this.run(
          [
            'file', 'history', project, branch, path,
            ...(at === undefined ? [] : ['--at', at]),
            ...(limit === undefined ? [] : ['--limit', String(limit)]),
            ...(input.cursor === undefined ? [] : ['--cursor', requireName(input.cursor, 'cursor', REF_PATTERN)]),
          ],
          { sessionId },
        )
      default:
        invalid(`未知的 file action: ${String((input as { action?: unknown }).action)}`)
    }
  }

  /**
   * List commits, diff commits/branches, or inspect one commit.
   * @param input - history action request.
   * @param sessionId - calling session id.
   * @returns CLI result.
   */
  async history(input: LayerFsHistoryInput, sessionId: string): Promise<LayerFsResult> {
    const blocked = this.gate()
    if (blocked !== undefined) return blocked
    const project = requireName(input.project, 'project', PROJECT_PATTERN)
    const branch = input.branch === undefined ? undefined : requireName(input.branch, 'branch', NAME_PATTERN)
    const ref = input.ref === undefined ? undefined : requireName(input.ref, 'ref', REF_PATTERN)
    const from = input.from === undefined ? undefined : requireName(input.from, 'from', REF_PATTERN)
    const path = input.path === undefined ? undefined : requireProjectPath(input.path)
    const limit = optionalBoundedInteger(input.limit, 'limit', 1, 1000)
    const cursor = input.cursor === undefined ? undefined : requireName(input.cursor, 'cursor', REF_PATTERN)
    switch (input.action) {
      case 'commits':
        return this.run(
          [
            'commit', 'list', project, requireName(branch, 'branch', NAME_PATTERN),
            ...(ref === undefined ? [] : ['--at', ref]),
            ...(limit === undefined ? [] : ['--limit', String(limit)]),
            ...(cursor === undefined ? [] : ['--cursor', cursor]),
          ],
          { sessionId },
        )
      case 'diff':
        return this.run(
          [
            'commit', 'diff', project, requireName(ref, 'ref', REF_PATTERN),
            ...(from === undefined ? [] : ['--from', from]),
            ...(path === undefined ? [] : ['--path', path]),
            ...(limit === undefined ? [] : ['--limit', String(limit)]),
            ...(cursor === undefined ? [] : ['--cursor', cursor]),
            ...(input.patch === true ? ['--with', 'patch'] : []),
          ],
          { sessionId },
        )
      case 'get':
        return this.run(['commit', 'get', project, requireName(ref, 'ref', REF_PATTERN)], { sessionId })
      default:
        invalid(`未知的 history action: ${String((input as { action?: unknown }).action)}`)
    }
  }

  /**
   * Mount, execute in, inspect, commit, unmount, or list LayerFS workspaces/sandboxes.
   * @param input - workspace action request.
   * @param sessionId - calling session id.
   * @returns CLI result.
   */
  async workspace(input: LayerFsWorkspaceInput, sessionId: string): Promise<LayerFsResult> {
    const blocked = this.gate()
    if (blocked !== undefined) return blocked
    const workspace = input.workspace === undefined ? undefined : requireName(input.workspace, 'workspace', WORKSPACE_PATTERN)
    switch (input.action) {
      case 'mount': {
        const project = requireName(input.project, 'project', PROJECT_PATTERN)
        const branch = requireName(input.branch, 'branch', NAME_PATTERN)
        const sandbox = input.sandbox === undefined ? undefined : requireName(input.sandbox, 'sandbox', NAME_PATTERN)
        const name = input.name === undefined ? undefined : requireName(input.name, 'name', NAME_PATTERN)
        if (sandbox === undefined && input.host !== true) invalid('workspace mount 需要 sandbox 或 host:true')
        if (input.path !== undefined) {
          if (input.host !== true) invalid('--path 只能和 host:true 一起使用')
          if (!isAbsolute(input.path)) invalid('path 必须是绝对路径')
        }
        return this.run(
          [
            'workspace', 'mount', project, branch,
            ...(sandbox === undefined ? [] : ['--sandbox', sandbox]),
            ...(input.host === true ? ['--host'] : []),
            ...(name === undefined ? [] : ['--name', name]),
            ...(input.path === undefined ? [] : ['--path', input.path]),
          ],
          { sessionId },
        )
      }
      case 'exec': {
        const ws = requireName(workspace, 'workspace', WORKSPACE_PATTERN)
        if (typeof input.command !== 'string' || input.command.trim() === '') invalid('workspace exec 需要非空 command')
        if (input.command.includes('\0')) invalid('command 不能包含 NUL')
        if (Buffer.byteLength(input.command, 'utf8') > 16 * 1024) invalid('command 超过 16 KiB 上限')
        const cwd = optionalWorkspaceCwd(input.cwd)
        const envs: string[] = []
        for (const entry of input.env ?? []) {
          if (!ENV_ENTRY_PATTERN.test(entry) || entry.includes('\0') || entry.length > 4096) {
            invalid('env 必须是 KEY=VALUE 形式的环境变量')
          }
          envs.push(entry)
        }
        const timeoutMs = input.timeoutMs === undefined
          ? WORKSPACE_EXEC_TIMEOUT_MS
          : optionalBoundedInteger(input.timeoutMs, 'timeoutMs', 1000, MAX_WORKSPACE_EXEC_TIMEOUT_MS) ?? WORKSPACE_EXEC_TIMEOUT_MS
        return this.run(
          [
            'workspace', 'exec', ws, input.command,
            ...(cwd === undefined ? [] : ['--cwd', cwd]),
            ...envs.flatMap(entry => ['--env', entry]),
          ],
          { sessionId, timeoutMs },
        )
      }
      case 'status':
      case 'changes': {
        const ws = requireName(workspace, 'workspace', WORKSPACE_PATTERN)
        const path = input.path === undefined ? undefined : requireProjectPath(input.path)
        if (input.action === 'status') {
          return this.run(
            ['workspace', 'status', ws, ...(path === undefined ? [] : ['--path', path])],
            { sessionId },
          )
        }
        const limit = optionalBoundedInteger(input.limit, 'limit', 1, 1000)
        const cursor = input.cursor === undefined ? undefined : requireName(input.cursor, 'cursor', REF_PATTERN)
        return this.run(
          [
            'workspace', 'changes', ws,
            ...(path === undefined ? [] : ['--path', path]),
            ...(limit === undefined ? [] : ['--limit', String(limit)]),
            ...(cursor === undefined ? [] : ['--cursor', cursor]),
          ],
          { sessionId },
        )
      }
      case 'commit': {
        const ws = requireName(workspace, 'workspace', WORKSPACE_PATTERN)
        const message = cleanMessage(input.message)
        const expected = input.expected === undefined ? undefined : requireName(input.expected, 'expected', REF_PATTERN)
        return this.run(
          [
            'workspace', 'commit', ws,
            ...(message === undefined ? [] : ['-m', message]),
            ...(expected === undefined ? [] : ['--expected', expected]),
            ...(input.force === true ? ['--force'] : []),
          ],
          { sessionId },
        )
      }
      case 'unmount': {
        const ws = requireName(workspace, 'workspace', WORKSPACE_PATTERN)
        return this.run(
          [
            'workspace', 'unmount', ws,
            ...(input.discard === true ? ['--discard'] : []),
            ...(input.force === true ? ['--force'] : []),
          ],
          { sessionId },
        )
      }
      case 'list': {
        const project = input.project === undefined ? undefined : requireName(input.project, 'project', PROJECT_PATTERN)
        const sandbox = input.sandbox === undefined ? undefined : requireName(input.sandbox, 'sandbox', NAME_PATTERN)
        const limit = optionalBoundedInteger(input.limit, 'limit', 1, 1000)
        const cursor = input.cursor === undefined ? undefined : requireName(input.cursor, 'cursor', REF_PATTERN)
        return this.run(
          [
            'workspace', 'list',
            ...(sandbox === undefined ? [] : ['--sandbox', sandbox]),
            ...(project === undefined ? [] : ['--project', project]),
            ...(limit === undefined ? [] : ['--limit', String(limit)]),
            ...(cursor === undefined ? [] : ['--cursor', cursor]),
          ],
          { sessionId },
        )
      }
      default:
        invalid(`未知的 workspace action: ${String((input as { action?: unknown }).action)}`)
    }
  }

  /**
   * Persist or restore Agent state as files on a LayerFS branch, so each save is a
   * Commit attributed to the invoking agent.
   * @param input - checkpoint action request.
   * @param sessionId - calling session id.
   * @returns CLI result augmented with checkpoint paths and commit ids.
   */
  async checkpoint(input: LayerFsCheckpointInput, sessionId: string): Promise<LayerFsResult> {
    const blocked = this.gate()
    if (blocked !== undefined) return blocked
    const project = requireName(input.project, 'project', PROJECT_PATTERN)
    const branch = requireName(input.branch, 'branch', NAME_PATTERN)
    const agentId = requireName(input.agentId, 'agentId', NAME_PATTERN)
    const baseDir = `/.agentos/agents/${agentId}`
    const statePath = `${baseDir}/state.json`
    switch (input.action) {
      case 'save': {
        if (input.state === undefined) invalid('checkpoint save 需要 state')
        let serialized: string
        try {
          serialized = JSON.stringify(input.state, null, 2)
        } catch (error) {
          return {
            ok: false,
            error: {
              code: 'LAYERFS_STATE_UNSERIALIZABLE',
              message: error instanceof Error ? error.message : String(error),
            },
          }
        }
        const bytes = Buffer.byteLength(serialized, 'utf8')
        if (bytes > MAX_STATE_BYTES) invalid(`state 序列化后超过 ${MAX_STATE_BYTES} 字节上限`)
        const now = new Date().toISOString()
        const message = cleanMessage(input.message) ?? `checkpoint: save agent ${agentId} state at ${now}`
        const checkpointData: Record<string, unknown> = {}
        if (input.label !== undefined) {
          const label = requireName(input.label, 'label', NAME_PATTERN)
          const checkpointPath = `${baseDir}/checkpoints/${label}.json`
          const checkpointWrite = await this.run(
            ['file', 'write', project, branch, checkpointPath, '-m', `checkpoint: save agent ${agentId} label ${label}`],
            { sessionId, stdin: serialized },
          )
          if (!checkpointWrite.ok) return checkpointWrite
          checkpointData.checkpointPath = checkpointPath
          checkpointData.checkpointCommit = checkpointWrite.data?.commit
        }
        const stateWrite = await this.run(
          ['file', 'write', project, branch, statePath, '-m', message],
          { sessionId, stdin: serialized },
        )
        if (!stateWrite.ok) return stateWrite
        return {
          ok: true,
          ...(stateWrite.exitCode === undefined ? {} : { exitCode: stateWrite.exitCode }),
          ...(stateWrite.durationMs === undefined ? {} : { durationMs: stateWrite.durationMs }),
          data: {
            action: 'save',
            agentId,
            path: statePath,
            commit: stateWrite.data?.commit,
            bytes,
            ...checkpointData,
          },
        }
      }
      case 'restore': {
        const label = input.label === undefined ? undefined : requireName(input.label, 'label', NAME_PATTERN)
        const path = label === undefined ? statePath : `${baseDir}/checkpoints/${label}.json`
        const read = await this.run(['file', 'read', project, branch, path], { sessionId })
        if (!read.ok) return read
        const text = read.data?.text
        if (typeof text !== 'string') {
          return { ok: false, error: { code: 'LAYERFS_STATE_CORRUPT', message: `checkpoint ${path} 没有可读文本内容` } }
        }
        let state: unknown
        try {
          state = JSON.parse(text)
        } catch (error) {
          return {
            ok: false,
            error: {
              code: 'LAYERFS_STATE_CORRUPT',
              message: error instanceof Error ? error.message : String(error),
            },
          }
        }
        return {
          ok: true,
          ...(read.exitCode === undefined ? {} : { exitCode: read.exitCode }),
          data: {
            action: 'restore',
            agentId,
            path,
            commit: read.data?.commit ?? null,
            state,
          },
        }
      }
      case 'list': {
        const history = await this.run(['file', 'history', project, branch, statePath, '--limit', '50'], { sessionId })
        if (!history.ok) return history
        const checkpoints = await this.run(['file', 'list', project, branch, `${baseDir}/checkpoints`], { sessionId })
        const items = Array.isArray(history.data?.items) ? history.data.items : []
        const checkpointItems = Array.isArray(checkpoints.data?.items) ? checkpoints.data.items : []
        return {
          ok: true,
          data: {
            action: 'list',
            agentId,
            path: statePath,
            stateHistory: items,
            checkpoints: checkpoints.ok ? checkpointItems : [],
          },
        }
      }
      default:
        invalid(`未知的 checkpoint action: ${String((input as { action?: unknown }).action)}`)
    }
  }

  /**
   * Return a cached executable descriptor, resolving it on first use.
   * @returns binary descriptor, or undefined when no executable is available.
   */
  binary(): LayerFsBinary | undefined {
    if (this.binaryOverride !== undefined) return this.binaryOverride
    if (this.cachedBinary !== undefined) return this.cachedBinary
    const resolved = resolveLayerFsBinary({
      ...(this.binDir === undefined ? {} : { binDir: this.binDir }),
      ...(this.resourcesDir === undefined ? {} : { resourcesDir: this.resourcesDir }),
      env: this.env,
      cwd: this.cwd,
    })
    if (resolved !== undefined) this.cachedBinary = resolved
    return resolved
  }

  /**
   * Convert tool call arguments into one CLI invocation.
   * @param args - CLI arguments after the program name.
   * @param options - caller session, optional stdin content, and timeout.
   * @returns structured CLI result.
   */
  private async run(
    args: readonly string[],
    options: { readonly sessionId: string; readonly stdin?: string; readonly timeoutMs?: number },
  ): Promise<LayerFsResult> {
    const blocked = this.gate()
    if (blocked !== undefined) return blocked
    const binary = this.binary()
    if (binary === undefined) return missingBinaryResult()
    const sessionId = options.sessionId.trim() === '' ? FALLBACK_CALLER_SESSION : options.sessionId
    const runnerInput: LayerFsRunnerInput = {
      binPath: binary.path,
      args: [...args, '--json'],
      env: buildLayerFsEnvironment(this.env, {
        rootDir: this.rootDir,
        caller: normalizeLayerFsCaller(sessionId),
      }),
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    }
    try {
      return await this.runner(runnerInput)
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'LAYERFS_SPAWN_FAILED',
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }

  /**
   * Apply platform and feature-flag fail-closed gates.
   * @returns an error result when unavailable, otherwise undefined.
   */
  private gate(): LayerFsResult | undefined {
    if (!isLayerFsSupportedPlatform(this.platform)) {
      return {
        ok: false,
        error: {
          code: 'LAYERFS_MACOS_ONLY',
          message: `LayerFS 2.0 目前仅支持 macOS 与 Linux Beta，暂不支持 ${this.platform}`,
        },
      }
    }
    if (!this.enabled) {
      return {
        ok: false,
        error: { code: 'LAYERFS_DISABLED', message: 'LayerFS 2.0 已通过 featureLayerFs 关闭' },
      }
    }
    return undefined
  }
}

/**
 * Read Electron's resource directory when running inside a packaged desktop app.
 * @returns absolute resources path, or undefined outside Electron.
 */
function readResourcesPath(): string | undefined {
  const value = (process as NodeJS.Process & { readonly resourcesPath?: unknown }).resourcesPath
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Build the missing-binary error result.
 * @returns fail-closed error with remediation hint.
 */
function missingBinaryResult(): LayerFsResult {
  return {
    ok: false,
    error: {
      code: 'LAYERFS_BIN_MISSING',
      message: '未找到 LayerFS 2.0 可执行文件 layerfs；请设置 SCAFFOLD_LAYERFS_BIN_DIR 或使用包含 layerfs 资源的 macOS/Linux 安装包',
    },
  }
}

/**
 * Build a step trace entry from one CLI result.
 * @param step - step name.
 * @param result - CLI result.
 * @returns JSON-safe step record.
 */
function stepRecord(step: string, result: LayerFsResult): Record<string, unknown> {
  return {
    step,
    ok: result.ok,
    ...(result.data === undefined ? {} : { data: result.data }),
    ...(result.error === undefined ? {} : { error: result.error }),
  }
}

/**
 * Attach the partial step trace to a failed result.
 * @param result - failed CLI result.
 * @param steps - steps completed so far.
 * @returns failure result carrying both the original error and step trace.
 */
function withSteps(result: LayerFsResult, steps: Array<Record<string, unknown>>): LayerFsResult {
  return {
    ok: false,
    ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
    ...(result.durationMs === undefined ? {} : { durationMs: result.durationMs }),
    data: { ...(result.data ?? {}), steps },
    ...(result.stdout === undefined ? {} : { stdout: result.stdout }),
    ...(result.stderr === undefined ? {} : { stderr: result.stderr }),
    ...(result.error === undefined ? {} : { error: result.error }),
  }
}

/**
 * Default LayerFS root under the AgentOS data directory.
 * @param dataDir - AgentOS data directory.
 * @returns `<dataDir>/layerfs`.
 */
export function defaultLayerFsRoot(dataDir: string): string {
  return join(dataDir, 'layerfs')
}
