import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MODE_MENU_HINTS } from '../client-mode/mode-menu.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = fs.readFileSync(path.resolve(here, '..', 'preload-mode-pill.ts'), 'utf8')
const patch = fs.readFileSync(path.resolve(here, '..', 'patch-client-mode-pill.mjs'), 'utf8')

test('the pill uses the accepting begin channel, not the blocking set channel', () => {
  assert.match(source, /dshModeBegin/)
  assert.doesNotMatch(source, /DESKTOP_IPC\.dshModeSet/)
})

test('the pill no longer cycles modes on a one-second timer', () => {
  assert.doesNotMatch(source, /MODE_ORDER\[\(MODE_ORDER\.indexOf/)
  assert.doesNotMatch(source, /localTimer/)
  assert.doesNotMatch(source, /setTimeout\(\(\) => \{[\s\S]{0,120}commit\(/)
})

test('the pill exposes an accessible three-state menu', () => {
  assert.match(source, /role', 'menu'/)
  assert.match(source, /menuitemradio/)
  assert.match(source, /aria-expanded/)
  assert.match(source, /standard.*performance.*hibernate/s)
})

test('performance copy states the phase-0 zero-elevation contract', () => {
  assert.match(source, /MODE_MENU_HINTS/)
  assert.match(MODE_MENU_HINTS.performance, /不挂起其他应用/)
  assert.match(MODE_MENU_HINTS.performance, /无需管理员/)
})

test('the old non-administrator launcher detour is gone', () => {
  assert.doesNotMatch(source, /target !== 'standard' && state\.administrator !== true/)
})

test('a successful switch exposes a ten-second undo entry', () => {
  assert.match(source, /dshModeUndo/)
  assert.match(source, /dsh-client-mode-undo/)
  assert.match(source, /撤销/)
  assert.match(source, /remainingMs/)
  assert.match(patch, /dshModeUndo/)
  assert.match(patch, /controller\.undoLast/)
})
