// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.1.4: pure menu model. The DOM layer only renders this; all reachability,
// disabled-state and degraded-recovery rules are testable without a browser.
import { MODE_IDS } from './mode-contract.ts'

export type ModeMenuKey =
  | 'ArrowDown' | 'ArrowRight' | 'ArrowUp' | 'ArrowLeft'
  | 'Home' | 'End' | 'Enter' | ' ' | 'Escape' | 'Tab'

export interface ModeMenuInput {
  supported?: boolean
  phase?: string
  mode?: string
  administrator?: boolean
  platform?: string
  queueDepth?: number
}

export interface ModeMenuItem {
  readonly mode: string
  readonly label: string
  readonly checked: boolean
  readonly disabled: boolean
  readonly hint: string
}

export interface ModeMenu {
  readonly items: readonly ModeMenuItem[]
  readonly degraded: boolean
  readonly busy: boolean
  readonly recovery: { readonly label: string; readonly action: 'recover'; readonly disabled: boolean } | null
  readonly queueDepth: number
}

export const MODE_MENU_LABELS = Object.freeze({
  standard: '标准',
  performance: '性能',
  hibernate: '休眠',
})

export const MODE_MENU_HINTS = Object.freeze({
  standard: '常规调度，不改变自身优先级，不挂起任何应用',
  performance: '仅提升 DSH 自身，不挂起其他应用，无需管理员',
  hibernate: '冻结 DSH 工作进程；可能需要管理员，可随时恢复',
})

/**
 * Build the three-state menu. All three modes stay visible at all times: the
 * v1.5.x cycle click could not reach a mode directly and cleared `degraded` by
 * accident. Degraded adds an explicit recovery row instead of mutating items.
 */
export function buildModeMenu(input: ModeMenuInput = {}): ModeMenu {
  const supported = input.supported === true
  const phase = String(input.phase ?? 'idle')
  const busy = phase === 'applying' || phase === 'accepted' || phase === 'rolling_back'
  const degraded = phase === 'degraded'
  const current = String(input.mode ?? 'standard')
  const queueDepth = Math.max(0, Number(input.queueDepth) || 0)

  const items = MODE_IDS.map((mode) => ({
    mode,
    label: MODE_MENU_LABELS[mode],
    checked: !degraded && current === mode,
    disabled: !supported || busy,
    hint: MODE_MENU_HINTS[mode],
  }))

  return {
    items,
    degraded,
    busy,
    recovery: degraded
      ? { label: '恢复到标准模式', action: 'recover' as const, disabled: !supported || busy }
      : null,
    queueDepth,
  }
}

/** Keyboard contract: arrows wrap, Home/End jump, Enter/Space selects, Esc closes. */
export function menuKeyAction(
  key: ModeMenuKey,
  index: number,
  count: number,
): { type: 'focus'; index: number } | { type: 'select' } | { type: 'close' } | { type: 'none' } {
  if (count <= 0) return { type: 'none' }
  const current = Math.min(Math.max(0, Number(index) || 0), count - 1)
  switch (key) {
    case 'ArrowDown':
    case 'ArrowRight':
      return { type: 'focus', index: (current + 1) % count }
    case 'ArrowUp':
    case 'ArrowLeft':
      return { type: 'focus', index: (current - 1 + count) % count }
    case 'Home':
      return { type: 'focus', index: 0 }
    case 'End':
      return { type: 'focus', index: count - 1 }
    case 'Enter':
    case ' ':
      return { type: 'select' }
    case 'Escape':
      return { type: 'close' }
    default:
      return { type: 'none' }
  }
}

export function initialMenuFocus(menu: ModeMenu): number {
  if (menu.recovery && !menu.recovery.disabled) return menu.items.length
  const checked = menu.items.findIndex((item) => item.checked)
  return checked >= 0 ? checked : 0
}

/** One-line screen-reader label; never says a mode is active while degraded. */
export function menuAriaLabel(menu: ModeMenu): string {
  if (menu.busy) return 'DSH 模式菜单，正在切换'
  if (menu.degraded) return 'DSH 模式菜单，当前状态异常，可恢复到标准模式'
  const active = menu.items.find((item) => item.checked)
  return `DSH 模式菜单，当前${active ? active.label : '标准'}模式`
}
