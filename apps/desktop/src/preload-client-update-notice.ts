/**
 * Main-window update notice for public Scaffolding builds.
 *
 * The settings row owns version history and installation. This small dock entry
 * only surfaces the same GitHub release feed at the bottom-right of the main
 * window, so a newer installer is visible without opening Settings. Downloads
 * still go through the native confirmation in the settings row.
 */

import { ipcRenderer } from 'electron'
import { DESKTOP_IPC } from './ipc.ts'

interface ReleaseView {
  readonly version: string
  readonly publishedAt: string
  readonly prerelease: boolean
}

interface UpdateSnapshot {
  readonly currentVersion: string
  readonly latest?: ReleaseView
  readonly releases: readonly ReleaseView[]
}

function parts(version: string): readonly number[] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/u.exec(version)
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])]
}

function newer(left: string, right: string): boolean {
  const a = parts(left)
  const b = parts(right)
  if (a === undefined || b === undefined) return false
  for (let index = 0; index < 3; index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return difference > 0
  }
  return false
}

function openSettings(): void {
  const init: KeyboardEventInit = { key: ',', code: 'Comma', ctrlKey: true, bubbles: true, cancelable: true }
  document.dispatchEvent(new KeyboardEvent('keydown', init))
  document.dispatchEvent(new KeyboardEvent('keyup', init))
}

export function installClientUpdateNotice(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById('dsh-client-update-notice')) return

  const chinese = navigator.language.toLowerCase().startsWith('zh')
  const host = document.createElement('div')
  host.id = 'dsh-client-update-notice'
  host.hidden = true
  Object.assign(host.style, {
    position: 'fixed', right: '18px', bottom: '64px', zIndex: '2147482999',
    maxWidth: '320px', padding: '12px 12px 10px', borderRadius: '12px',
    border: '1px solid #C4A1E8', background: '#FBF7FF', color: '#3B1454',
    boxShadow: '0 10px 30px rgba(99,12,158,.22)',
    font: '500 12px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif',
  })

  const title = document.createElement('div')
  title.style.cssText = 'display:flex;align-items:center;gap:7px;font-weight:700;color:#630C9E'
  const dot = document.createElement('span')
  dot.style.cssText = 'width:8px;height:8px;border-radius:50%;background:#630C9E;box-shadow:0 0 0 3px rgba(99,12,158,.14)'
  const label = document.createElement('span')
  title.append(dot, label)

  const detail = document.createElement('div')
  detail.style.cssText = 'margin-top:4px;color:#6B4A80'

  const actions = document.createElement('div')
  actions.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:8px'
  const later = document.createElement('button')
  later.type = 'button'
  later.textContent = chinese ? '稍后' : 'Later'
  later.style.cssText = 'border:0;background:transparent;color:#6B4A80;font:inherit;cursor:pointer;padding:4px 6px'
  const view = document.createElement('button')
  view.type = 'button'
  view.textContent = chinese ? '查看更新' : 'View update'
  view.style.cssText = 'border:0;border-radius:7px;background:#630C9E;color:#fff;font:inherit;font-weight:600;cursor:pointer;padding:6px 10px'
  actions.append(later, view)
  host.append(title, detail, actions)

  const mount = (): void => { if (!host.isConnected) document.body.append(host) }
  const initialBody = (): HTMLElement | null => document.body
  if (initialBody() === null) document.addEventListener('DOMContentLoaded', mount, { once: true })
  else mount()

  later.addEventListener('click', () => { host.hidden = true })
  view.addEventListener('click', () => { host.hidden = true; openSettings() })

  let dismissedVersion = ''
  const refresh = async (): Promise<void> => {
    try {
      const snapshot = await ipcRenderer.invoke(DESKTOP_IPC.clientUpdatesList) as UpdateSnapshot
      const latest = snapshot.latest
      if (latest === undefined || latest.prerelease || !newer(latest.version, snapshot.currentVersion)) return
      if (dismissedVersion === latest.version) return
      label.textContent = chinese ? `发现新版本 v${latest.version}` : `Version v${latest.version} available`
      detail.textContent = chinese
        ? `当前 v${snapshot.currentVersion}，可从 GitHub 或腾讯云首尔镜像更新。`
        : `You have v${snapshot.currentVersion}. Update from GitHub or the Seoul mirror.`
      host.hidden = false
      later.onclick = () => { dismissedVersion = latest.version; host.hidden = true }
    } catch (_noticeLoadFailed) {
      // The settings row owns load errors; keep the passive notice hidden.
      host.hidden = true
    }
  }
  void refresh()
  window.setInterval(() => { void refresh() }, 30 * 60 * 1000)
}
