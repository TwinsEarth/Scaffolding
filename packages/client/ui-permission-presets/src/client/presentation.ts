import { en, type PermissionAccessKey } from './locales.ts'

/** Machine value of the preset that requires an explicit GUI risk gate. */
export const FULL_ACCESS_PRESET = 'danger-full-access'

/** Machine value of the experimental current-session review preset. */
export const AUTO_REVIEW_PRESET = 'auto'

/** Locale dictionary key for a built-in permission preset label. */
export type PermissionPresetLabelKey =
  | 'preset.readOnly'
  | 'preset.workspaceWrite'
  | 'preset.fullAccess'

const PRESET_LABEL_KEYS = new Map<string, PermissionPresetLabelKey>([
  ['read-only', 'preset.readOnly'],
  ['workspace-write', 'preset.workspaceWrite'],
  [FULL_ACCESS_PRESET, 'preset.fullAccess'],
])

const DEFAULT_PRESET_LABELS: Record<PermissionPresetLabelKey, string> = {
  'preset.readOnly': en['preset.readOnly'],
  'preset.workspaceWrite': en['preset.workspaceWrite'],
  'preset.fullAccess': en['preset.fullAccess'],
}

/**
 * Convert conventional kebab-case preset names into user-facing title case.
 * @param name - host-supplied preset label or key.
 * @returns the title-cased conventional key, or a non-kebab label unchanged.
 */
export function displayPresetName(name: string): string {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) return name
  return name.split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
}

/**
 * Render a permission preset under its product label.
 * @param value - preset machine value.
 * @param name - host-supplied preset name.
 * @param t - optional locale dictionary lookup for built-in product labels.
 * @returns the built-in product label or the conventional display name.
 */
export function displayPermissionPreset(
  value: string,
  name: string,
  t?: (key: PermissionPresetLabelKey) => string,
): string {
  const key = PRESET_LABEL_KEYS.get(value)
  if (key !== undefined && (name === value || name === DEFAULT_PRESET_LABELS[key])) {
    return t?.(key) ?? DEFAULT_PRESET_LABELS[key]
  }
  return displayPresetName(name)
}

/** Machine value of the Agent Universe preset registered at runtime by the host. */
export const AGENT_UNIVERSE_PRESET = 'agent-universe'

/** Localized strings for a gated permission preset confirmation dialog. */
export interface PresetConfirmationCopy {
  /** Dialog title. */
  readonly title: string
  /** Risk explanation shown above the acknowledgement checkbox. */
  readonly description: string
  /** Checkbox label gating the primary button. */
  readonly acknowledgeLabel: string
  /** Cancel action label (cancelling writes no permission event). */
  readonly cancelLabel: string
  /** Confirm action label enabled only after acknowledgement. */
  readonly confirmLabel: string
}

/** Detailed outcome of one requested current-session preset switch. */
export interface PresetSwitchOutcome {
  /** Whether the switch settled as a success on the host. */
  readonly ok: boolean
  /** Machine failure code (`AGENTOS_*` or Remote failure code) when refused. */
  readonly code?: string
  /** Human-readable failure explanation from the host, or generic fallback. */
  readonly message?: string
}

interface PresetUiMeta {
  readonly labelKey?: PermissionAccessKey
  readonly badgeKey?: PermissionAccessKey
  readonly descriptionKey?: PermissionAccessKey
  readonly confirmation?: {
    readonly title: PermissionAccessKey
    readonly description: PermissionAccessKey
    readonly acknowledge: PermissionAccessKey
    readonly enable: PermissionAccessKey
  }
}

const PRESET_UI = new Map<string, PresetUiMeta>([
  [AUTO_REVIEW_PRESET, {
    labelKey: 'auto.label',
    badgeKey: 'auto.badge',
    descriptionKey: 'auto.description',
    confirmation: {
      title: 'auto.confirm.title',
      description: 'auto.confirm.description',
      acknowledge: 'auto.confirm.acknowledge',
      enable: 'auto.confirm.enable',
    },
  }],
  [AGENT_UNIVERSE_PRESET, {
    labelKey: 'universe.label',
    badgeKey: 'universe.badge',
    descriptionKey: 'universe.description',
    confirmation: {
      title: 'universe.confirm.title',
      description: 'universe.confirm.description',
      acknowledge: 'universe.confirm.acknowledge',
      enable: 'universe.confirm.enable',
    },
  }],
  [FULL_ACCESS_PRESET, {
    confirmation: {
      title: 'confirm.title',
      description: 'confirm.description',
      acknowledge: 'confirm.acknowledge',
      enable: 'confirm.enable',
    },
  }],
])

type AccessTranslate = (key: PermissionAccessKey) => string

/**
 * Whether a preset requires an explicit risk acknowledgement before switching.
 * @param value - preset machine value.
 * @returns true for full-access, auto-review, and agent-universe presets.
 */
export function requiresPresetConfirmation(value: string): boolean {
  return PRESET_UI.get(value)?.confirmation !== undefined
}

/**
 * Build the localized confirmation dialog copy for a gated preset.
 * @param value - preset machine value.
 * @param t - current-session permission dictionary lookup.
 * @returns confirmation strings, or `undefined` when the preset needs no gate.
 */
export function presetConfirmationCopy(value: string, t: AccessTranslate): PresetConfirmationCopy | undefined {
  const gate = PRESET_UI.get(value)?.confirmation
  if (gate === undefined) return undefined
  return {
    title: t(gate.title),
    description: t(gate.description),
    acknowledgeLabel: t(gate.acknowledge),
    cancelLabel: t('confirm.cancel'),
    confirmLabel: t(gate.enable),
  }
}

/**
 * Resolve the display label for a preset row on current-session pickers.
 * @param value - preset machine value.
 * @param name - host-supplied label or preset key.
 * @param t - current-session permission dictionary lookup.
 * @returns product-localized label for shipped rows, or the host label convention.
 */
export function displayPresetAccessLabel(value: string, name: string, t: AccessTranslate): string {
  const labelKey = PRESET_UI.get(value)?.labelKey
  if (labelKey !== undefined) return t(labelKey)
  return displayPermissionPreset(value, name, key => t(key))
}

/**
 * Resolve the badge text for a preset row (`EXP` for auto-review, `OS` for agent-universe).
 * @param value - preset machine value.
 * @param t - current-session permission dictionary lookup.
 * @returns badge text, or `undefined` when the preset has no badge.
 */
export function presetAccessBadge(value: string, t: AccessTranslate): string | undefined {
  const badgeKey = PRESET_UI.get(value)?.badgeKey
  if (badgeKey === undefined) return undefined
  return t(badgeKey)
}

/**
 * Resolve the row description, preferring product-localized copy for shipped modes.
 * @param value - preset machine value.
 * @param fallback - host-supplied description used when no localized copy exists.
 * @param t - current-session permission dictionary lookup.
 * @returns row description text or `undefined`.
 */
export function presetAccessDescription(
  value: string,
  fallback: string | undefined,
  t: AccessTranslate,
): string | undefined {
  const descriptionKey = PRESET_UI.get(value)?.descriptionKey
  if (descriptionKey !== undefined) return t(descriptionKey)
  return fallback
}

/**
 * Order current-session options with Agent Universe immediately after Auto review.
 * When Auto review is absent, Agent Universe sits at the end of the list; when
 * Agent Universe is absent, the host order is preserved unchanged.
 * @param options - options in host catalog order.
 * @returns a new ordered option array.
 */
export function orderCurrentSessionOptions<T extends { value: string }>(options: readonly T[]): T[] {
  const universe = options.filter(option => option.value === AGENT_UNIVERSE_PRESET)
  if (universe.length === 0) return [...options]
  const rest = options.filter(option => option.value !== AGENT_UNIVERSE_PRESET)
  const autoIndex = rest.findIndex(option => option.value === AUTO_REVIEW_PRESET)
  if (autoIndex === -1) return [...rest, ...universe]
  const insertAt = autoIndex + 1
  return [...rest.slice(0, insertAt), ...universe, ...rest.slice(insertAt)]
}
