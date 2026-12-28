/** Client installer update row: public release history and a one-click download for the latest build. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  ClientReleaseView, ClientUpdateBridge, ClientUpdateProgress, ClientUpdateSnapshot,
} from '../types.ts'
import { compareVersionStrings, sameReleaseLine, versionParts } from './version-order.ts'
import css from './ClientUpdateRow.module.css'

function day(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function featuresChanged(current: string, latest: string): boolean {
  const a = versionParts(current)
  const b = versionParts(latest)
  return a === undefined || b === undefined || a.major !== b.major || a.minor !== b.minor
}

type Tone = 'blue' | 'green' | 'red'

interface ChannelWatchBridge {
  get(): Promise<{ readonly channel?: string | null }>
  subscribe(listener: (state: { readonly channel?: string | null }) => void): () => void
}

function bridge(): ClientUpdateBridge | undefined {
  const carrier = (globalThis as typeof globalThis & {
    dshDesktop?: { protocolVersion?: number; clientUpdates?: ClientUpdateBridge }
  }).dshDesktop
  return carrier?.protocolVersion === 1 ? carrier.clientUpdates : undefined
}

function channelBridge(): ChannelWatchBridge | undefined {
  const carrier = (globalThis as typeof globalThis & {
    dshDesktop?: { protocolVersion?: number; updates?: { channels?: ChannelWatchBridge } }
  }).dshDesktop
  return carrier?.protocolVersion === 1 ? carrier.updates?.channels : undefined
}

/**
 * @param props - Settings locale plus the Electron-only installer bridge.
 * @returns The client version, available builds, and the latest-build action, or nothing in a browser.
 */
export function ClientUpdateRow({ t }: PropsLocale<'settings'>): ReactNode {
  const api = bridge()
  const [snapshot, setSnapshot] = useState<ClientUpdateSnapshot>()
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<ClientUpdateProgress>()
  const [expanded, setExpanded] = useState(false)
  const cancelRef = useRef(false)

  useEffect(() => {
    if (api === undefined) return undefined
    let live = true
    let request = 0
    let requestedChannel: string | null | undefined
    const reload = (): void => {
      const current = ++request
      setSnapshot(undefined)
      setFailed(false)
      void api.list().then((value) => {
        if (!live || current !== request) return
        requestedChannel = value.channel ?? null
        setSnapshot(value)
      }, () => {
        if (live && current === request) setFailed(true)
      })
    }
    const onChannel = (channel: string | null | undefined): void => {
      if (!live) return
      const next = channel ?? null
      if (requestedChannel === undefined) {
        requestedChannel = next
        return
      }
      if (next === requestedChannel) return
      requestedChannel = next
      reload()
    }
    const unsubscribeProgress = api.subscribe((state) => {
      if (live) setProgress(state)
      if (state.phase === 'error') setFailed(true)
    })
    // The list follows the Desktop update channel: 正式版 lists stable releases, 开发版 lists Beta releases.
    const watch = channelBridge()
    void watch?.get().then((state) => { onChannel(state?.channel) }, () => {})
    const unsubscribeChannel = watch?.subscribe((state) => { onChannel(state?.channel) })
    reload()
    return () => { live = false; unsubscribeProgress(); unsubscribeChannel?.() }
  }, [api])

  if (api === undefined) return null
  if (snapshot === undefined) {
    return <div className={css.row}><div className={css.title}>{t('clientUpdate.title')}</div>
      <div className={css.description}>{failed ? t('clientUpdate.loadFailed') : t('clientUpdate.loading')}</div></div>
  }

  const current = snapshot.currentVersion
  // The main process filters by the selected channel; the guard keeps a mismatched feed from mixing channels.
  const releases = snapshot.channel === 'develop' || snapshot.channel === 'nightly'
    ? snapshot.releases
    : snapshot.releases.filter(release => !release.prerelease)
  const currentRelease = releases.find(release => sameReleaseLine(release.version, current))
  const newer = releases.filter(release => compareVersionStrings(release.version, current) > 0)
  const latest = releases[0]
  const latestVersion = latest?.version
  const available = latestVersion !== undefined && compareVersionStrings(latestVersion, current) > 0
  const age = currentRelease === undefined ? 0 : (Date.now() - Date.parse(currentRelease.publishedAt)) / 86_400_000
  const urgent = available && newer.length >= 3 && age >= 7
    && !featuresChanged(current, latestVersion)
  let tone: Tone = 'green'
  if (!available) tone = 'blue'
  else if (urgent) tone = 'red'
  const buttonLabel = latestVersion === undefined || !available
    ? t('clientUpdate.latest')
    : t('clientUpdate.updateTo', { version: latestVersion })
  const status = latest === undefined || !available
    ? t('clientUpdate.latest')
    : t('clientUpdate.available', { version: latest.version, date: day(latest.publishedAt) })
  const shownReleases = expanded ? releases : releases.slice(0, 3)
  const hiddenReleases = releases.length - shownReleases.length
  const queued = busy && progress?.phase === 'queued'
  const queueLabel = progress?.queuePosition === undefined
    ? t('clientUpdate.relayConnecting')
    : t('clientUpdate.queued', {
      position: String(progress.queuePosition),
      total: String(progress.queueTotal ?? 0),
    })

  let actionLabel = buttonLabel
  if (queued) actionLabel = queueLabel
  else if (busy && progress?.phase === 'downloading') actionLabel = t('clientUpdate.downloading', { percent: progress.percent ?? 0 })
  else if (busy && progress?.phase === 'opening') actionLabel = t('clientUpdate.opening')

  const run = (): void => {
    if (queued) {
      cancelRef.current = true
      setBusy(false)
      setFailed(false)
      setProgress(undefined)
      void api.cancel().catch(() => {})
      return
    }
    if (!available || latest === undefined || busy) return
    setBusy(true)
    setFailed(false)
    void api.download(latest.version).catch(() => {
      if (!cancelRef.current) setFailed(true)
    }).finally(() => { setBusy(false); cancelRef.current = false })
  }

  return (
    <div className={css.row} data-tone={tone}>
      <div className={css.head}>
        <div className={css.text}>
          <div className={css.title}>{t('clientUpdate.title')}</div>
          <div className={css.status}>{status}</div>
          <div className={css.description}>
            {t('clientUpdate.current', { version: current })}
            {urgent ? ` · ${t('clientUpdate.urgent')}` : ''}
          </div>
          {queued ? (
            <div className={css.queue} role="status" aria-live="polite">
              {t('clientUpdate.queueNotice', {
                position: String(progress.queuePosition ?? 0),
                total: String(progress.queueTotal ?? 0),
              })}
            </div>
          ) : null}
        </div>
        <button
          type="button"
          className={css.action}
          data-tone={tone}
          disabled={!available || (busy && !queued)}
          onClick={run}
        >
          {actionLabel}
        </button>
      </div>
      {progress?.phase === 'downloading' ? (
        <div className={css.progress} aria-hidden="true"><span style={{ width: `${String(progress.percent ?? 0)}%` }} /></div>
      ) : null}
      {failed ? <div className={css.error} role="alert">{progress?.message ?? t('clientUpdate.failed')}</div> : null}
      {releases.length > 0 && (
        <div className={css.history}>
          <div className={css.historyToggle}>{t('clientUpdate.history', { count: String(releases.length) })}</div>
          <ul className={css.list}>
            {shownReleases.map((release: ClientReleaseView) => (
              <li key={release.version} className={css.item} data-current={release.version === currentRelease?.version ? '' : undefined}>
                <span className={css.version}>{release.version}</span>
                {release.version === latest?.version ? <span className={css.tag}>{t('clientUpdate.latestTag')}</span> : null}
                {release.version === currentRelease?.version ? <span className={css.currentTag}>{t('clientUpdate.currentTag')}</span> : null}
                <span className={css.date}>{day(release.publishedAt)}</span>
              </li>
            ))}
          </ul>
          {releases.length > 3 && (
            <button
              type="button"
              className={css.historyMore}
              aria-expanded={expanded}
              onClick={() => { setExpanded(value => !value) }}
            >
              {expanded
                ? t('clientUpdate.showLess')
                : t('clientUpdate.showAll', { count: String(hiddenReleases) })}
            </button>
          )}
        </div>
      )}
    </div>
  )
}