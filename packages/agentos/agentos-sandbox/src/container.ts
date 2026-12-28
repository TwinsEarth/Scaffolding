import { AgentOsError } from '@deepseek-ai/dsh-agentos-core'
import {
  ISOLATION_LABELS,
  type LocalSandboxProviderOptions,
  type SandboxArchiveResult,
  type SandboxExecResult,
  type SandboxHandle,
  type SandboxProvisionInput,
} from './types.ts'
import { LocalSandboxProvider } from './local-provider.ts'

/**
  * Container runtime adapter (e.g. Docker/Podman CLI wrapper supplied by host or deployment). Injected explicitly so tests never
  * invoke system docker directly.
 */
export interface ContainerRuntimeAdapter {
  /** Probe container daemon availability. */
  isAvailable(): Promise<boolean>
  /** Create and start a container, returning its container id. */
  createContainer(input: { image: string; name: string; networkPolicy: string; memoryMb?: number }): Promise<string>
  /** Execute a command inside the container. */
  execInContainer(
    containerId: string,
    command: string,
    timeoutMs: number
  ): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>
  /** Remove/stop the container when archiving or releasing. */
  removeContainer(containerId: string): Promise<void>
}

/**
  * Container-backed sandbox provider (label `容器沙箱（container）`). Local mirror handles snapshot/promote bookkeeping while command
  * execution runs in the injected container runtime. Without a healthy runtime, `health()` is false and external untrusted tasks fail
  * closed (Decision 5).
 */
export class ContainerSandboxProvider extends LocalSandboxProvider {
  private readonly runtime: ContainerRuntimeAdapter | undefined
  private readonly containerIds = new Map<string, string>()
  private readonly nowMs: () => number

  /**
   * Construct a container sandbox provider.
   * @param runtime - optional injected container runtime adapter.
   * @param options - local mirror workspace paths and audit/limits.
   */
  constructor(runtime: ContainerRuntimeAdapter | undefined, options: LocalSandboxProviderOptions) {
    super('container', { ...options, providerId: options.providerId ?? 'container-runtime' })
    this.runtime = runtime
    this.nowMs = options.now ?? (() => Date.now())
  }

  /**
   * Probe container runtime availability.
   * @returns health status; `{ ok: false }` when no runtime is configured or reachable.
   */
  override async health(): Promise<{ ok: boolean; detail?: string }> {
    if (this.runtime === undefined) {
      return { ok: false, detail: '未配置容器运行时（Docker/Podman adapter 缺失）' }
    }
    try {
      const ok = await this.runtime.isAvailable()
      return { ok, detail: ok ? '容器运行时可用' : '容器运行时报不可用' }
    } catch (error) {
      return { ok: false, detail: `容器运行时探测异常：${String(error)}` }
    }
  }

  /**
   * Provision a container-isolated sandbox. Refuses when runtime is unavailable.
   * @param input - must specify `isolation: 'container'`.
   * @returns sandbox handle labeled `容器沙箱（container）`.
   */
  override async provision(input: SandboxProvisionInput): Promise<SandboxHandle> {
    const h = await this.health()
    if (!h.ok || this.runtime === undefined) {
      throw new AgentOsError('AGENTOS_SANDBOX_UNAVAILABLE', `容器运行时不可用：${h.detail ?? 'unknown'}`)
    }
    const handle = await super.provision(input)
    const containerId = await this.runtime.createContainer({
      image: input.baseTemplate,
      name: handle.sandboxId,
      networkPolicy: input.networkPolicy,
    })
    this.containerIds.set(handle.sandboxId, containerId)
    return handle
  }

  /**
   * Execute a command inside the container (not on the host shell).
   * @param handle - container sandbox handle.
   * @param command - shell command inside container.
   * @param opts - optional timeout in ms.
   * @returns command result with exact container label.
   */
  override async exec(handle: SandboxHandle, command: string, opts?: { cwd?: string; timeoutMs?: number }): Promise<SandboxExecResult> {
    const containerId = this.containerIds.get(handle.sandboxId)
    if (containerId === undefined || this.runtime === undefined) {
      throw new AgentOsError('AGENTOS_SANDBOX_NOT_FOUND', '容器实例不存在或运行时已断开')
    }
    const startMs = this.nowMs()
    const result = await this.runtime.execInContainer(containerId, command, opts?.timeoutMs ?? 30_000)
    handle.lastActiveMs = this.nowMs()
    handle.state = 'running'
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
      isolationLabel: ISOLATION_LABELS.container,
      durationMs: this.nowMs() - startMs,
    }
  }

  /**
   * Archive the sandbox mirror and remove its container instance via runtime.
   * @param handle - sandbox handle.
   * @param reason - archive reason.
   * @returns archive summary.
   */
  override async archive(handle: SandboxHandle, reason: string): Promise<SandboxArchiveResult> {
    const containerId = this.containerIds.get(handle.sandboxId)
    if (containerId !== undefined && this.runtime !== undefined) {
      try {
        await this.runtime.removeContainer(containerId)
      } catch (_removeError) {
        // Container teardown failures must not block evidence archiving.
      }
      this.containerIds.delete(handle.sandboxId)
    }
    const base = await super.archive(handle, reason)
    return base
  }
}
