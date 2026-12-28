/**
 * Personal-mesh approval panel for General Settings: lists pending cross-device
 * approvals and submits one explicit decision per user click.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  createMeshApprovalClient,
  type MeshApprovalClient,
  type MeshApprovalDecision,
  type MeshApprovalView,
} from './mesh-approval.ts'
import type { PermissionSettingsKey } from './locales.ts'
import css from './MeshApprovalPanel.module.css'

/** Registration-side optional overrides for the approval panel. */
export interface MeshApprovalPanelInjected {
  /** Inject a client in tests or custom hosts; defaults to the HTTP client. */
  client?: MeshApprovalClient | undefined
  /** Optional refresh interval in milliseconds; omitted means manual refresh only. */
  refreshIntervalMs?: number | undefined
}

/** Pure panel props used by the component and its tests. */
export interface MeshApprovalPanelProps {
  /** Locale translator for the settings namespace. */
  t: TranslateNS<'settings.permission'>
  /** Optional client override; defaults to the document-relative HTTP client. */
  client?: MeshApprovalClient | undefined
  /** Optional polling interval; omitted disables polling. */
  refreshIntervalMs?: number | undefined
}

/** Full slot props for the General Settings row wrapper. */
export type MeshApprovalRowProps =
  PropsRuntime<'settings.general.group.display.item'>
  & PropsLocale<'settings.permission'>
  & InjectFace<MeshApprovalPanelInjected>

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'settings.permission': PermissionSettingsKey
  }
}

function actionKindLabel(actionKind: string, t: TranslateNS<'settings.permission'>): string {
  switch (actionKind) {
    case 'priority-mode.change':
      return t('meshApproval.actionKind.priorityMode')
    case 'shell.exec':
    case 'capability.shell':
      return t('meshApproval.actionKind.shell')
    case 'cua.action':
    case 'capability.cua':
      return t('meshApproval.actionKind.cua')
    default:
      return actionKind
  }
}

function formatExpiry(expiresAtMs: number): string {
  const date = new Date(expiresAtMs)
  if (Number.isNaN(date.getTime())) return String(expiresAtMs)
  return date.toISOString().slice(0, 16).replace('T', ' ')
}

function shortDigest(digest: string): string {
  return digest.slice(0, 12)
}

/**
 * Render the pending cross-device approval list and its decision buttons.
 * @param props - locale translator plus optional client/polling overrides.
 * @returns the approval panel.
 */
export function MeshApprovalPanel({ t, client, refreshIntervalMs }: MeshApprovalPanelProps) {
  const activeClient = useMemo(() => client ?? createMeshApprovalClient(), [client])
  const [approvals, setApprovals] = useState<readonly MeshApprovalView[]>([])
  const [pendingCount, setPendingCount] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [decideError, setDecideError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const inFlightRef = useRef(false)
  const mountedRef = useRef(true)

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const next = await activeClient.list()
      if (!mountedRef.current) return
      setApprovals(next.approvals)
      setPendingCount(next.pendingCount)
    } catch {
      if (!mountedRef.current) return
      setLoadError(t('meshApproval.loadFailed'))
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [activeClient, t])

  useEffect(() => {
    mountedRef.current = true
    void load()
    return () => { mountedRef.current = false }
  }, [load])

  useEffect(() => {
    if (refreshIntervalMs === undefined || refreshIntervalMs <= 0) return
    const timer = window.setInterval(() => { void load() }, refreshIntervalMs)
    return () => { window.clearInterval(timer) }
  }, [load, refreshIntervalMs])

  const decide = useCallback(async (requestId: string, decision: MeshApprovalDecision) => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    setBusyId(requestId)
    setDecideError(null)
    try {
      const updated = await activeClient.decide(requestId, decision)
      if (!mountedRef.current) return
      if (updated.status === 'pending') {
        setApprovals(current => current.map(row => (row.requestId === requestId ? updated : row)))
      } else {
        setApprovals(current => current.filter(row => row.requestId !== requestId))
        setPendingCount(count => Math.max(0, count - 1))
      }
    } catch {
      if (!mountedRef.current) return
      setDecideError(t('meshApproval.decideFailed'))
    } finally {
      inFlightRef.current = false
      if (mountedRef.current) setBusyId(null)
    }
  }, [activeClient, t])

  const rowBusy = busyId !== null
  return (
    <section className={css.panel} aria-label={t('meshApproval.title')}>
      <div className={css.header}>
        <div className={css.headerText}>
          <div className={css.title}>{t('meshApproval.title')}</div>
          <div className={css.desc}>{t('meshApproval.description')}</div>
        </div>
        <button
          type="button"
          className={css.refresh}
          onClick={() => { void load() }}
          disabled={loading || rowBusy}
        >
          {t('meshApproval.refresh')}
        </button>
      </div>
      <div className={css.count}>{t('meshApproval.pendingCount', { count: pendingCount })}</div>
      {loadError !== null && <div className={css.error} role="alert">{loadError}</div>}
      {decideError !== null && <div className={css.error} role="alert">{decideError}</div>}
      {loading && approvals.length === 0 && <div className={css.empty}>{t('meshApproval.loading')}</div>}
      {!loading && approvals.length === 0 && <div className={css.empty}>{t('meshApproval.empty')}</div>}
      {approvals.length > 0 && (
        <ul className={css.list}>
          {approvals.map(approval => (
            <li key={approval.requestId} className={css.item}>
              <div className={css.itemHeader}>
                <span className={css.actionKind}>{actionKindLabel(approval.actionKind, t)}</span>
                <span className={css.requestId}>{approval.requestId}</span>
              </div>
              <div className={css.summary}>
                {approval.summary !== null && approval.summary !== ''
                  ? approval.summary
                  : t('meshApproval.noSummary')}
              </div>
              <div className={css.meta}>
                <span>{t('meshApproval.originNode')}: {approval.originNodeId}</span>
                <span>
                  {t('meshApproval.digest')}:{' '}
                  <code title={approval.actionDigest}>{shortDigest(approval.actionDigest)}</code>
                </span>
                <span>{t('meshApproval.expiresAt')}: {formatExpiry(approval.expiresAtMs)}</span>
              </div>
              <div className={css.actions}>
                <button
                  type="button"
                  className={css.approve}
                  disabled={rowBusy}
                  onClick={() => { void decide(approval.requestId, 'approve') }}
                >
                  {t('meshApproval.approve')}
                </button>
                <button
                  type="button"
                  className={css.deny}
                  disabled={rowBusy}
                  onClick={() => { void decide(approval.requestId, 'deny') }}
                >
                  {t('meshApproval.deny')}
                </button>
                <button
                  type="button"
                  className={css.cancel}
                  disabled={rowBusy}
                  onClick={() => { void decide(approval.requestId, 'cancel') }}
                >
                  {t('meshApproval.cancel')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

/**
 * General Settings slot wrapper; the renderer injects `t` through the locale
 * namespace declared on the registration.
 * @param props - composed slot props.
 * @returns the approval panel.
 */
export function MeshApprovalRow({ t, client, refreshIntervalMs }: MeshApprovalRowProps) {
  return <MeshApprovalPanel t={t} client={client} refreshIntervalMs={refreshIntervalMs} />
}
