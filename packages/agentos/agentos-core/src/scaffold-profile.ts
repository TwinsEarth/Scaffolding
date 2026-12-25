/**
 * Canonical Scaffold profile constants and composition helpers for AgentOS
 * (Decision 8): exact external plugin pins, Scaffold-only profile target
 * allowlist, and upstream PROFILE_TEMPLATES independence.
 *
 * Kept in `@deepseek-ai/dsh-agentos-core` so both the AgentOS host and the
 * profile bundle can consume the same values without a package cycle.
 */

/**
 * Package name of this AgentOS profile bundle.
 */
export const AGENTOS_BUNDLE_PACKAGE_NAME = '@deepseek-ai/dsh-agentos-bundle' as const

/**
 * Package name of the AgentOS host plugin mounted by this bundle's patch.
 */
export const AGENTOS_HOST_PLUGIN_PACKAGE_NAME = '@deepseek-ai/dsh-agentos' as const

/**
 * Desktop host private bundle inserted before third-party bundles in Desktop profiles.
 */
export const DESKTOP_HOST_PLUGIN_PACKAGE_NAME = '@deepseek-ai/dsh-desktop-host' as const

/**
 * Shared base bundle package name.
 */
export const BASE_BUNDLE_PACKAGE_NAME = '@deepseek-ai/dsh-base' as const

/**
 * Pinned Wengcheng plugin package name (Decision 8).
 */
export const FANG_PLUGIN_PACKAGE_NAME = '@twinsearth/fang-dsh-plugin' as const

/**
 * Pinned Wengcheng plugin exact version (Decision 8).
 */
export const FANG_PLUGIN_EXACT_VERSION = '3.13.5' as const

/**
 * Pinned W2M joint-fleet plugin package name (Decision 8).
 */
export const W2M_PLUGIN_PACKAGE_NAME = '@twinsearth/w2m-dsh-plugin' as const

/**
 * Pinned W2M joint-fleet plugin exact version (Decision 8).
 */
export const W2M_PLUGIN_EXACT_VERSION = '3.10.1' as const

/**
 * Exact pinned external bundle versions installed into Scaffold profiles.
 */
export const SCAFFOLD_PINNED_BUNDLES: Readonly<Record<string, string>> = Object.freeze({
  [FANG_PLUGIN_PACKAGE_NAME]: FANG_PLUGIN_EXACT_VERSION,
  [W2M_PLUGIN_PACKAGE_NAME]: W2M_PLUGIN_EXACT_VERSION,
})

/**
 * Exact `package@version` specifiers for the two pinned external bundles.
 */
export const SCAFFOLD_PINNED_BUNDLE_SPECS: readonly string[] = Object.freeze([
  `${FANG_PLUGIN_PACKAGE_NAME}@${FANG_PLUGIN_EXACT_VERSION}`,
  `${W2M_PLUGIN_PACKAGE_NAME}@${W2M_PLUGIN_EXACT_VERSION}`,
])

/**
 * External plugin names that must never be added to Scaffold default bundles (Decision 8).
 */
export const FORBIDDEN_SCAFFOLD_DEFAULT_BUNDLES: readonly string[] = Object.freeze([
  '@twinsearth/timemachine-dsh-plugin',
  '@twinsearth/ai-prison-dsh-plugin',
  '@twinsearth/dsh-2xray',
  'dshmarket',
  '@twinsearth/dsh-im',
])

/**
 * Upstream `PROFILE_TEMPLATES` keys that must never receive the AgentOS bundle by default.
 */
export const UPSTREAM_PROFILE_TEMPLATE_NAMES: readonly string[] = Object.freeze([
  'acp',
  'web',
  'headless',
  'sdk',
  'sdk-preset',
  'sdk-minimal',
  'cua-mcp',
])

/**
 * Scaffold Desktop profile name inside `.Scaffold/profiles/desktop`.
 */
export const SCAFFOLD_DESKTOP_PROFILE_NAME = 'desktop' as const

/**
 * Explicit Scaffold default profile name.
 */
export const SCAFFOLD_DEFAULT_PROFILE_NAME = 'scaffold' as const

/**
 * Profile names allowed to receive the default AgentOS bundle (Decision 8).
 */
export const SCAFFOLD_ALLOWED_PROFILE_NAMES: readonly string[] = Object.freeze([
  SCAFFOLD_DESKTOP_PROFILE_NAME,
  SCAFFOLD_DEFAULT_PROFILE_NAME,
])

/**
 * Default bundle list for a brand-new Scaffold default profile.
 */
export const SCAFFOLD_DEFAULT_PROFILE_BUNDLES: readonly string[] = Object.freeze([
  BASE_BUNDLE_PACKAGE_NAME,
  AGENTOS_BUNDLE_PACKAGE_NAME,
])

/**
 * Test whether a profile name is an upstream `PROFILE_TEMPLATES` template name.
 * @param profileName - profile directory basename or profile identifier.
 * @returns true for `acp`, `web`, `headless`, `sdk`, `sdk-preset`, `sdk-minimal`, or `cua-mcp`.
 */
export function isUpstreamProfileTemplateName(profileName: string): boolean {
  return UPSTREAM_PROFILE_TEMPLATE_NAMES.includes(profileName)
}

/**
  * Test whether AgentOS bundle defaults may target this profile name. Only Scaffold Desktop (`desktop`) and the explicit Scaffold
  * default profile (`scaffold`) are allowed; every upstream template and arbitrary third-party profile name is rejected (Decision 8).
 * @param profileName - profile directory basename or profile identifier.
 * @returns true only for `'desktop'` or `'scaffold'`.
 */
export function isScaffoldProfileTarget(profileName: string): boolean {
  return SCAFFOLD_ALLOWED_PROFILE_NAMES.includes(profileName)
}

/**
  * Merge the AgentOS bundle into a Scaffold Desktop bundle list immediately after the Desktop private host bundle, preserving
  * existing bundle order and any third-party bundles while remaining idempotent.
 * @param bundles - existing profile bundle package names in layer order.
 * @returns a new bundle array with the AgentOS bundle present exactly once.
 */
export function withScaffoldAgentosBundle(bundles: readonly string[]): string[] {
  const without = bundles.filter(name => name !== AGENTOS_BUNDLE_PACKAGE_NAME)
  const hostIndex = without.lastIndexOf(DESKTOP_HOST_PLUGIN_PACKAGE_NAME)
  if (hostIndex < 0) {
    const webIndex = without.findLastIndex(name => name.startsWith('@deepseek-ai/dsh-web'))
    const at = webIndex >= 0 ? webIndex + 1 : without.length
    return [...without.slice(0, at), AGENTOS_BUNDLE_PACKAGE_NAME, ...without.slice(at)]
  }
  return [...without.slice(0, hostIndex + 1), AGENTOS_BUNDLE_PACKAGE_NAME, ...without.slice(hostIndex + 1)]
}

/**
 * Merge default AgentOS bundles into an existing Scaffold default profile's bundle list without removing bundles the user already added.
 * @param bundles - existing profile bundle package names in layer order.
 * @returns a new bundle array containing every default bundle exactly once.
 */
export function withScaffoldDefaultBundles(bundles: readonly string[]): string[] {
  const missing = SCAFFOLD_DEFAULT_PROFILE_BUNDLES.filter(name => !bundles.includes(name))
  return [...bundles, ...missing]
}
