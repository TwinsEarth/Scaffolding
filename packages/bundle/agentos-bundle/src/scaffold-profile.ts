/**
 * Re-exports the canonical Scaffold profile constants and helpers from
 * `@deepseek-ai/dsh-agentos-core` so the bundle package keeps its public API
 * while the AgentOS host can consume the same definitions without depending on
 * the bundle that mounts it.
 */

export {
  AGENTOS_BUNDLE_PACKAGE_NAME,
  AGENTOS_HOST_PLUGIN_PACKAGE_NAME,
  BASE_BUNDLE_PACKAGE_NAME,
  DESKTOP_HOST_PLUGIN_PACKAGE_NAME,
  FANG_PLUGIN_EXACT_VERSION,
  FANG_PLUGIN_PACKAGE_NAME,
  FORBIDDEN_SCAFFOLD_DEFAULT_BUNDLES,
  SCAFFOLD_ALLOWED_PROFILE_NAMES,
  SCAFFOLD_DEFAULT_PROFILE_BUNDLES,
  SCAFFOLD_DEFAULT_PROFILE_NAME,
  SCAFFOLD_DESKTOP_PROFILE_NAME,
  SCAFFOLD_PINNED_BUNDLES,
  SCAFFOLD_PINNED_BUNDLE_SPECS,
  UPSTREAM_PROFILE_TEMPLATE_NAMES,
  W2M_PLUGIN_EXACT_VERSION,
  W2M_PLUGIN_PACKAGE_NAME,
  isScaffoldProfileTarget,
  isUpstreamProfileTemplateName,
  withScaffoldAgentosBundle,
  withScaffoldDefaultBundles,
} from '@deepseek-ai/dsh-agentos-core'
