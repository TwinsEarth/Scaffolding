/**
 * TeamAgent sandbox and workspace lifecycle: host Docker Socket driver, local
 * directory driver, workspace records, pause/resume/snapshot and conversation binding.
 *
 * @module @deepseek-ai/dsh-agentos-teamagent/sandbox
 */

import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import http from 'node:http'
import { AgentOsError, isAgentOsError, isRecord, type AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import { failTeam, requireText } from './errors.ts'
import { TeamStateFile } from './io.ts'

/** Default workspace container image used when callers omit an image. */
export const DEFAULT_TEAM_SANDBOX_IMAGE = 'node:22'

/** Lifecycle status of a team workspace. */
export type TeamWorkspaceStatus = 'provisioning' | 'ready' | 'paused' | 'failed' | 'archived'

/** Result of one command executed inside a workspace sandbox. */
export interface TeamSandboxExecResult {
  /** Process exit code. */
  readonly exitCode: number
  /** Captured standard output. */
  readonly stdout: string
  /** Captured standard error. */
  readonly stderr: string
  /** Whether the command exceeded its timeout. */
  readonly timedOut: boolean
}

/** Request to create a sandbox container/workspace bound to a real repository path. */
export interface TeamSandboxCreateSpec {
  /** Team workspace identifier. */
  readonly workspaceId: string
  /** Project identifier. */
  readonly projectId: string
  /** Container image or local template name. */
  readonly image: string
  /** Host repository path mounted into the sandbox. */
  readonly repoPath: string
  /** Mount path inside the sandbox. */
  readonly targetPath: string
  /** Optional read-only mount flag. */
  readonly readOnly?: boolean
  /** Optional environment variables (never secrets persisted in state). */
  readonly env?: Record<string, string>
  /** Optional container labels. */
  readonly labels?: Record<string, string>
}

/** Driver-created sandbox handle. */
export interface TeamSandboxHandle {
  /** Driver-specific sandbox identifier. */
  readonly sandboxId: string
  /** Driver identifier. */
  readonly driverId: string
  /** Optional container identifier. */
  readonly containerId?: string
}

/** Abstract sandbox driver contract used by TeamAgent workspaces. */
export interface TeamSandboxDriver {
  /** Stable driver identifier. */
  readonly id: string
  /** Probe whether the driver can provision sandboxes. */
  health(): Promise<{ ok: boolean; detail?: string }>
  /** Create a sandbox with a real repository mount. */
  create(spec: TeamSandboxCreateSpec): Promise<TeamSandboxHandle>
  /** Pause a running sandbox preserving its filesystem. */
  pause(sandboxId: string): Promise<void>
  /** Resume a paused sandbox. */
  resume(sandboxId: string): Promise<void>
  /** Remove a sandbox container or directory. */
  remove(sandboxId: string): Promise<void>
  /** Snapshot sandbox state for later resume or rollback. */
  snapshot?(sandboxId: string, label: string): Promise<{ snapshotRef: string }>
  /** Execute a command inside the sandbox. */
  exec?(sandboxId: string, command: string, timeoutMs?: number): Promise<TeamSandboxExecResult>
}

/** Persisted team workspace record. */
export interface TeamWorkspace {
  /** Workspace identifier. */
  readonly id: string
  /** Project identifier. */
  readonly projectId: string
  /** Display name. */
  readonly name: string
  /** Repository binding. */
  readonly repo?: {
    /** Repository URL. */
    readonly url?: string
    /** Branch, tag or commit ref. */
    readonly ref?: string
    /** Host repository path mounted into the sandbox. */
    readonly path: string
  }
  /** Driver identifier. */
  readonly driverId: string
  /** Current lifecycle status. */
  readonly status: TeamWorkspaceStatus
  /** Driver-specific sandbox identifier. */
  readonly sandboxId?: string
  /** Optional Docker container identifier. */
  readonly containerId?: string
  /** Latest snapshot reference. */
  readonly snapshotRef?: string
  /** Conversation bound one-to-one to this workspace. */
  readonly boundConversationId?: string
  /** Creation time. */
  readonly createdAt: string
  /** Last update time. */
  readonly updatedAt: string
}

/** Input to provision a team workspace. */
export interface TeamWorkspaceProvisionInput {
  /** Optional explicit workspace identifier; defaults to generated id. */
  readonly workspaceId?: string
  /** Project identifier. */
  readonly projectId: string
  /** Display name. */
  readonly name: string
  /** Container image override. */
  readonly image?: string
  /** Repository URL. */
  readonly repoUrl?: string
  /** Repository ref. */
  readonly repoRef?: string
  /** Host repository path mounted into the sandbox. */
  readonly repoPath: string
  /** Mount path inside the sandbox (defaults to `/workspace`). */
  readonly targetPath?: string
  /** Read-only mount flag. */
  readonly readOnly?: boolean
  /** Optional environment variables passed to the sandbox. */
  readonly env?: Record<string, string>
}

/** Docker Engine API response envelope. */
export interface DockerSocketResponse {
  /** HTTP status code. */
  readonly status: number
  /** Response body as UTF-8 text. */
  readonly body: string
}

/** Transport abstraction over the Docker Engine Unix socket. */
export interface DockerSocketTransport {
  /** Issue one HTTP request against the Docker socket. */
  request(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<DockerSocketResponse>
}

/** Native Node HTTP transport over an Unix socket path. */
export class HttpDockerSocketTransport implements DockerSocketTransport {
  /** Docker socket path, e.g. `/var/run/docker.sock`. */
  readonly socketPath: string

  /**
   * Create a transport bound to one Docker socket.
   * @param socketPath - Unix socket path.
   */
  constructor(socketPath: string) {
    this.socketPath = socketPath
  }

  /**
   * Issue one HTTP request over the Unix socket.
   * @param method - HTTP method.
   * @param path - API path including query string.
   * @param body - optional JSON body.
   * @param timeoutMs - optional request timeout.
   * @returns status code and UTF-8 body.
   */
  request(method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<DockerSocketResponse> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body)
      const request = http.request({
        socketPath: this.socketPath,
        path,
        method,
        headers: payload === undefined
          ? {}
          : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
        timeout: timeoutMs,
      }, (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => {
          resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
        })
      })
      request.on('timeout', () => {
        request.destroy(new AgentOsError('AGENTOS_TEAMAGENT_SANDBOX_FAILED', 'docker socket request timed out'))
      })
      request.on('error', (error) => {
        reject(error)
      })
      if (payload !== undefined) request.write(payload)
      request.end()
    })
  }
}

function parseJsonBody(body: string): unknown {
  try {
    return JSON.parse(body)
  } catch {
    return undefined
  }
}

function dockerError(message: string, detail: unknown): never {
  failTeam('AGENTOS_TEAMAGENT_SANDBOX_FAILED', message, { detail })
}

/**
 * Sandbox driver that provisions containers through the host Docker Socket.
 */
export class DockerSocketTeamSandboxDriver implements TeamSandboxDriver {
  /** Stable driver identifier. */
  readonly id = 'docker-socket'
  private readonly transport: DockerSocketTransport
  private readonly socketPath: string

  /**
   * Create a Docker Socket driver.
   * @param options - injectable transport and socket path for tests or custom hosts.
   */
  constructor(options: { readonly socketPath?: string; readonly transport?: DockerSocketTransport } = {}) {
    this.socketPath = options.socketPath ?? process.env['DOCKER_SOCKET'] ?? '/var/run/docker.sock'
    this.transport = options.transport ?? new HttpDockerSocketTransport(this.socketPath)
  }

  /**
   * Probe Docker Engine availability through `GET /version`.
   * @returns health result with detail on failure.
   */
  async health(): Promise<{ ok: boolean; detail: string }> {
    try {
      const response = await this.transport.request('GET', '/version')
      if (response.status !== 200) return { ok: false, detail: `docker /version returned ${response.status}` }
      return { ok: true, detail: `docker socket ${this.socketPath}` }
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * Create and start a container mounting the real repository path.
   * @param spec - workspace and repository mount specification.
   * @returns driver handle with container identifier.
   */
  async create(spec: TeamSandboxCreateSpec): Promise<TeamSandboxHandle> {
    const repoPath = requireText(spec.repoPath, 'sandbox.repoPath', 'AGENTOS_TEAMAGENT_SANDBOX_FAILED')
    const targetPath = requireText(spec.targetPath, 'sandbox.targetPath', 'AGENTOS_TEAMAGENT_SANDBOX_FAILED')
    const bindMode = spec.readOnly === true ? 'ro' : 'rw'
    const env = Object.entries(spec.env ?? {}).map(([key, value]) => `${key}=${value}`)
    const labels: Record<string, string> = {
      ...(spec.labels ?? {}),
      'teamagent.workspaceId': spec.workspaceId,
      'teamagent.projectId': spec.projectId,
    }
    const created = await this.call('POST', '/containers/create', {
      Image: spec.image,
      Cmd: ['sleep', 'infinity'],
      WorkingDir: targetPath,
      Env: env,
      Labels: labels,
      HostConfig: {
        Binds: [`${repoPath}:${targetPath}:${bindMode}`],
        AutoRemove: false,
      },
    }, '创建沙箱容器失败')
    if (!isRecord(created) || typeof created['Id'] !== 'string' || created['Id'].length === 0) {
      dockerError('Docker 创建容器响应缺少 Id', created)
    }
    const containerId = created['Id']
    try {
      await this.call('POST', `/containers/${containerId}/start`, undefined, '启动沙箱容器失败')
    } catch (error) {
      await this.remove(containerId).catch(() => undefined)
      throw error
    }
    return { sandboxId: `docker:${containerId}`, driverId: this.id, containerId }
  }

  /**
   * Pause a running container.
   * @param sandboxId - `docker:<containerId>` or raw container id.
   */
  async pause(sandboxId: string): Promise<void> {
    await this.call('POST', `/containers/${this.containerId(sandboxId)}/pause`, undefined, '暂停沙箱容器失败')
  }

  /**
   * Resume a paused container.
   * @param sandboxId - `docker:<containerId>` or raw container id.
   */
  async resume(sandboxId: string): Promise<void> {
    await this.call('POST', `/containers/${this.containerId(sandboxId)}/unpause`, undefined, '恢复沙箱容器失败')
  }

  /**
   * Force-remove a container.
   * @param sandboxId - `docker:<containerId>` or raw container id.
   */
  async remove(sandboxId: string): Promise<void> {
    await this.call('DELETE', `/containers/${this.containerId(sandboxId)}?force=true&v=1`, undefined, '删除沙箱容器失败')
  }

  /**
   * Commit a container snapshot through the Docker Engine API.
   * @param sandboxId - `docker:<containerId>` or raw container id.
   * @param label - human-readable snapshot label.
   * @returns snapshot reference.
   */
  async snapshot(sandboxId: string, label: string): Promise<{ snapshotRef: string }> {
    const id = this.containerId(sandboxId)
    const safeLabel = label.toLowerCase().replaceAll(/[^a-z0-9_.-]/gu, '-').slice(0, 48)
    const tag = `teamagent-snapshot:${safeLabel || 'latest'}`
    const created = await this.call('POST', `/commit?container=${encodeURIComponent(id)}&repo=${encodeURIComponent(tag)}`, {}, '提交沙箱快照失败')
    if (isRecord(created) && typeof created['Id'] === 'string') {
      return { snapshotRef: `docker:${created['Id']}` }
    }
    return { snapshotRef: `docker:${tag}` }
  }

  /**
   * Execute a shell command in a running container.
   * @param sandboxId - `docker:<containerId>` or raw container id.
   * @param command - shell command text.
   * @param timeoutMs - optional timeout applied to API requests.
   * @returns exit code and captured output.
   */
  async exec(sandboxId: string, command: string, timeoutMs = 30_000): Promise<TeamSandboxExecResult> {
    const id = this.containerId(sandboxId)
    const created = await this.call('POST', `/containers/${id}/exec`, {
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
      Cmd: ['sh', '-lc', command],
    }, '创建沙箱 exec 失败', timeoutMs)
    if (!isRecord(created) || typeof created['Id'] !== 'string') {
      dockerError('Docker exec 响应缺少 Id', created)
    }
    const execId = created['Id']
    let stdout = ''
    try {
      const started = await this.transport.request('POST', `/exec/${execId}/start`, { Detach: false, Tty: true }, timeoutMs)
      if (started.status >= 400) dockerError('启动沙箱 exec 失败', started.body)
      stdout = started.body
    } catch (error) {
      if (error instanceof Error && error.message.includes('timed out')) {
        return { exitCode: 124, stdout, stderr: 'command timed out', timedOut: true }
      }
      throw error
    }
    const inspected = await this.call('GET', `/exec/${execId}/json`, undefined, '读取沙箱 exec 状态失败', timeoutMs)
    const exitCode = isRecord(inspected) && typeof inspected['ExitCode'] === 'number' ? inspected['ExitCode'] : 1
    return { exitCode, stdout, stderr: '', timedOut: false }
  }

  private containerId(sandboxId: string): string {
    return sandboxId.startsWith('docker:') ? sandboxId.slice('docker:'.length) : sandboxId
  }

  private async call(method: string, path: string, body: unknown, message: string, timeoutMs?: number): Promise<unknown> {
    let response: DockerSocketResponse
    try {
      response = await this.transport.request(method, path, body, timeoutMs)
    } catch (error) {
      dockerError(message, error instanceof Error ? error.message : String(error))
    }
    if (response.status < 200 || response.status >= 300) {
      dockerError(message, { status: response.status, body: response.body.slice(0, 500) })
    }
    if (response.body.trim().length === 0) return undefined
    return parseJsonBody(response.body)
  }
}

const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu

/**
 * Validate a workspace identifier as one portable directory segment.
 * @param workspaceId - caller-supplied workspace identifier.
 * @returns the validated identifier.
 */
function assertSafeWorkspaceId(workspaceId: string): string {
  const id = requireText(workspaceId, 'workspace.workspaceId')
  if (id.length > 128 || id === '.' || id === '..' || id.trim() !== id
    || /[\\/\0:]/u.test(id) || WINDOWS_RESERVED_NAME.test(id)) {
    failTeam('AGENTOS_TEAMAGENT_INVALID', `工作区标识不合法：${workspaceId}`, { workspaceId })
  }
  return id
}

/**
 * Local directory sandbox driver for LoopForge Local and offline development.
 */
export class LocalDirectoryTeamSandboxDriver implements TeamSandboxDriver {
  /** Stable driver identifier. */
  readonly id = 'local-directory'
  private readonly rootDir: string

  /**
   * Create a local directory driver.
   * @param rootDir - root directory under which workspace folders are created.
   */
  constructor(rootDir: string) {
    this.rootDir = rootDir
  }

  /**
   * Resolve one workspace directory and reject traversal, symlink escape and non-directory targets.
   * @param workspaceId - workspace identifier.
   * @param mode - whether the directory is created or must already exist.
   * @returns canonical absolute directory path inside the sandbox root.
   */
  private workspaceDir(workspaceId: string, mode: 'create' | 'existing'): string {
    const id = assertSafeWorkspaceId(workspaceId)
    const root = resolve(this.rootDir)
    if (mode === 'create') mkdirSync(root, { recursive: true })
    if (!existsSync(root)) {
      failTeam('AGENTOS_TEAMAGENT_SANDBOX_FAILED', `沙箱根目录不存在：${root}`, { workspaceId: id })
    }
    const rootReal = realpathSync(root)
    const candidate = resolve(rootReal, id)
    if (dirname(candidate) !== rootReal) {
      failTeam('AGENTOS_TEAMAGENT_SANDBOX_FAILED', `工作区路径越界：${workspaceId}`, { workspaceId: id })
    }
    let exists = false
    try {
      const stat = lstatSync(candidate)
      exists = true
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        failTeam('AGENTOS_TEAMAGENT_SANDBOX_FAILED', `工作区路径必须是真实目录：${workspaceId}`, { workspaceId: id })
      }
    } catch (error) {
      if (isAgentOsError(error)) throw error
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') {
        failTeam('AGENTOS_TEAMAGENT_SANDBOX_FAILED', `无法检查工作区路径：${workspaceId}`, {
          workspaceId: id,
          detail: error instanceof Error ? error.message : String(error),
        })
      }
    }
    if (mode === 'create' && !exists) mkdirSync(candidate)
    if (mode === 'existing' && !exists) {
      failTeam('AGENTOS_TEAMAGENT_SANDBOX_FAILED', `工作区目录不存在：${workspaceId}`, { workspaceId: id })
    }
    const real = realpathSync(candidate)
    const rel = relative(rootReal, real)
    if (rel === '' || rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(rel)) {
      failTeam('AGENTOS_TEAMAGENT_SANDBOX_FAILED', `工作区路径越界：${workspaceId}`, { workspaceId: id })
    }
    return real
  }

  /**
   * Local directories are always available when the root can be created.
   * @returns healthy result.
   */
  health(): Promise<{ ok: boolean; detail: string }> {
    mkdirSync(this.rootDir, { recursive: true })
    return Promise.resolve({ ok: true, detail: this.rootDir })
  }

  /**
   * Create a workspace directory and metadata marker.
   * @param spec - workspace and repository mount specification.
   * @returns local handle.
   */
  create(spec: TeamSandboxCreateSpec): Promise<TeamSandboxHandle> {
    const dir = this.workspaceDir(spec.workspaceId, 'create')
    writeFileSync(join(dir, '.teamagent-workspace.json'), `${JSON.stringify({
      workspaceId: spec.workspaceId,
      projectId: spec.projectId,
      repoPath: spec.repoPath,
      targetPath: spec.targetPath,
      readOnly: spec.readOnly ?? false,
      createdAt: new Date().toISOString(),
    }, null, 2)}\n`, 'utf8')
    return Promise.resolve({ sandboxId: `local:${spec.workspaceId}`, driverId: this.id })
  }

  /**
   * Local directory pause is a metadata-only operation.
   * @param sandboxId - local sandbox id.
   */
  pause(sandboxId: string): Promise<void> {
    void sandboxId
    return Promise.resolve()
  }

  /**
   * Local directory resume is a metadata-only operation.
   * @param sandboxId - local sandbox id.
   */
  resume(sandboxId: string): Promise<void> {
    void sandboxId
    return Promise.resolve()
  }

  /**
   * Remove the local workspace directory.
   * @param sandboxId - `local:<workspaceId>`.
   */
  remove(sandboxId: string): Promise<void> {
    const workspaceId = sandboxId.startsWith('local:') ? sandboxId.slice('local:'.length) : sandboxId
    const dir = this.workspaceDir(workspaceId, 'existing')
    rmSync(dir, { recursive: true, force: true })
    return Promise.resolve()
  }

  /**
   * Write a snapshot marker under the workspace directory.
   * @param sandboxId - `local:<workspaceId>`.
   * @param label - snapshot label.
   * @returns snapshot reference.
   */
  snapshot(sandboxId: string, label: string): Promise<{ snapshotRef: string }> {
    const workspaceId = sandboxId.startsWith('local:') ? sandboxId.slice('local:'.length) : sandboxId
    const dir = this.workspaceDir(workspaceId, 'create')
    const safeLabel = label.replaceAll(/[^a-zA-Z0-9_.-]/gu, '-').slice(0, 48) || 'snapshot'
    const ref = `local:${workspaceId}:${safeLabel}`
    writeFileSync(join(dir, `.snapshot-${safeLabel}.json`), `${JSON.stringify({ ref, label, createdAt: new Date().toISOString() })}\n`, 'utf8')
    return Promise.resolve({ snapshotRef: ref })
  }

  /**
   * Execute a command directly on the host in the workspace directory.
   * @param sandboxId - `local:<workspaceId>`.
   * @param command - shell command text.
   * @param timeoutMs - optional timeout.
   * @returns command result.
   */
  async exec(sandboxId: string, command: string, timeoutMs = 30_000): Promise<TeamSandboxExecResult> {
    const workspaceId = sandboxId.startsWith('local:') ? sandboxId.slice('local:'.length) : sandboxId
    const { spawn } = await import('node:child_process')
    const cwd = this.workspaceDir(workspaceId, 'existing')
    return new Promise((resolve) => {
      const child = process.platform === 'win32'
        ? spawn(process.env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', command], { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
        : spawn('sh', ['-lc', command], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGKILL')
      }, timeoutMs)
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
      })
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      child.on('error', (error) => {
        clearTimeout(timer)
        resolve({ exitCode: 127, stdout, stderr: `${stderr}${error.message}`, timedOut })
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve({ exitCode: code ?? 1, stdout, stderr, timedOut })
      })
    })
  }
}

/**
 * Manages team workspaces, container lifecycles, snapshots and conversation bindings.
 */
export class TeamSandboxManager {
  private readonly state: TeamStateFile<{ items: TeamWorkspace[] }>
  private readonly driver: TeamSandboxDriver
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number
  private items: TeamWorkspace[]

  /**
   * Open the workspace manager.
   * @param filePath - JSON state file path.
   * @param driver - sandbox driver; defaults to the host Docker Socket driver.
   * @param audit - optional shared host audit ledger.
   * @param now - injectable clock returning epoch milliseconds.
   */
  constructor(
    filePath: string,
    driver: TeamSandboxDriver = new DockerSocketTeamSandboxDriver(),
    audit?: AuditLedger,
    now: () => number = Date.now,
  ) {
    this.state = new TeamStateFile(filePath, 'teamagent.workspaces', () => ({ items: [] }))
    this.driver = driver
    this.audit = audit
    this.now = now
    const loaded = this.state.load()
    this.items = Array.isArray(loaded.items) ? loaded.items : []
  }

  /**
   * List all workspace records.
   * @returns workspace snapshots.
   */
  list(): readonly TeamWorkspace[] {
    return [...this.items]
  }

  /**
   * Get a workspace by identifier.
   * @param workspaceId - workspace identifier.
   * @returns workspace record.
   */
  get(workspaceId: string): TeamWorkspace {
    const found = this.items.find(item => item.id === workspaceId)
    if (found === undefined) failTeam('AGENTOS_TEAMAGENT_NOT_FOUND', `工作区不存在：${workspaceId}`, { workspaceId })
    return found
  }

  /**
   * Get the workspace currently bound to a conversation.
   * @param conversationId - conversation identifier.
   * @returns bound workspace or undefined.
   */
  getByConversation(conversationId: string): TeamWorkspace | undefined {
    return this.items.find(item => item.boundConversationId === conversationId)
  }

  /**
   * Provision a sandbox workspace mounting a real repository path.
   * @param input - workspace provisioning input.
   * @returns ready workspace record.
   */
  async provision(input: TeamWorkspaceProvisionInput): Promise<TeamWorkspace> {
    const projectId = requireText(input.projectId, 'workspace.projectId')
    const name = requireText(input.name, 'workspace.name')
    const repoPath = requireText(input.repoPath, 'workspace.repoPath')
    const workspaceId = assertSafeWorkspaceId(input.workspaceId ?? `ws_${randomUUID()}`)
    if (this.items.some(item => item.id === workspaceId)) {
      failTeam('AGENTOS_TEAMAGENT_INVALID', `工作区标识已存在：${workspaceId}`, { workspaceId })
    }
    const stamp = new Date(this.now()).toISOString()
    const base: TeamWorkspace = {
      id: workspaceId,
      projectId,
      name,
      repo: {
        ...(input.repoUrl !== undefined ? { url: input.repoUrl } : {}),
        ...(input.repoRef !== undefined ? { ref: input.repoRef } : {}),
        path: repoPath,
      },
      driverId: this.driver.id,
      status: 'provisioning',
      createdAt: stamp,
      updatedAt: stamp,
    }
    this.items.push(base)
    this.persist()
    try {
      const handle = await this.driver.create({
        workspaceId,
        projectId,
        image: input.image ?? DEFAULT_TEAM_SANDBOX_IMAGE,
        repoPath,
        targetPath: input.targetPath ?? '/workspace',
        ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
        ...(input.env !== undefined ? { env: input.env } : {}),
      })
      const ready: TeamWorkspace = {
        ...base,
        status: 'ready',
        sandboxId: handle.sandboxId,
        ...(handle.containerId !== undefined ? { containerId: handle.containerId } : {}),
        updatedAt: new Date(this.now()).toISOString(),
      }
      this.replace(ready)
      this.persist()
      this.audit?.append('teamagent.workspace.provision', { workspaceId, driverId: this.driver.id, projectId }, 'system')
      return ready
    } catch (error) {
      const failed: TeamWorkspace = { ...base, status: 'failed', updatedAt: new Date(this.now()).toISOString() }
      this.replace(failed)
      this.persist()
      this.audit?.append('teamagent.workspace.failed', { workspaceId, driverId: this.driver.id }, 'system')
      if (isAgentOsError(error)) throw error
      failTeam('AGENTOS_TEAMAGENT_SANDBOX_FAILED', `工作区沙箱创建失败：${workspaceId}`, {
        detail: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /**
   * Pause a ready workspace sandbox.
   * @param workspaceId - workspace identifier.
   * @returns paused workspace.
   */
  async pause(workspaceId: string): Promise<TeamWorkspace> {
    const workspace = this.requireStatus(workspaceId, 'ready')
    await this.driver.pause(this.sandboxIdOf(workspace))
    return this.updateStatus(workspace, 'paused', 'teamagent.workspace.pause')
  }

  /**
   * Resume a paused workspace sandbox.
   * @param workspaceId - workspace identifier.
   * @returns ready workspace.
   */
  async resume(workspaceId: string): Promise<TeamWorkspace> {
    const workspace = this.requireStatus(workspaceId, 'paused')
    await this.driver.resume(this.sandboxIdOf(workspace))
    return this.updateStatus(workspace, 'ready', 'teamagent.workspace.resume')
  }

  /**
   * Snapshot a ready or paused workspace.
   * @param workspaceId - workspace identifier.
   * @param label - snapshot label.
   * @returns workspace with updated snapshot reference.
   */
  async snapshot(workspaceId: string, label: string): Promise<TeamWorkspace> {
    const workspace = this.get(workspaceId)
    if (workspace.status !== 'ready' && workspace.status !== 'paused') {
      failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', `工作区当前状态不可快照：${workspace.status}`, { workspaceId })
    }
    if (this.driver.snapshot === undefined) {
      failTeam('AGENTOS_TEAMAGENT_SANDBOX_FAILED', `沙箱驱动不支持快照：${this.driver.id}`, { workspaceId })
    }
    const snapshot = await this.driver.snapshot(this.sandboxIdOf(workspace), requireText(label, 'snapshot.label'))
    const next: TeamWorkspace = { ...workspace, snapshotRef: snapshot.snapshotRef, updatedAt: new Date(this.now()).toISOString() }
    this.replace(next)
    this.persist()
    this.audit?.append('teamagent.workspace.snapshot', { workspaceId, snapshotRef: snapshot.snapshotRef }, 'system')
    return next
  }

  /**
   * Archive a workspace and remove its sandbox.
   * @param workspaceId - workspace identifier.
   * @returns archived workspace.
   */
  async archive(workspaceId: string): Promise<TeamWorkspace> {
    const workspace = this.get(workspaceId)
    if (workspace.status === 'archived') return workspace
    if (workspace.sandboxId !== undefined) {
      await this.driver.remove(workspace.sandboxId)
    }
    return this.updateStatus(workspace, 'archived', 'teamagent.workspace.archive')
  }

  /**
   * Bind a workspace to exactly one conversation (one-to-one active binding).
   * @param workspaceId - workspace identifier.
   * @param conversationId - conversation identifier.
   * @returns updated workspace.
   */
  bindConversation(workspaceId: string, conversationId: string): TeamWorkspace {
    const workspace = this.get(workspaceId)
    const conversation = requireText(conversationId, 'workspace.conversationId')
    if (workspace.status !== 'ready' && workspace.status !== 'paused') {
      failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', `工作区当前状态不可绑定会话：${workspace.status}`, { workspaceId })
    }
    if (workspace.boundConversationId !== undefined && workspace.boundConversationId !== conversation) {
      failTeam('AGENTOS_TEAMAGENT_SCOPE_DENIED', `工作区已绑定其他会话：${workspaceId}`, { workspaceId })
    }
    const conflict = this.items.find(item => item.boundConversationId === conversation && item.id !== workspaceId)
    if (conflict !== undefined) {
      failTeam('AGENTOS_TEAMAGENT_SCOPE_DENIED', `会话已绑定其他工作区：${conversation}`, { conversationId: conversation, workspaceId: conflict.id })
    }
    const next: TeamWorkspace = { ...workspace, boundConversationId: conversation, updatedAt: new Date(this.now()).toISOString() }
    this.replace(next)
    this.persist()
    this.audit?.append('teamagent.workspace.bind', { workspaceId, conversationId: conversation }, 'system')
    return next
  }

  /**
   * Release the conversation binding from a workspace.
   * @param workspaceId - workspace identifier.
   * @returns updated workspace.
   */
  unbindConversation(workspaceId: string): TeamWorkspace {
    const workspace = this.get(workspaceId)
    const next: TeamWorkspace = { ...workspace, updatedAt: new Date(this.now()).toISOString() }
    const cleaned: TeamWorkspace = {
      id: next.id,
      projectId: next.projectId,
      name: next.name,
      ...(next.repo !== undefined ? { repo: next.repo } : {}),
      driverId: next.driverId,
      status: next.status,
      ...(next.sandboxId !== undefined ? { sandboxId: next.sandboxId } : {}),
      ...(next.containerId !== undefined ? { containerId: next.containerId } : {}),
      ...(next.snapshotRef !== undefined ? { snapshotRef: next.snapshotRef } : {}),
      createdAt: next.createdAt,
      updatedAt: next.updatedAt,
    }
    this.replace(cleaned)
    this.persist()
    this.audit?.append('teamagent.workspace.unbind', { workspaceId }, 'system')
    return cleaned
  }

  /**
   * Execute a command in a ready or paused workspace sandbox when the driver supports it.
   * @param workspaceId - workspace identifier.
   * @param command - command text.
   * @param timeoutMs - optional timeout.
   * @returns command result.
   */
  async exec(workspaceId: string, command: string, timeoutMs?: number): Promise<TeamSandboxExecResult> {
    const workspace = this.get(workspaceId)
    if (workspace.status !== 'ready' && workspace.status !== 'paused') {
      failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', `工作区当前状态不可执行命令：${workspace.status}`, { workspaceId })
    }
    if (this.driver.exec === undefined) {
      failTeam('AGENTOS_TEAMAGENT_SANDBOX_FAILED', `沙箱驱动不支持命令执行：${this.driver.id}`, { workspaceId })
    }
    return this.driver.exec(this.sandboxIdOf(workspace), requireText(command, 'workspace.command'), timeoutMs)
  }

  /**
   * Return the active sandbox driver identifier.
   * @returns driver identifier.
   */
  driverId(): string {
    return this.driver.id
  }

  private sandboxIdOf(workspace: TeamWorkspace): string {
    if (workspace.sandboxId === undefined) {
      failTeam('AGENTOS_TEAMAGENT_SANDBOX_FAILED', `工作区缺少沙箱句柄：${workspace.id}`, { workspaceId: workspace.id })
    }
    return workspace.sandboxId
  }

  private requireStatus(workspaceId: string, status: TeamWorkspaceStatus): TeamWorkspace {
    const workspace = this.get(workspaceId)
    if (workspace.status !== status) {
      failTeam('AGENTOS_TEAMAGENT_RUN_STATE_INVALID', `工作区状态必须为 ${status}，实际为 ${workspace.status}`, { workspaceId })
    }
    return workspace
  }

  private updateStatus(workspace: TeamWorkspace, status: TeamWorkspaceStatus, eventKind: string): TeamWorkspace {
    const next: TeamWorkspace = { ...workspace, status, updatedAt: new Date(this.now()).toISOString() }
    this.replace(next)
    this.persist()
    this.audit?.append(eventKind, { workspaceId: workspace.id, status }, 'system')
    return next
  }

  private replace(next: TeamWorkspace): void {
    this.items = this.items.map(item => (item.id === next.id ? next : item))
  }

  private persist(): void {
    this.state.save({ items: this.items })
  }
}
