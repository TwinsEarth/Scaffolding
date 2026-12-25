import { AgentOsError, type AuditLedger } from '@deepseek-ai/dsh-agentos-core'
import type { LocalSandboxProvider } from './local-provider.ts'
import type { SandboxHandle, SandboxProvider, SandboxProvisionInput } from './types.ts'

/**
 * Provider routing preference for trusted tasks.
 */
export type SandboxRoutePreference = 'auto' | 'wengcheng' | 'process' | 'directory'

function hasSweepIdle(provider: SandboxProvider): provider is LocalSandboxProvider {
  return 'sweepIdle' in provider && typeof (provider as LocalSandboxProvider).sweepIdle === 'function'
}

/**
 * SandboxManagerOptions type contract.
 */
export interface SandboxManagerOptions {
  readonly process?: SandboxProvider
  readonly directory?: SandboxProvider
  readonly wengcheng?: SandboxProvider
  readonly container?: SandboxProvider
  readonly maxConcurrent?: number
  readonly audit?: AuditLedger
  readonly now?: () => number
}

/**
 * Top-level sandbox router enforcing:
 *
  * - Decision 5: external untrusted tasks run ONLY on a healthy container provider, otherwise hard-rejected with
  * `AGENTOS_CONTAINER_REQUIRED` (never fall back to process).
 * - Decision 2: aggressive tasks prefer Wengcheng avatars when healthy and connected.
 * - Global concurrency ceiling (max 4) and TTL idle archiving.
 * - Accurate isolation labels reflecting the provider that actually provisioned the lease.
 */
export class SandboxManager {
  /**
   * SandboxManager.processProvider contract.
   */
  readonly processProvider: SandboxProvider | undefined
  /**
   * SandboxManager.directoryProvider contract.
   */
  readonly directoryProvider: SandboxProvider | undefined
  /**
   * SandboxManager.wengchengProvider contract.
   */
  readonly wengchengProvider: SandboxProvider | undefined
  /**
   * SandboxManager.containerProvider contract.
   */
  readonly containerProvider: SandboxProvider | undefined
  private readonly maxConcurrent: number
  private readonly audit: AuditLedger | undefined
  private readonly now: () => number
  private readonly tracked = new Set<SandboxHandle>()

  /**
   * Construct a SandboxManager from optional providers.
   * @param options - provider instances and global limits.
   */
  constructor(options: SandboxManagerOptions) {
    this.processProvider = options.process
    this.directoryProvider = options.directory
    this.wengchengProvider = options.wengcheng
    this.containerProvider = options.container
    this.maxConcurrent = Math.max(1, Math.min(4, Math.floor(options.maxConcurrent ?? 4)))
    this.audit = options.audit
    this.now = options.now ?? (() => Date.now())
  }

  private allProviders(): SandboxProvider[] {
    return [this.processProvider, this.directoryProvider, this.wengchengProvider, this.containerProvider]
      .filter((p): p is SandboxProvider => p !== undefined)
  }

  /**
   * Count all non-terminal handles currently tracked by this manager.
   * @returns the sandbox manager.active count result.
   */
  activeCount(): number {
    let count = 0
    for (const handle of this.tracked) {
      if (handle.state !== 'archived' && handle.state !== 'expired' && handle.state !== 'promoted' && handle.state !== 'discarded' && handle.state !== 'failed') {
        count += 1
      }
    }
    return count
  }

  /**
   * Archive expired idle sandboxes across all sweep-capable providers and drop their tracked leases.
   * @returns number of leases archived during this sweep.
   */
  sweepIdle(): number {
    let archived = 0
    for (const provider of this.allProviders()) {
      if (hasSweepIdle(provider)) {
        archived += provider.sweepIdle(this.now()).length
      }
    }
    // Drop terminal tracked handles from the active set.
    for (const handle of [...this.tracked]) {
      if (handle.state === 'expired' || handle.state === 'archived' || handle.state === 'promoted' || handle.state === 'discarded' || handle.state === 'failed') {
        this.tracked.delete(handle)
      }
    }
    return archived
  }

  /**
   * Provision a sandbox with policy-compliant routing and global concurrency cap.
   * @param input - sandbox provisioning parameters.
   * @param preference - routing preference for trusted internal tasks (`auto`, `wengcheng`, `process`, `directory`).
   * @returns handle provisioned on the selected provider.
   */
  async provision(input: SandboxProvisionInput, preference: SandboxRoutePreference = 'auto'): Promise<SandboxHandle> {
    this.sweepIdle()
    if (this.activeCount() >= this.maxConcurrent) {
      throw new AgentOsError('AGENTOS_LOOP_LIMIT_EXCEEDED', `沙箱全局并发上限 ${String(this.maxConcurrent)} 已达`, {
        activeCount: this.activeCount(),
      })
    }

    // Decision 5: external untrusted tasks require healthy container isolation, always.
    if (input.externalUntrusted === true) {
      if (this.containerProvider !== undefined) {
        const containerHealth = await this.containerProvider.health()
        if (containerHealth.ok) {
          const handle = await this.containerProvider.provision({ ...input, isolation: 'container', externalUntrusted: true })
          this.tracked.add(handle)
          return handle
        }
      }
      throw new AgentOsError('AGENTOS_CONTAINER_REQUIRED', '外部不可信任务：无可用容器隔离，按默认策略拒绝执行（Decision 5 fail-closed）')
    }

    // Decision 2: prefer Wengcheng avatar for aggressive tasks (preference 'wengcheng').
    if (preference === 'wengcheng' && this.wengchengProvider !== undefined) {
      const wcHealth = await this.wengchengProvider.health()
      if (wcHealth.ok) {
        const handle = await this.wengchengProvider.provision(input)
        this.tracked.add(handle)
        return handle
      }
      this.audit?.append('sandbox.wengcheng-unavailable-fallback', { taskId: input.taskId, detail: wcHealth.detail ?? null }, 'sandbox', this.now())
    }

    if ((preference === 'auto' || preference === 'process' || preference === 'wengcheng') && this.processProvider !== undefined) {
      const ph = await this.processProvider.health()
      if (ph.ok) {
        const handle = await this.processProvider.provision({ ...input, isolation: 'process' })
        this.tracked.add(handle)
        return handle
      }
    }

    if (this.directoryProvider !== undefined) {
      const dh = await this.directoryProvider.health()
      if (dh.ok) {
        const handle = await this.directoryProvider.provision(input)
        this.tracked.add(handle)
        return handle
      }
    }

    throw new AgentOsError('AGENTOS_SANDBOX_UNAVAILABLE', '没有可用的沙箱 Provider')
  }

  /**
   * Resolve the provider owning a handle by `providerId`.
   * @param handle - handle value.
   * @returns the sandbox manager.provider for result.
   */
  providerFor(handle: SandboxHandle): SandboxProvider {
    const match = this.allProviders().find(provider => provider.providerId === handle.providerId)
    if (match === undefined) {
      throw new AgentOsError('AGENTOS_SANDBOX_NOT_FOUND', `找不到沙箱 Provider ${handle.providerId}`)
    }
    return match
  }
}
