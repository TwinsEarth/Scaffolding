// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.1.4 menu model tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildModeMenu,
  menuKeyAction,
  initialMenuFocus,
  menuAriaLabel,
  MODE_MENU_LABELS,
  MODE_MENU_HINTS,
} from '../client-mode/mode-menu.ts'

test('all three modes are directly reachable, not a cycle', () => {
  const menu = buildModeMenu({ supported: true, phase: 'idle', mode: 'standard' })
  assert.deepEqual(menu.items.map((item) => item.mode), ['standard', 'performance', 'hibernate'])
  assert.deepEqual(menu.items.map((item) => item.label), ['标准', '性能', '休眠'])
  assert.ok(menu.items.every((item) => item.disabled === false))
  assert.equal(menu.items.filter((item) => item.checked).length, 1)
  assert.equal(menu.items.find((item) => item.checked).mode, 'standard')
})

test('degraded keeps the menu and adds an explicit recovery row', () => {
  const menu = buildModeMenu({ supported: true, phase: 'degraded', mode: 'standard' })
  assert.equal(menu.degraded, true)
  assert.equal(menu.items.length, 3, 'degraded must not remove the three modes')
  assert.ok(menu.items.every((item) => item.checked === false), 'no mode may look active while degraded')
  assert.deepEqual(menu.recovery, { label: '恢复到标准模式', action: 'recover', disabled: false })
  assert.match(menuAriaLabel(menu), /状态异常/)
})

test('busy disables selection but keeps the list readable', () => {
  const menu = buildModeMenu({ supported: true, phase: 'applying', mode: 'performance', queueDepth: 2 })
  assert.equal(menu.busy, true)
  assert.equal(menu.queueDepth, 2)
  assert.ok(menu.items.every((item) => item.disabled === true))
  assert.match(menuAriaLabel(menu), /正在切换/)
})

test('unsupported platform hides nothing but disables everything', () => {
  const menu = buildModeMenu({ supported: false, phase: 'idle' })
  assert.ok(menu.items.every((item) => item.disabled === true))
  assert.equal(menu.recovery, null)
})

test('keyboard navigation wraps and supports Home/End', () => {
  assert.deepEqual(menuKeyAction('ArrowDown', 2, 3), { type: 'focus', index: 0 })
  assert.deepEqual(menuKeyAction('ArrowUp', 0, 3), { type: 'focus', index: 2 })
  assert.deepEqual(menuKeyAction('Home', 2, 3), { type: 'focus', index: 0 })
  assert.deepEqual(menuKeyAction('End', 0, 3), { type: 'focus', index: 2 })
  assert.deepEqual(menuKeyAction('Enter', 1, 3), { type: 'select' })
  assert.deepEqual(menuKeyAction(' ', 1, 3), { type: 'select' })
  assert.deepEqual(menuKeyAction('Escape', 1, 3), { type: 'close' })
  assert.deepEqual(menuKeyAction('Tab', 1, 3), { type: 'none' })
  assert.deepEqual(menuKeyAction('ArrowDown', 0, 0), { type: 'none' })
})

test('initial focus prefers recovery when degraded and checked mode otherwise', () => {
  const degraded = buildModeMenu({ supported: true, phase: 'degraded' })
  assert.equal(initialMenuFocus(degraded), 3, 'focus lands on the recovery row')
  const normal = buildModeMenu({ supported: true, phase: 'idle', mode: 'hibernate' })
  assert.equal(initialMenuFocus(normal), 2)
})

test('labels stay stable for tests and screen readers', () => {
  assert.equal(MODE_MENU_LABELS.standard, '标准')
  assert.equal(MODE_MENU_LABELS.performance, '性能')
  assert.equal(MODE_MENU_LABELS.hibernate, '休眠')
})

test('performance hint matches the phase-0 self-only contract', () => {
  assert.match(MODE_MENU_HINTS.performance, /仅提升 DSH 自身/)
  assert.match(MODE_MENU_HINTS.performance, /不挂起其他应用/)
  assert.match(MODE_MENU_HINTS.performance, /无需管理员/)
  assert.doesNotMatch(MODE_MENU_HINTS.performance, /挂起大窗口应用/)
})
