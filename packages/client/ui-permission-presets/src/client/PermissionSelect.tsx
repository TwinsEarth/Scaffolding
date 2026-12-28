import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import clsx from 'clsx'
import {
  IconChevronDownOutlineRegular, Menu, Modal, PermissionIconAutoReviewMedium, PermissionIconAutoReviewRegular,
  PermissionIconFullAccessMedium, PermissionIconFullAccessRegular, PermissionIconReadOnlyMedium,
  PermissionIconReadOnlyRegular, PermissionIconUniverseMedium, PermissionIconUniverseRegular,
  PermissionIconWorkspaceWriteMedium, PermissionIconWorkspaceWriteRegular, RiskConfirmation,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  HostObservable, InjectFace, PropsLocale, PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PresetOption } from '@deepseek-ai/dsh-permission-presets/client'
// Type-only: pulls the conversation-owned permission slot declaration and
// the standard session projection hook into this package's Client face.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PermissionCatalogState } from './catalog.ts'
import { PERMISSION_ACCESS_NS } from './locales.ts'
import {
  AGENT_UNIVERSE_PRESET as AGENT_UNIVERSE,
  displayPresetAccessLabel,
  orderCurrentSessionOptions,
  presetAccessBadge,
  presetAccessDescription,
  presetConfirmationCopy,
  requiresPresetConfirmation,
} from './presentation.ts'
import type { PresetSwitchOutcome } from './presentation.ts'
import type { TokenPolicyMode, TokenPolicyPatch, TokenPolicySnapshot } from './token-policy.ts'
import css from './PermissionSelect.module.css'

/* Permission glyphs follow currentColor so the trigger and menu rows tint the
   shared product artwork with their own text color. */

const permissionGlyphs = new Map<string, { menu: ReactNode; trigger: ReactNode }>([
  ['read-only', { menu: <PermissionIconReadOnlyRegular />, trigger: <PermissionIconReadOnlyMedium /> }],
  ['workspace-write', { menu: <PermissionIconWorkspaceWriteRegular />, trigger: <PermissionIconWorkspaceWriteMedium /> }],
  ['danger-full-access', { menu: <PermissionIconFullAccessRegular />, trigger: <PermissionIconFullAccessMedium /> }],
  ['auto', { menu: <PermissionIconAutoReviewRegular />, trigger: <PermissionIconAutoReviewMedium /> }],
  [AGENT_UNIVERSE, { menu: <PermissionIconUniverseRegular />, trigger: <PermissionIconUniverseMedium /> }],
])

/** Glyph for a permission value and surface; host-configured names outside the design set get none. */
function permissionGlyph(value: string, surface: 'menu' | 'trigger'): ReactNode | undefined {
  return permissionGlyphs.get(value)?.[surface]
}

function permissionLabel(
  value: string,
  name: string,
  t: PermissionSelectProps['t'],
): string {
  return displayPresetAccessLabel(value, name, t)
}

function optionBadge(value: string, t: PermissionSelectProps['t']): string | undefined {
  return presetAccessBadge(value, t)
}

/** Resolve locale-owned copy for shipped options; preserve host copy for other presets. */
function optionDescription(
  option: PresetOption,
  t: PermissionSelectProps['t'],
): string | undefined {
  return presetAccessDescription(option.value, option.description, t)
}

/** Business face injected by the permission package's slot registration. */
export interface PermissionSelectInjected {
  hooks: {
    /** One process catalog shared with the slash popup. */
    permissionCatalog: HostObservable<PermissionCatalogState>
  }
  /** Submit one current-session preset through the existing command writer. */
  select: (preset: string) => Promise<boolean>
  /** Switch while preserving machine refusal codes for Token/Network precheck guidance. */
  selectDetailed?: (preset: string) => Promise<PresetSwitchOutcome>
  /** Host Token policy read used by the first-run confirmation dialog. */
  loadTokenPolicy?: () => Promise<TokenPolicySnapshot>
  /** Host Token policy confirmation action used before retrying Agent Universe entry. */
  confirmTokenPolicy?: (patch: TokenPolicyPatch) => Promise<TokenPolicySnapshot>
}

/** Complete props derived from the conversation slot, injected hooks, and locale. */
export type PermissionSelectProps =
  PropsRuntime<'conversation.input.permission'>
  & InjectFace<PermissionSelectInjected>
  & PropsLocale<typeof PERMISSION_ACCESS_NS>

interface GuideNotice {
  code?: string
  message?: string
}

function toGuideNotice(error: unknown): GuideNotice {
  if (error !== null && typeof error === 'object') {
    const message = 'message' in error && typeof error.message === 'string' ? error.message : undefined
    const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined
    return { ...(code !== undefined ? { code } : {}), ...(message !== undefined ? { message } : {}) }
  }
  return { message: String(error) }
}

export function PermissionSelect({
  locked, select, selectDetailed, loadTokenPolicy, confirmTokenPolicy, usePermissionCatalog, useProjection, t,
}: PermissionSelectProps) {
  const selection = useProjection('permissions')
  const catalog = usePermissionCatalog(state => state.value)
  const [pick, setPick] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [confirmation, setConfirmation] = useState<string | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const [guide, setGuide] = useState<GuideNotice | null>(null)
  const [tokenMode, setTokenMode] = useState<TokenPolicyMode>('balanced')
  const [tokenDailyLimit, setTokenDailyLimit] = useState('10000000')
  const [tokenTaskLimit, setTokenTaskLimit] = useState('1000000')
  const [tokenOutputReserve, setTokenOutputReserve] = useState('8192')
  const [tokenAllowUpgrade, setTokenAllowUpgrade] = useState(false)
  const [tokenProvider, setTokenProvider] = useState('deepseek-official')
  const [tokenModel, setTokenModel] = useState('deepseek-flash')
  const [tokenAcknowledged, setTokenAcknowledged] = useState(false)
  const [tokenLoading, setTokenLoading] = useState(false)
  const [tokenBusy, setTokenBusy] = useState(false)
  const [tokenError, setTokenError] = useState<string | null>(null)
  const tokenGuideActive = guide?.code === 'AGENTOS_TOKEN_UNCONFIGURED'
    && loadTokenPolicy !== undefined && confirmTokenPolicy !== undefined

  useEffect(() => {
    if (!locked && selection !== undefined && catalog !== null
      && (confirmation === null || catalog.options.some(option => option.value === confirmation))) return
    setOpen(false)
    setAcknowledged(false)
    setConfirmation(null)
  }, [catalog, confirmation, locked, selection])

  useEffect(() => {
    if (locked) setGuide(null)
  }, [locked])

  useEffect(() => {
    if (!tokenGuideActive) return
    let cancelled = false
    setTokenLoading(true)
    setTokenError(null)
    setTokenAcknowledged(false)
    void loadTokenPolicy()
      .then((snapshot) => {
        if (cancelled) return
        const config = snapshot.config
        setTokenMode(config.mode)
        setTokenDailyLimit(String(config.dailyLimit))
        setTokenTaskLimit(String(config.taskLimit))
        setTokenOutputReserve(String(config.outputReserve))
        setTokenAllowUpgrade(config.allowModelUpgrade)
        setTokenProvider(config.defaultProvider)
        setTokenModel(config.defaultModel)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        const notice = toGuideNotice(error)
        const detail = notice.code === undefined ? notice.message ?? '' : `[${notice.code}] ${notice.message ?? ''}`.trim()
        setTokenError(detail === '' ? t('universe.token.loadFailed') : `${t('universe.token.loadFailed')}: ${detail}`)
      })
      .finally(() => {
        if (!cancelled) setTokenLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [loadTokenPolicy, t, tokenGuideActive])

  const submit = useCallback((id: string): void => {
    setPick(id)
    if (selectDetailed !== undefined) {
      void selectDetailed(id)
        .catch((error: unknown): PresetSwitchOutcome => ({ ok: false, ...toGuideNotice(error) }))
        .then((outcome) => {
          if (outcome.ok) {
            setPick(null)
            return
          }
          setPick(null)
          if (id === AGENT_UNIVERSE || outcome.code !== undefined) {
            setGuide({
              ...(outcome.code !== undefined ? { code: outcome.code } : {}),
              ...(outcome.message !== undefined ? { message: outcome.message } : {}),
            })
          }
        })
      return
    }
    void select(id)
      .catch(() => false)
      .then((ok) => {
        setPick(null)
        if (!ok && id === AGENT_UNIVERSE) setGuide({})
      })
  }, [select, selectDetailed])

  const closeConfirmation = useCallback((): void => {
    setAcknowledged(false)
    setConfirmation(null)
  }, [])

  const closeGuide = useCallback((): void => {
    if (tokenBusy) return
    setGuide(null)
  }, [tokenBusy])

  const confirmSelection = useCallback((): void => {
    if (confirmation === null) return
    const target = confirmation
    closeConfirmation()
    submit(target)
  }, [closeConfirmation, confirmation, submit])

  const submitTokenPolicy = useCallback((): void => {
    if (!tokenGuideActive || tokenBusy || tokenLoading || !tokenAcknowledged) return
    const dailyLimit = Number(tokenDailyLimit.trim())
    const taskLimit = Number(tokenTaskLimit.trim())
    const outputReserve = Number(tokenOutputReserve.trim())
    const positiveInt = (value: number): boolean => Number.isSafeInteger(value) && value > 0
    const nonNegativeInt = (value: number): boolean => Number.isSafeInteger(value) && value >= 0
    if (!positiveInt(dailyLimit) || !positiveInt(taskLimit) || !nonNegativeInt(outputReserve)) {
      setTokenError(t('universe.token.invalidNumber'))
      return
    }
    const patch: TokenPolicyPatch = {
      mode: tokenMode,
      dailyLimit,
      taskLimit,
      outputReserve,
      allowModelUpgrade: tokenAllowUpgrade,
      defaultProvider: tokenProvider,
      defaultModel: tokenModel,
    }
    setTokenBusy(true)
    setTokenError(null)
    void confirmTokenPolicy(patch)
      .then(() => {
        setTokenBusy(false)
        setGuide(null)
        submit(AGENT_UNIVERSE)
      })
      .catch((error: unknown) => {
        const notice = toGuideNotice(error)
        const detail = notice.code === undefined ? notice.message ?? '' : `[${notice.code}] ${notice.message ?? ''}`.trim()
        setTokenBusy(false)
        setTokenError(detail === '' ? 'Token confirmation failed' : detail)
      })
  }, [
    confirmTokenPolicy, submit, t, tokenAcknowledged, tokenAllowUpgrade, tokenBusy, tokenDailyLimit,
    tokenGuideActive, tokenLoading, tokenMode, tokenOutputReserve, tokenProvider, tokenModel, tokenTaskLimit,
  ])

  const closeMenu = useCallback((): void => { setOpen(false) }, [])

  const choose = useCallback((id: string): void => {
    /* v8 ignore next -- the menu renders only after the selection and catalog load */
    if (selection === undefined) return
    setOpen(false)
    if (id === selection.currentValue) return
    if (requiresPresetConfirmation(id)) {
      setAcknowledged(false)
      setConfirmation(id)
      return
    }
    submit(id)
  }, [selection, submit])
  if (selection === undefined || catalog === null) return null

  const currentValue = pick !== null && catalog.options.some(option => option.value === pick)
    ? pick : selection.currentValue
  const current = catalog.options.find(option => option.value === currentValue)
  const currentLabel = current === undefined
    ? permissionLabel(currentValue, currentValue, t)
    : permissionLabel(current.value, current.name, t)
  const busy = pick !== null || confirmation !== null

  const items: MenuEntry[] = orderCurrentSessionOptions(catalog.options).map((option) => {
    const icon = permissionGlyph(option.value, 'menu')
    const label = permissionLabel(option.value, option.name, t)
    const badge = optionBadge(option.value, t)
    return {
      id: option.value,
      label: badge === undefined
        ? label
        : (
          <span className={css.optionLabel} aria-label={`${label} ${badge}`}>
            <span className={css.optionLabelText}>{label}</span>
            <span className={css.badge}>{badge}</span>
          </span>
        ),
      ...icon === undefined ? {} : { icon },
    }
  })

  const confirmationCopy = confirmation === null ? undefined : presetConfirmationCopy(confirmation, t)
  let guideReason: string | undefined
  if (guide !== null) {
    const detail = guide.message ?? ''
    guideReason = (guide.code === undefined ? detail : `[${guide.code}] ${detail}`).trim()
  }

  return (
    <>
      <Menu
        open={open}
        items={items}
        selectedId={currentValue}
        onSelect={choose}
        onClose={closeMenu}
        side="top"
        portal
        anchor={
          <button
            type="button"
            className={css.trigger}
            aria-label={t('mode', { name: currentLabel })}
            title={current === undefined ? undefined : optionDescription(current, t)}
            disabled={locked || busy}
            onClick={() => { setOpen(!open) }}
          >
            {permissionGlyph(currentValue, 'trigger') !== undefined && (
              <span className={css.triggerIcon} aria-hidden>{permissionGlyph(currentValue, 'trigger')}</span>
            )}
            <span className={css.triggerLabel}>{currentLabel}</span>
            <span className={clsx(css.chevron, open && css.chevronOpen)} aria-hidden>
              <IconChevronDownOutlineRegular />
            </span>
          </button>
        }
      />
      {confirmation !== null && confirmationCopy !== undefined && (
        <RiskConfirmation
          open
          title={confirmationCopy.title}
          description={confirmationCopy.description}
          acknowledgeLabel={confirmationCopy.acknowledgeLabel}
          cancelLabel={confirmationCopy.cancelLabel}
          closeLabel={t('close')}
          confirmLabel={confirmationCopy.confirmLabel}
          acknowledged={acknowledged}
          disabled={locked}
          onAcknowledgedChange={setAcknowledged}
          onCancel={closeConfirmation}
          onConfirm={confirmSelection}
        />
      )}
      <Modal
        open={guide !== null}
        onClose={closeGuide}
        className={css.guideDialog ?? ''}
        contentClassName={css.guideContent ?? ''}
        title={t('universe.guide.title')}
        closeLabel={t('close')}
        footer={(
          <div className={css.guideFooter}>
            <button type="button" className={css.guideClose} onClick={closeGuide} disabled={tokenBusy}>
              {t('close')}
            </button>
            {tokenGuideActive && (
              <button
                type="button"
                className={css.guideConfirm}
                onClick={submitTokenPolicy}
                disabled={!tokenAcknowledged || tokenBusy || tokenLoading}
              >
                {tokenBusy ? t('universe.token.confirming') : t('universe.token.confirm')}
              </button>
            )}
          </div>
        )}
      >
        <div className={css.guideBody}>
          {guideReason !== undefined && guideReason !== '' && (
            <p className={css.guideReason} role="status">{guideReason}</p>
          )}
          <p>{t('universe.guide.tokenHint')}</p>
          <p>{t('universe.guide.networkHint')}</p>
          {tokenGuideActive && (
            <div className={css.tokenForm} role="group" aria-label={t('universe.token.title')}>
              <h3 className={css.tokenTitle}>{t('universe.token.title')}</h3>
              {tokenLoading && <p className={css.tokenStatus} role="status">{t('universe.token.loading')}</p>}
              <div className={css.tokenStaticRow}>
                <span className={css.tokenLabel}>{t('universe.token.defaultModel')}</span>
                <span className={css.tokenStaticValue}>{tokenProvider} / {tokenModel}</span>
              </div>
              <div className={css.tokenGrid}>
                <label className={css.tokenField}>
                  <span className={css.tokenLabel}>{t('universe.token.mode')}</span>
                  <select
                    className={css.tokenInput}
                    value={tokenMode}
                    disabled={tokenLoading || tokenBusy}
                    onChange={(event) => { setTokenMode(event.target.value as TokenPolicyMode) }}
                  >
                    <option value="economy">{t('universe.token.modeEconomy')}</option>
                    <option value="balanced">{t('universe.token.modeBalanced')}</option>
                    <option value="performance">{t('universe.token.modePerformance')}</option>
                  </select>
                </label>
                <label className={css.tokenField}>
                  <span className={css.tokenLabel}>{t('universe.token.dailyLimit')}</span>
                  <input
                    className={css.tokenInput}
                    type="number"
                    min={1}
                    step={1}
                    value={tokenDailyLimit}
                    disabled={tokenLoading || tokenBusy}
                    onChange={(event) => { setTokenDailyLimit(event.target.value) }}
                  />
                </label>
                <label className={css.tokenField}>
                  <span className={css.tokenLabel}>{t('universe.token.taskLimit')}</span>
                  <input
                    className={css.tokenInput}
                    type="number"
                    min={1}
                    step={1}
                    value={tokenTaskLimit}
                    disabled={tokenLoading || tokenBusy}
                    onChange={(event) => { setTokenTaskLimit(event.target.value) }}
                  />
                </label>
                <label className={css.tokenField}>
                  <span className={css.tokenLabel}>{t('universe.token.outputReserve')}</span>
                  <input
                    className={css.tokenInput}
                    type="number"
                    min={0}
                    step={1}
                    value={tokenOutputReserve}
                    disabled={tokenLoading || tokenBusy}
                    onChange={(event) => { setTokenOutputReserve(event.target.value) }}
                  />
                </label>
              </div>
              <label className={css.tokenCheck}>
                <input
                  type="checkbox"
                  checked={tokenAllowUpgrade}
                  disabled={tokenLoading || tokenBusy}
                  onChange={(event) => { setTokenAllowUpgrade(event.target.checked) }}
                />
                <span>{t('universe.token.allowUpgrade')}</span>
              </label>
              <label className={css.tokenCheck}>
                <input
                  type="checkbox"
                  checked={tokenAcknowledged}
                  disabled={tokenLoading || tokenBusy}
                  onChange={(event) => { setTokenAcknowledged(event.target.checked) }}
                />
                <span>{t('universe.token.acknowledge')}</span>
              </label>
              {tokenError !== null && <p className={css.tokenError} role="alert">{tokenError}</p>}
            </div>
          )}
        </div>
      </Modal>
    </>
  )
}
