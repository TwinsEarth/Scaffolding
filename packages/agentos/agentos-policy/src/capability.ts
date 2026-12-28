import { AgentOsError } from '@deepseek-ai/dsh-agentos-core'

/**
 * Source classification of a registered capability (tool, plugin, skill, MCP, or W2M endpoint).
 */
export type CapabilityKind = 'builtin-tool' | 'plugin' | 'skill' | 'mcp' | 'w2m'

/**
 * Trust origin classification of a capability entry.
 */
export type CapabilityOrigin = 'builtin' | 'installed' | 'preapproved' | 'unknown'

/**
 * One entry in the capability catalog (design section 8.1).
 */
export interface CapabilityEntry {
  readonly id: string
  readonly kind: CapabilityKind
  readonly origin: CapabilityOrigin
  readonly enabled: boolean
  readonly description: string
}

/**
  * Capability catalog aggregating tools, plugins, skills, MCP servers, and W2M capabilities. Enforces Decision 7: only installed or
  * explicitly pre-approved capabilities may be auto-invoked; unknown-source plugins are never auto-installed.
 */
export class CapabilityCatalog {
  private readonly entries = new Map<string, CapabilityEntry>()

  /**
   * Register a capability entry.
   * @param entry - capability descriptor; `unknown` origin is recorded for visibility but blocked from auto-invocation.
   */
  register(entry: CapabilityEntry): void {
    this.entries.set(entry.id, { ...entry })
  }

  /**
   * Enable or disable an entry (e.g. user toggles a plugin or skill).
   * @param id - capability id.
   * @param enabled - new enabled flag.
   * @returns true when the entry exists.
   */
  setEnabled(id: string, enabled: boolean): boolean {
    const entry = this.entries.get(id)
    if (entry === undefined) return false
    this.entries.set(id, { ...entry, enabled })
    return true
  }

  /**
    * Check whether a capability may be automatically invoked. Always goes through host Tool Registry + PolicyGate afterwards; this
    * method only checks catalog trust and enablement.
   * @param id - capability or tool identifier.
   * @returns capability decision with machine reason code.
   */
  canAutoInvoke(id: string): { allowed: boolean; code: string; reason: string } {
    const entry = this.entries.get(id)
    if (entry === undefined) {
      return { allowed: false, code: 'AGENTOS_PLUGIN_UNKNOWN_SOURCE', reason: `能力 ${id} 不在已安装/预批准目录中，禁止自动调用` }
    }
    if (entry.origin === 'unknown') {
      return { allowed: false, code: 'AGENTOS_PLUGIN_UNKNOWN_SOURCE', reason: `能力 ${id} 来源未知，禁止自动调用` }
    }
    if (!entry.enabled) {
      return { allowed: false, code: 'AGENTOS_PLUGIN_NOT_ALLOWED', reason: `能力 ${id} 已被禁用或未预批准` }
    }
    return { allowed: true, code: 'OK', reason: '已安装或预批准能力，可自动调用（仍走 Tool Registry 与 PolicyGate）' }
  }

  /**
   * Hard guard against automatic installation of unknown plugins (Decision 7).
   * @param packageName - plugin package name proposed for auto-install.
   * @returns the capability catalog.assert never auto install result.
   * @throws `AgentOsError` with code `AGENTOS_PLUGIN_UNKNOWN_SOURCE` unconditionally.
   */
  assertNeverAutoInstall(packageName: string): never {
    throw new AgentOsError(
      'AGENTOS_PLUGIN_UNKNOWN_SOURCE',
      `禁止自动安装未知来源插件 "${packageName}"（Decision 7）：仅允许自动调用已安装或预批准插件。`,
    )
  }

  /**
   * List all registered capabilities (for discovery UI or capability overview).
   * @returns array of catalog entries in insertion order.
   */
  list(): CapabilityEntry[] {
    return [...this.entries.values()].map(entry => ({ ...entry }))
  }
}
