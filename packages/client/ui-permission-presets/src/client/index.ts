/**
 * Permission preset plugin, browser half — a popupSelect DECORATION hung on
 * the host `/permission` command: one flat list of presets, current value
 * marked active, a pick executes the switch. One process catalog directory is
 * shared with the composer slot; Session projection carries current value
 * only. The decoration owns only the
 * bare invocation; the host command keeps its catalog row, the argued path
 * (`/permission <preset>` still switches directly), and the lifecycle
 * logging. Options read the process catalog and the active mark reads the
 * session's `permissions` projection; a
 * pick submits the `/permission <preset>` command line, so both surfaces
 * write through one path and the pushed projection frame is the one
 * confirmation. The Full access row carries the same explicit risk gate as
 * the composer chip; the shared popup shell owns the modal mechanics.
 * The General-settings row separately writes the default preset for sessions
 * created later through the host Settings API.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { PermissionCatalog, PermissionSelection } from '@deepseek-ai/dsh-permission-presets/client'
// Direct dependency: catalog settlements are fenced by the actual connection
// generation rather than by a parallel domain counter.
import type {} from '@deepseek-ai/dsh-client-connection/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: the settings slot types (this package registers a General row).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: pulls the ctx.remote merge and the forwarded-event key face
// (the settings invalidation rides the allowlist) into this program.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { CommandUiContract, SelectOption } from '@deepseek-ai/dsh-client-ui-commands/client'
import type { ClientSessionContext } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { PermissionCatalogDirectory } from './catalog.ts'
import { PermissionSelect } from './PermissionSelect.tsx'
import type { PermissionSelectInjected } from './PermissionSelect.tsx'
import { PermissionRow } from './PermissionRow.tsx'
import type { PermissionRowInjected } from './PermissionRow.tsx'
import { MeshApprovalRow } from './MeshApprovalPanel.tsx'
import type { MeshApprovalPanelInjected } from './MeshApprovalPanel.tsx'
import {
  accessEn, accessJa, accessEs, accessFr, accessDe, accessRu, accessPt, accessZh, en, ja, es, fr, de, ru, pt, PERMISSION_ACCESS_NS, zh,
} from './locales.ts'
import {
  displayPresetAccessLabel, orderCurrentSessionOptions, presetAccessBadge,
  presetAccessDescription, presetConfirmationCopy,
} from './presentation.ts'
import type { PresetSwitchOutcome } from './presentation.ts'
import { PermissionPresetSettingsController } from './settings-store.ts'
import {
  confirmTokenPolicy as confirmHostTokenPolicy,
  loadTokenPolicy as loadHostTokenPolicy,
} from './token-policy.ts'

export type { PermissionRowInjected, PermissionRowProps } from './PermissionRow.tsx'
export type { PermissionCatalogState } from './catalog.ts'
export type { PermissionSelectInjected, PermissionSelectProps } from './PermissionSelect.tsx'
export type {
  PermissionDefaultOption, PermissionSettingsState,
} from './settings-store.ts'

/** Required services (cordis fiber inject). */
export const inject = [
  'commandUi', 'connection', 'sessions', 'slots', 'locale', 'remote',
  'remote.permissionPresets', 'remote.settings', 'remote.commands',
  'configForms', 'settingsSchema',
]

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Current-session permission picker and confirmation copy. */
    'permission.access': keyof typeof accessEn
  }
}

/** Read one session's current permissions projection value (undefined = capability absent). */
function selectionOf(session: SessionFace | undefined): PermissionSelection | undefined {
  return session?.projections.faceOf('permissions').getSnapshot() as PermissionSelection | undefined
}

/** Join the process catalog with one Session's current value. */
function optionsOf(
  catalog: PermissionCatalog,
  currentValue: string,
  t: TranslateNS<typeof PERMISSION_ACCESS_NS>,
): SelectOption[] {
  return orderCurrentSessionOptions(catalog.options).map((option) => {
    const badge = presetAccessBadge(option.value, t)
    const detail = presetAccessDescription(option.value, option.description, t)
    const confirmation = presetConfirmationCopy(option.value, t)
    return {
      id: option.value,
      label: displayPresetAccessLabel(option.value, option.name, t),
      ...(badge !== undefined ? { badge } : {}),
      ...(detail !== undefined ? { detail } : {}),
      ...(option.value === currentValue ? { active: true } : {}),
      ...(confirmation !== undefined ? { confirmation } : {}),
    }
  })
}

const AGENTOS_FAILURE_TEXT = /^\[(AGENTOS_[A-Z0-9_]+)\]\s+([\s\S]*)$/u

/**
 * Client plugin body: register the /permission popup picker over the
 * permissions projection.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  const command = ctx.get('commandUi') as CommandUiContract
  const sessions = ctx.sessions
  const accessDictionaries = {
    zh: accessZh,
    en: accessEn,
    ja: accessJa,
    es: accessEs,
    fr: accessFr,
    de: accessDe,
    ru: accessRu,
    pt: accessPt,
  }
  ctx.effect(
    () => ctx.locale.register(PERMISSION_ACCESS_NS, accessDictionaries),
    'ui-permission: current-session dictionaries',
  )
  const t = ctx.locale.bind(PERMISSION_ACCESS_NS)
  const sessionFor = (session: ClientSessionContext): SessionFace | undefined =>
    sessions.binding(session.sessionId)?.session
  const runSwitch = async (sessionId: SessionId, preset: string): Promise<PresetSwitchOutcome> => {
    const live = sessions.binding(sessionId)?.session
    if (live === undefined) {
      return { ok: false, code: 'SESSION_UNMATERIALIZED', message: 'this session is not materialized yet' }
    }
    // Execute through the same command Remote used by Session.command, but keep
    // the settled CommandExecution so `kind: 'error'` and its AGENTOS_* machine
    // code reach precheck guidance instead of being flattened to `matched: true`.
    const result = await ctx.remote.commands.execute(sessionId, `/permission ${preset}`, [])
    if (!result.ok) {
      return { ok: false, code: result.error.code, message: `permission switch failed: ${result.error.code}: ${result.error.message}` }
    }
    if (result.value === undefined) {
      return { ok: false, code: 'PERMISSION_COMMAND_MISSING', message: 'the host offers no /permission command' }
    }
    if (result.value.result.kind === 'error') {
      const match = AGENTOS_FAILURE_TEXT.exec(result.value.result.text)
      const code = match?.[1]
      const message = match?.[2]
      if (code !== undefined && message !== undefined) return { ok: false, code, message }
      return { ok: false, code: 'PERMISSION_SWITCH_FAILED', message: result.value.result.text }
    }
    return { ok: true }
  }
  const submit = async (sessionId: SessionId, preset: string): Promise<boolean> => {
    const outcome = await runSwitch(sessionId, preset)
    if (outcome.ok) return true
    const codePart = outcome.code === undefined ? '' : `[${outcome.code}] `
    const text = `${codePart}${outcome.message ?? 'permission switch failed'}`
    throw /* plain-error: popup shell renders command refusal messages through PopupState.error. */ new Error(text)
  }

  const catalog = new PermissionCatalogDirectory(ctx)
  ctx.effect(() => () => { catalog.dispose() }, 'ui-permission: process catalog directory')
  ctx.effect(
    // Only an invalidation makes displayed options stale; publishing the result
    // of a read a displayed picker waits for must leave it open with its failure
    // and retry state intact.
    () => catalog.invalidations.subscribe(() => { command.dismiss('permission') }),
    'ui-permission: dismiss stale slash choices',
  )

  ctx.effect(() => ctx.locale.register('settings.permission', { zh, en, ja, es, fr, de, ru, pt }), 'ui-permission: settings row dictionaries')

  // The shared ConfigForm mirror updates after document commits and reconnects.
  const controller = new PermissionPresetSettingsController(
    ctx.configForms.describe(), ctx, catalog)
  const load = (): Promise<void> => controller.load()
  const select = (preset: string): Promise<void> => controller.select(preset)
  const injected = (): PermissionRowInjected => ({
    hooks: { permission: controller.store },
    load,
    select,
  })

  ctx.effect(() => () => { controller.dispose() }, 'ui-permission: settings row directory')

  ctx.slots.inject('settings.general.group.display.item', () => ctx.slots.register({
    name: 'settings.general.group.display.item',
    id: 'permission',
    order: 0,
    locale: 'settings.permission',
    inject: injected,
  }, PermissionRow))

  ctx.slots.inject('settings.general.group.display.item', () => ctx.slots.register({
    name: 'settings.general.group.display.item',
    id: 'mesh-approvals',
    order: 10,
    locale: 'settings.permission',
    inject: (): MeshApprovalPanelInjected => ({}),
  }, MeshApprovalRow))

  ctx.slots.inject('conversation.input.permission', () => ctx.slots.register({
    name: 'conversation.input.permission',
    locale: PERMISSION_ACCESS_NS,
    inject: (sessionId: SessionId): PermissionSelectInjected => ({
      hooks: { permissionCatalog: catalog.store },
      select: preset => submit(sessionId, preset),
      selectDetailed: preset => runSwitch(sessionId, preset),
      loadTokenPolicy: () => loadHostTokenPolicy(),
      confirmTokenPolicy: patch => confirmHostTokenPolicy(patch),
    }),
  }, PermissionSelect))

  ctx.effect(() => command.decorate({
    name: 'permission',
    // The Session's current value alone decides availability. A missing catalog
    // surfaces through `options()`, which keeps the picker's own retry entry
    // reachable after a failed read instead of hiding the command.
    available: session => selectionOf(sessionFor(session)) !== undefined,
    ui: {
      kind: 'popupSelect',
      options: async (session) => {
        const selection = selectionOf(sessionFor(session))
        if (selection === undefined) throw new Error('permission presets are not available on this host')
        return optionsOf(await catalog.load(), selection.currentValue, t)
      },
      onSelect: (option, session) => submit(session.sessionId, option.id).then(() => undefined),
    },
  }), 'ui-permission: /permission decoration')
}
