/**
 * Client-owned DSH mode pill (V2 phase 0 / v2.0.8).
 *
 * The control and its backend live in the Electron client. It calls the
 * desktop main process over IPC and never depends on the Fang plugin's HTTP
 * route, profile files, or native helper.
 *
 * Interaction contract:
 * - one click opens a three-state menu; it never cycles modes on a timer;
 * - a menu choice calls `dshModeBegin` and receives an `accepted` envelope;
 * - progress is polled by `operationId`; cancel is explicit;
 * - performance never detours through the administrator launcher;
 * - hibernate may still ask for the launcher when Windows requires elevation.
 */
/* oxlint-disable typescript/no-unnecessary-condition -- preload IPC payloads are runtime-validated beyond their static shapes. */
/* oxlint-disable typescript/no-unnecessary-type-conversion -- preload normalizes IPC values with String() intentionally. */
import { ipcRenderer } from 'electron'
import { DESKTOP_IPC } from './ipc.ts'
import { MODE_MENU_HINTS, MODE_MENU_LABELS } from './client-mode/mode-menu.ts'

type DshMode = 'standard' | 'performance' | 'hibernate'

interface ModeState {
  ok?: boolean
  mode?: string
  phase?: string
  supported?: boolean
  platform?: string
  administrator?: boolean
  progress?: { done?: number; total?: number }
  operationId?: string
  error?: string
  detail?: string
  accepted?: boolean
  queueDepth?: number
  undo?: { available?: boolean; remainingMs?: number; operationId?: string | null; mode?: string | null }
}

const IPC_BEGIN = (DESKTOP_IPC as Record<string, string>).dshModeBegin ?? 'dsh-desktop:dsh-mode-begin'
const IPC_UNDO = (DESKTOP_IPC as Record<string, string>).dshModeUndo ?? 'dsh-desktop:dsh-mode-undo'

const MODE_ORDER: DshMode[] = ['standard', 'performance', 'hibernate']
const MODE_UI: Record<DshMode, { label: string; hint: string; color: string; soft: string; line: string }> = {
  standard: { label: MODE_MENU_LABELS.standard, hint: MODE_MENU_HINTS.standard, color: '#1D4ED8', soft: '#EFF6FF', line: '#93C5FD' },
  performance: { label: MODE_MENU_LABELS.performance, hint: MODE_MENU_HINTS.performance, color: '#C2410C', soft: '#FFF7ED', line: '#FDBA74' },
  hibernate: { label: MODE_MENU_LABELS.hibernate, hint: MODE_MENU_HINTS.hibernate, color: '#15803D', soft: '#F0FDF4', line: '#86EFAC' },
}
const MODE_ICONS: Record<DshMode, string> = {
  standard: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="8" cy="8" r="4.6"/><path d="M8 1.5v1.8M8 12.7v1.8M1.5 8h1.8M12.7 8h1.8"/></svg>',
  performance: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M9.4 1.4 3.6 9h3.2l-.8 5.6L12.4 7H9.1z"/></svg>',
  hibernate: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M13.4 10.2A5.8 5.8 0 0 1 5.8 2.6 5.6 5.6 0 1 0 13.4 10.2Z"/></svg>',
}

function normalizeMode(value: unknown): DshMode {
  return MODE_ORDER.includes(String(value) as DshMode) ? String(value) as DshMode : 'standard'
}

function newRequestId(): string {
  const cryptoApi = globalThis.crypto as Crypto | undefined
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID()
  return `mode-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

export function installClientModePill(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById('dsh-client-mode-pill')) return

  let state: ModeState | null = null
  let pending: DshMode | '' = ''
  let busy = false
  let pollTimer: number | null = null
  let noteTimer: number | null = null
  const alive = true
  let loading = false
  let unsupported = false
  let retryTimer: number | null = null
  let menuOpen = false
  let undoDeadline = 0
  let undoOperation = ''

  const dock = document.createElement('div')
  dock.id = 'dsh-client-mode-dock'
  Object.assign(dock.style, {
    position: 'fixed', right: '18px', bottom: '18px', zIndex: '2147483000',
    display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '8px',
    pointerEvents: 'none',
  })

  const note = document.createElement('div')
  note.id = 'dsh-client-mode-note'
  note.hidden = true
  Object.assign(note.style, {
    maxWidth: '300px', padding: '7px 10px', borderRadius: '8px',
    background: 'rgba(17,24,39,.92)', color: '#F9FAFB',
    font: '600 12px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif',
    boxShadow: '0 6px 20px rgba(0,0,0,.22)', pointerEvents: 'none',
    whiteSpace: 'normal',
  })

  const button = document.createElement('button')
  button.id = 'dsh-client-mode-pill'
  button.type = 'button'
  button.setAttribute('data-mode', 'standard')
  button.setAttribute('data-busy', '0')
  button.setAttribute('aria-haspopup', 'menu')
  button.setAttribute('aria-expanded', 'false')
  Object.assign(button.style, {
    height: '36px', padding: '0 12px 0 10px', borderRadius: '12px',
    display: 'inline-flex', alignItems: 'center', gap: '7px',
    border: '1px solid #93C5FD', background: '#EFF6FF', color: '#1D4ED8',
    font: '700 13px/1 system-ui, -apple-system, "Segoe UI", sans-serif',
    cursor: 'pointer', boxShadow: '0 6px 20px rgba(0,0,0,.16)',
    backdropFilter: 'blur(8px)', pointerEvents: 'auto',
    transition: 'background .15s ease, border-color .15s ease, color .15s ease',
    whiteSpace: 'nowrap',
  })
  const icon = document.createElement('span')
  icon.setAttribute('data-mode-icon', '1')
  icon.style.cssText = 'display:inline-flex;width:16px;height:16px;flex:0 0 16px'
  const label = document.createElement('span')
  label.setAttribute('data-mode-label', '1')
  button.append(icon, label)

  const menu = document.createElement('div')
  menu.id = 'dsh-client-mode-menu'
  menu.hidden = true
  menu.setAttribute('role', 'menu')
  menu.setAttribute('aria-label', 'DSH 模式选择')
  Object.assign(menu.style, {
    minWidth: '238px', padding: '6px', borderRadius: '12px',
    border: '1px solid rgba(148,163,184,.45)', background: 'rgba(255,255,255,.98)',
    boxShadow: '0 12px 34px rgba(15,23,42,.22)', pointerEvents: 'auto',
    font: '600 12px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif',
  })

  const options = new Map<DshMode, HTMLButtonElement>()
  for (const mode of MODE_ORDER) {
    const ui = MODE_UI[mode]
    const item = document.createElement('button')
    item.type = 'button'
    item.setAttribute('role', 'menuitemradio')
    item.setAttribute('data-mode-option', mode)
    item.setAttribute('aria-checked', 'false')
    Object.assign(item.style, {
      width: '100%', display: 'grid', gridTemplateColumns: '18px 1fr',
      gap: '8px', alignItems: 'start', padding: '8px 9px', borderRadius: '8px',
      border: '0', background: 'transparent', color: '#0F172A',
      textAlign: 'left', cursor: 'pointer', font: 'inherit',
    })
    const itemIcon = document.createElement('span')
    itemIcon.style.cssText = 'display:inline-flex;width:16px;height:16px;margin-top:1px;color:' + ui.color
    itemIcon.innerHTML = MODE_ICONS[mode]
    const text = document.createElement('span')
    const name = document.createElement('span')
    name.textContent = ui.label
    name.style.cssText = 'display:block;font-weight:750;color:' + ui.color
    const hint = document.createElement('span')
    hint.textContent = ui.hint
    hint.style.cssText = 'display:block;margin-top:2px;font-weight:500;color:#475569;font-size:11px;line-height:1.35'
    text.append(name, hint)
    item.append(itemIcon, text)
    item.addEventListener('mouseenter', () => { item.style.background = ui.soft })
    item.addEventListener('mouseleave', () => { item.style.background = 'transparent' })
    item.addEventListener('click', (event) => {
      event.stopPropagation()
      closeMenu()
      void begin(mode)
    })
    menu.append(item)
    options.set(mode, item)
  }

  const undo = document.createElement('button')
  undo.type = 'button'
  undo.id = 'dsh-client-mode-undo'
  undo.hidden = true
  undo.setAttribute('role', 'menuitem')
  Object.assign(undo.style, {
    width: '100%', marginTop: '4px', padding: '7px 9px', borderRadius: '8px',
    border: '1px solid rgba(148,163,184,.45)', background: '#F8FAFC',
    color: '#334155', textAlign: 'center', cursor: 'pointer',
    font: '650 11px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif',
  })
  undo.addEventListener('click', (event) => {
    event.stopPropagation()
    closeMenu()
    void undoLast()
  })
  menu.append(undo)

  dock.append(note, menu, button)

  function paint(): void {
    if (!alive) return
    const mode = normalizeMode(pending || state?.mode)
    const ui = MODE_UI[mode]
    button.setAttribute('data-mode', mode)
    button.setAttribute('data-busy', busy ? '1' : '0')
    button.setAttribute('aria-expanded', menuOpen ? 'true' : 'false')
    button.style.borderColor = ui.line
    button.style.background = ui.soft
    button.style.color = ui.color
    button.style.opacity = busy ? '0.82' : '1'
    icon.innerHTML = MODE_ICONS[mode]
    const progress = state?.progress
    const progressText = busy && Number(progress?.total) > 0
      ? ` ${Number(progress?.done) || 0}/${Number(progress?.total) || 0}`
      : ''
    label.textContent = busy ? `${ui.label}${progressText}` : ui.label
    const hint = busy
      ? '切换中；打开菜单可取消'
      : '打开模式菜单：标准 / 性能 / 休眠'
    button.title = hint
    button.setAttribute('aria-label', `DSH 模式：${ui.label}。${hint}`)
    for (const [optionMode, item] of options) {
      const selected = optionMode === mode
      item.setAttribute('aria-checked', selected ? 'true' : 'false')
      item.style.background = selected ? MODE_UI[optionMode].soft : 'transparent'
      item.style.fontWeight = selected ? '750' : '600'
    }
    const undoState = state?.undo
    if (undoState?.available === true) {
      const operation = String(undoState.operationId ?? '')
      if (operation !== undoOperation) {
        undoOperation = operation
        undoDeadline = Date.now() + Math.max(0, Number(undoState.remainingMs) || 0)
      }
    } else {
      undoOperation = ''
      undoDeadline = 0
    }
    const undoMs = Math.max(0, undoDeadline - Date.now())
    const undoAvailable = !busy && undoState?.available === true && undoMs > 0
    undo.hidden = !undoAvailable
    if (undoAvailable) {
      const undoMode = normalizeMode(undoState?.mode)
      undo.textContent = `撤销「${MODE_UI[undoMode].label}」，恢复标准（${Math.ceil(undoMs / 1000)}s）`
    }
  }

  function showNote(text: string, tone: 'info' | 'ok' | 'bad' = 'info'): void {
    note.hidden = false
    note.textContent = text
    let background = 'rgba(17,24,39,.92)'
    if (tone === 'bad') background = 'rgba(127,29,29,.94)'
    else if (tone === 'ok') background = 'rgba(20,83,45,.94)'
    note.style.background = background
    if (noteTimer !== null) window.clearTimeout(noteTimer)
    noteTimer = window.setTimeout(() => { note.hidden = true; noteTimer = null }, 3500)
  }

  function closeMenu(): void {
    menuOpen = false
    menu.hidden = true
    paint()
  }

  function openMenu(): void {
    if (busy) {
      showNote('切换进行中；可在菜单中取消，或等待完成', 'info')
      return
    }
    menuOpen = true
    menu.hidden = false
    paint()
    const current = normalizeMode(state?.mode)
    options.get(current)?.focus()
  }

  function toggleMenu(): void {
    if (menuOpen) closeMenu()
    else openMenu()
  }

  function stopPoll(): void {
    if (pollTimer !== null) window.clearInterval(pollTimer)
    pollTimer = null
  }

  function scheduleRetry(): void {
    if (!alive || unsupported || retryTimer !== null) return
    retryTimer = window.setTimeout(() => {
      retryTimer = null
      void load()
    }, 2000)
  }

  function startPoll(): void {
    stopPoll()
    pollTimer = window.setInterval(() => {
      if (!alive || !busy) { stopPoll(); return }
      void ipcRenderer.invoke(DESKTOP_IPC.dshModeStatus).then((next: ModeState) => {
        if (!alive || !busy) return
        state = next
        paint()
      }).catch(() => { /* the final begin result carries the error */ })
    }, 400)
  }

  async function load(): Promise<void> {
    if (!alive || loading || busy || unsupported) return
    loading = true
    try {
      const next = await ipcRenderer.invoke(DESKTOP_IPC.dshModeStatus) as ModeState
      if (!alive) return
      if (next.supported !== true || !['win32', 'darwin'].includes(String(next.platform))) {
        unsupported = true
        state = null
        dock.hidden = true
        stopPoll()
        return
      }
      state = next
      dock.hidden = false
      paint()
    } catch {
      if (!alive) return
      if (!state) dock.hidden = true
      scheduleRetry()
    } finally {
      loading = false
    }
  }

  async function cancel(): Promise<void> {
    try {
      const next = await ipcRenderer.invoke(DESKTOP_IPC.dshModeCancel) as ModeState
      state = next
      if (next.error === 'cancelled' || next.phase === 'idle') showNote('正在取消并回滚模式…', 'info')
      else showNote(String(next.detail || next.error || '取消失败'), 'bad')
    } catch (error) {
      showNote(String((error as Error)?.message ?? error), 'bad')
    }
  }

  async function launchLauncher(target: DshMode): Promise<boolean> {
    try {
      const result = await ipcRenderer.invoke(DESKTOP_IPC.dshModeLaunchLauncher, target) as { ok?: boolean; error?: string }
      if (result?.ok === true) {
        showNote('需要管理员权限，已打开启动器，请在启动器中确认。', 'info')
        return true
      }
      showNote(`无法打开启动器：${result?.error || '未知错误'}`, 'bad')
      return false
    } catch (error) {
      showNote(String((error as Error)?.message ?? error), 'bad')
      return false
    }
  }

  async function waitForTerminal(_target: DshMode): Promise<void> {
    const deadline = Date.now() + 30000
    while (alive && busy && Date.now() < deadline) {
      await new Promise(resolve => window.setTimeout(resolve, 350))
      const next = await ipcRenderer.invoke(DESKTOP_IPC.dshModeStatus) as ModeState
      state = next
      paint()
      if (next.phase === 'idle' || next.phase === 'degraded') return
      if (next.error && next.error !== 'operation-in-progress') return
    }
  }

  async function undoLast(): Promise<void> {
    if (busy) return
    busy = true
    pending = 'standard'
    paint()
    showNote('正在撤销上一次模式切换…', 'info')
    startPoll()
    try {
      const result = await ipcRenderer.invoke(IPC_UNDO) as ModeState
      state = result
      if (result?.accepted === true) {
        await waitForTerminal('standard')
        if (state?.phase === 'degraded' || state?.error) {
          showNote(String(state?.detail || state?.error || '撤销失败，已回滚'), 'bad')
        } else {
          showNote('已撤销，恢复「标准」模式', 'ok')
        }
      } else {
        showNote(String(result?.detail || result?.error || '没有可撤销的切换'), 'bad')
      }
    } catch (error) {
      showNote(String((error as Error)?.message ?? error), 'bad')
    } finally {
      busy = false
      pending = ''
      stopPoll()
      paint()
      void load()
    }
  }

  async function begin(target: DshMode): Promise<void> {
    if (busy) {
      await cancel()
      return
    }
    if (!state || state.supported !== true) {
      showNote('模式服务尚未就绪，正在重试…', 'info')
      void load()
      return
    }
    busy = true
    pending = target
    paint()
    showNote(`正在请求「${MODE_UI[target].label}」…`, 'info')
    startPoll()
    try {
      const accepted = await ipcRenderer.invoke(IPC_BEGIN, { mode: target, requestId: newRequestId() }) as ModeState
      state = accepted
      if (accepted.accepted !== true) {
        busy = false
        pending = ''
        stopPoll()
        paint()
        if (accepted.error === 'administrator-required') {
          await launchLauncher(target)
        } else if (accepted.error === 'queue-full') {
          showNote('队列已满，请等待当前切换完成', 'bad')
        } else {
          showNote(String(accepted.detail || accepted.error || '请求未被受理'), 'bad')
        }
        return
      }
      showNote(`已受理「${MODE_UI[target].label}」，正在应用…`, 'info')
      await waitForTerminal(target)
      if (state?.phase === 'degraded' || state?.error) {
        showNote(String(state?.detail || state?.error || '切换失败，已回滚'), 'bad')
      } else {
        showNote(`已切换到「${MODE_UI[target].label}」模式`, 'ok')
      }
    } catch (error) {
      showNote(String((error as Error)?.message ?? error), 'bad')
    } finally {
      busy = false
      pending = ''
      stopPoll()
      paint()
      void load()
    }
  }

  button.addEventListener('click', (event) => {
    event.stopPropagation()
    if (busy) {
      void cancel()
      return
    }
    toggleMenu()
  })
  menu.addEventListener('click', (event) => { event.stopPropagation() })
  document.addEventListener('click', () => { if (menuOpen) closeMenu() })
  document.addEventListener('keydown', (event) => {
    if (!menuOpen) return
    if (event.key === 'Escape') { closeMenu(); button.focus(); return }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const items = [...options.values()]
    const index = items.indexOf(document.activeElement as HTMLButtonElement)
    const delta = event.key === 'ArrowDown' ? 1 : -1
    items[(index + delta + items.length) % items.length]?.focus()
  })
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void load()
  })
  window.setInterval(() => { if (!document.hidden) void load() }, 5000)
  window.setInterval(() => { if (!document.hidden && undoDeadline > 0) paint() }, 500)

  const mount = (): void => {
    if (!alive || document.getElementById('dsh-client-mode-pill')) return
    document.documentElement.append(dock)
    dock.hidden = true
    paint()
    void load()
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true })
  else mount()
}
