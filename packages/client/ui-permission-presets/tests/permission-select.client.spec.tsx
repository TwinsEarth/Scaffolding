// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type {
  PermissionCatalog, PermissionSelection,
} from '@deepseek-ai/dsh-permission-presets/client'
import {
  PermissionSelect, type PermissionSelectProps,
} from '../src/client/PermissionSelect.tsx'
import type { PermissionCatalogState } from '../src/client/catalog.ts'
import { accessEn, accessZh } from '../src/client/locales.ts'
import { orderCurrentSessionOptions, presetConfirmationCopy, requiresPresetConfirmation } from '../src/client/presentation.ts'

afterEach(cleanup)

const CATALOG: PermissionCatalog = {
  defaultPreset: 'read-only', defaultOptions: [{ value: 'read-only', name: 'read-only' }, { value: 'workspace-write', name: 'workspace-write' }, { value: 'danger-full-access', name: 'danger-full-access' }],
  options: [
    { value: 'read-only', name: 'read-only' },
    { value: 'workspace-write', name: 'workspace-write' },
    { value: 'danger-full-access', name: 'danger-full-access' },
    {
      value: 'auto',
      name: 'Auto review',
      description: 'Host English Auto description',
    },
  ],
}

const t: PermissionSelectProps['t'] = makeTranslate(accessZh)

function setup(options: {
  selection?: PermissionSelection | undefined
  catalog?: PermissionCatalog | null
  locked?: boolean
  select?: (preset: string) => Promise<boolean>
  selectDetailed?: PermissionSelectProps['selectDetailed']
  loadTokenPolicy?: PermissionSelectProps['loadTokenPolicy']
  confirmTokenPolicy?: PermissionSelectProps['confirmTokenPolicy']
  t?: PermissionSelectProps['t']
} = {}) {
  const selection = createSnapshotStore<{ value: PermissionSelection | undefined }>({
    value: 'selection' in options ? options.selection : { currentValue: 'workspace-write' },
  })
  const catalog = createSnapshotStore<PermissionCatalogState>({
    value: options.catalog === undefined ? CATALOG : options.catalog,
  })
  const useProjection = (_key: string, selector?: (value: unknown) => unknown) =>
    bindSnapshotSelector(selection)(state => (selector ?? (value => value))(state.value))
  const select = vi.fn(options.select ?? (() => Promise.resolve(true)))
  const props = {
    locked: options.locked ?? false,
    useProjection,
    usePermissionCatalog: bindSnapshotSelector(catalog),
    select,
    ...(options.selectDetailed !== undefined ? { selectDetailed: options.selectDetailed } : {}),
    ...(options.loadTokenPolicy !== undefined ? { loadTokenPolicy: options.loadTokenPolicy } : {}),
    ...(options.confirmTokenPolicy !== undefined ? { confirmTokenPolicy: options.confirmTokenPolicy } : {}),
    t: options.t ?? t,
  } as PermissionSelectProps
  const view = render(<PermissionSelect {...props} />)
  return { catalog, props, select, selection, view }
}

function trigger(): HTMLButtonElement {
  return screen.getByRole('button', { name: /^访问模式/ }) as HTMLButtonElement
}

describe('PermissionSelect', () => {
  it('renders only when both the Session selection and process catalog exist', () => {
    const missingSelection = setup({ selection: undefined })
    expect(missingSelection.view.container.innerHTML).toBe('')
    cleanup()
    const missingCatalog = setup({ catalog: null })
    expect(missingCatalog.view.container.innerHTML).toBe('')
  })

  it('renders process options and submits an ordinary choice optimistically', async () => {
    const submitted = Promise.withResolvers<boolean>()
    const { select } = setup({
      selection: { currentValue: 'read-only' },
      select: () => submitted.promise,
    })
    expect(trigger().textContent).toBe('仅可查看')
    expect([...trigger().querySelectorAll('svg')]
      .every(icon => icon.closest('[aria-hidden="true"]') !== null)).toBe(true)

    fireEvent.click(trigger())
    expect(screen.getAllByRole('menuitem').map(item => item.textContent))
      .toEqual(['仅可查看', '工作区内修改', '完全权限', '自动审查EXP'])
    fireEvent.click(screen.getByRole('menuitem', { name: '工作区内修改' }))

    expect(select).toHaveBeenCalledExactlyOnceWith('workspace-write')
    expect(trigger().textContent).toBe('工作区内修改')
    expect(trigger().disabled).toBe(true)
    submitted.resolve(true)
    await act(async () => { await submitted.promise })
    expect(trigger().disabled).toBe(false)
  })

  it('preserves host labels and ignores the already-current row', () => {
    const catalog: PermissionCatalog = {
      defaultPreset: 'read-only', defaultOptions: [{ value: 'read-only', name: 'read-only' }, { value: 'workspace-write', name: 'workspace-write' }, { value: 'danger-full-access', name: 'danger-full-access' }],
      options: [
        { value: 'workspace-write', name: 'Project Files' },
        { value: 'danger-full-access', name: 'Operator Mode' },
        { value: 'custom-mode', name: 'custom-mode' },
        { value: '__proto__', name: '__proto__' },
      ],
    }
    const { select } = setup({ catalog })
    expect(trigger().textContent).toBe('Project Files')
    fireEvent.click(trigger())
    expect(screen.getAllByRole('menuitem').map(item => item.textContent))
      .toEqual(['Project Files', 'Operator Mode', 'Custom Mode', '__proto__'])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Project Files' }))
    expect(select).not.toHaveBeenCalled()
  })

  it('closes an open menu on an outside pointer', () => {
    setup()
    fireEvent.click(trigger())
    expect(screen.getAllByRole('menuitem')).toHaveLength(4)
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menuitem')).toBeNull()
  })

  it('requires and resets explicit acknowledgement for Full access', async () => {
    const { select } = setup()
    const open = () => {
      fireEvent.click(trigger())
      fireEvent.click(screen.getByRole('menuitem', { name: '完全权限' }))
    }
    open()
    const enable = screen.getByRole<HTMLButtonElement>('button', { name: '启用完全权限' })
    expect(enable.disabled).toBe(true)
    fireEvent.click(screen.getByRole('checkbox', { name: '我已了解风险，并愿意继续' }))
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(select).not.toHaveBeenCalled()

    open()
    expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(false)
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '启用完全权限' }))
    expect(select).toHaveBeenCalledExactlyOnceWith('danger-full-access')
    await act(async () => {})
  })

  it('marks Auto experimental and uses the current-session risk copy', async () => {
    const { select, selection } = setup()
    fireEvent.click(trigger())
    const autoOption = screen.getByRole('menuitem', { name: '自动审查 EXP' })
    const autoGlyph = autoOption.querySelector('svg[aria-hidden="true"]')
    expect(autoGlyph).not.toBeNull()
    expect(autoGlyph!.innerHTML)
      .not.toBe(screen.getByRole('menuitem', { name: '完全权限' }).querySelector('svg')!.innerHTML)
    fireEvent.click(autoOption)

    const dialog = screen.getByRole('dialog', { name: '确认启用自动审查（实验）？' })
    expect(dialog.textContent).toContain('不使用沙箱')
    expect(dialog.textContent).toContain('误放行或误拒绝')
    fireEvent.click(screen.getByRole('checkbox', { name: '我已了解这些风险，并愿意继续' }))
    fireEvent.click(screen.getByRole('button', { name: '启用自动审查' }))
    expect(select).toHaveBeenCalledExactlyOnceWith('auto')
    act(() => { selection.set({ value: { currentValue: 'auto' } }) })
    await act(async () => {})

    expect(trigger().getAttribute('aria-label')).toBe('访问模式，当前：自动审查')
    expect(trigger().textContent).toBe('自动审查')
    expect(trigger().querySelectorAll('svg[aria-hidden="true"]')).toHaveLength(2)
    expect(trigger().getAttribute('title')).toBe('无沙箱运行；每次原生工具调用和 PTC 内层调用前由同一模型进行实验性审查。')
  })

  it('revokes open UI when locked or either source disappears', () => {
    const locked = setup()
    fireEvent.click(trigger())
    fireEvent.click(screen.getByRole('menuitem', { name: '完全权限' }))
    locked.view.rerender(<PermissionSelect {...locked.props} locked />)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(trigger().disabled).toBe(true)

    cleanup()
    const vanished = setup()
    fireEvent.click(trigger())
    act(() => { vanished.catalog.set({ value: null }) })
    expect(vanished.view.container.innerHTML).toBe('')

    cleanup()
    const missingSelection = setup()
    fireEvent.click(trigger())
    act(() => { missingSelection.selection.set({ value: undefined }) })
    expect(missingSelection.view.container.innerHTML).toBe('')
  })

  it('revokes Auto confirmation and its optimistic label when the catalog withdraws it', async () => {
    const submitted = Promise.withResolvers<boolean>()
    const { catalog, select, selection } = setup({ select: () => submitted.promise })
    const withoutAuto = { ...CATALOG, options: CATALOG.options.filter(option => option.value !== 'auto') }
    const chooseAuto = () => {
      fireEvent.click(trigger())
      fireEvent.click(screen.getByRole('menuitem', { name: '自动审查 EXP' }))
    }
    try {
      chooseAuto()
      fireEvent.click(screen.getByRole('checkbox'))
      act(() => { catalog.set({ value: withoutAuto }) })
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(select).not.toHaveBeenCalled()
      expect(trigger().disabled).toBe(false)

      act(() => { catalog.set({ value: CATALOG }) })
      expect(screen.queryByRole('dialog')).toBeNull()
      chooseAuto()
      expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(false)
      fireEvent.click(screen.getByRole('checkbox'))
      fireEvent.click(screen.getByRole('button', { name: '启用自动审查' }))
      expect(select).toHaveBeenCalledExactlyOnceWith('auto')
      expect(trigger().textContent).toBe('自动审查')

      act(() => {
        selection.set({ value: { currentValue: 'danger-full-access' } })
        catalog.set({ value: withoutAuto })
      })
      expect(trigger().textContent).toBe('完全权限')
      expect(trigger().disabled).toBe(true)
    } finally {
      submitted.resolve(false)
      await act(async () => { await submitted.promise })
    }
    expect(trigger().disabled).toBe(false)
  })

  it('falls back to an unknown current value and clears a rejected optimistic choice', async () => {
    const select = vi.fn(() => Promise.reject(new Error('rejected')))
    const { selection } = setup({ selection: { currentValue: 'custom' }, select })
    expect(trigger().textContent).toBe('Custom')
    expect(trigger().querySelectorAll('svg')).toHaveLength(1)

    fireEvent.click(trigger())
    fireEvent.click(screen.getByRole('menuitem', { name: '工作区内修改' }))
    expect(trigger().textContent).toBe('工作区内修改')
    await act(async () => {})
    expect(trigger().textContent).toBe('Custom')
    act(() => { selection.set({ value: { currentValue: 'workspace-write' } }) })
    expect(trigger().textContent).toBe('工作区内修改')
  })
})

describe('Agent Universe PermissionSelect fifth item', () => {
  const FIVE_CATALOG: PermissionCatalog = {
    ...CATALOG,
    options: [
      { value: 'agent-universe', name: 'agent-universe' },
      ...CATALOG.options,
    ],
  }

  it('renders agent-universe right after auto with OS badge and its own icon, never inside defaultOptions', () => {
    setup({ catalog: FIVE_CATALOG })
    expect(FIVE_CATALOG.defaultOptions.map(option => option.value)).not.toContain('agent-universe')
    fireEvent.click(trigger())
    const items = screen.getAllByRole('menuitem')
    expect(items.map(item => item.textContent)).toEqual([
      '仅可查看', '工作区内修改', '完全权限', '自动审查EXP', '智能体宇宙OS',
    ])
    const universeItem = screen.getByRole('menuitem', { name: '智能体宇宙 OS' })
    expect(universeItem.getAttribute('aria-checked')).not.toBe('true')
    const svgOf = (item: HTMLElement) => item.querySelector('svg')?.innerHTML
    expect(svgOf(universeItem)).toBeTruthy()
    expect(svgOf(universeItem)).not.toBe(svgOf(items[3]!))
    expect(svgOf(universeItem)).not.toBe(svgOf(items[2]!))
  })

  it('gates enable behind acknowledgement, writes nothing on cancel, and submits real agent-universe on confirm', async () => {
    const selectDetailed = vi.fn(async () => ({ ok: true }))
    const { select } = setup({ catalog: FIVE_CATALOG, selectDetailed })

    // Cancel path: zero switch submissions.
    fireEvent.click(trigger())
    fireEvent.click(screen.getByRole('menuitem', { name: '智能体宇宙 OS' }))
    const dialog = screen.getByRole('dialog', { name: '确认进入智能体宇宙？' })
    const enable = within(dialog).getByRole('button', { name: '确认并启用智能体宇宙' }) as HTMLButtonElement
    expect(enable.disabled).toBe(true)
    expect(dialog.textContent).toContain('1000 万')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog', { name: '确认进入智能体宇宙？' })).toBeNull()
    expect(selectDetailed).not.toHaveBeenCalled()
    expect(select).not.toHaveBeenCalled()

    // Confirm path submits the exact preset string, never danger-full-access.
    fireEvent.click(trigger())
    fireEvent.click(screen.getByRole('menuitem', { name: '智能体宇宙 OS' }))
    const dialog2 = screen.getByRole('dialog', { name: '确认进入智能体宇宙？' })
    fireEvent.click(within(dialog2).getByRole('checkbox', { name: accessZh['universe.confirm.acknowledge'] }))
    const enable2 = within(dialog2).getByRole('button', { name: '确认并启用智能体宇宙' }) as HTMLButtonElement
    expect(enable2.disabled).toBe(false)
    fireEvent.click(enable2)

    await vi.waitFor(() => { expect(selectDetailed).toHaveBeenCalledTimes(1) })
    expect(selectDetailed).toHaveBeenCalledWith('agent-universe')
    expect(select).not.toHaveBeenCalled()
    await vi.waitFor(() => { expect(trigger().textContent).toContain('智能体宇宙') })
    expect(trigger().getAttribute('title')).toBe(accessZh['universe.description'])
  })

  it('opens Token/Network precheck guidance on refusal and closes it with zero extra permission writes', async () => {
    const selectDetailed = vi.fn(async () => ({
      ok: false,
      code: 'AGENTOS_TOKEN_UNCONFIGURED',
      message: 'Token 智能尚未人工确认，主 Agent 模型请求为 0',
    }))
    const { select } = setup({ catalog: FIVE_CATALOG, selectDetailed })

    fireEvent.click(trigger())
    fireEvent.click(screen.getByRole('menuitem', { name: '智能体宇宙 OS' }))
    const dialog = screen.getByRole('dialog', { name: '确认进入智能体宇宙？' })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: accessZh['universe.confirm.acknowledge'] }))
    fireEvent.click(within(dialog).getByRole('button', { name: '确认并启用智能体宇宙' }))

    const guide = await screen.findByRole('dialog', { name: '智能体宇宙前置检查未通过' })
    expect(guide.textContent).toContain('[AGENTOS_TOKEN_UNCONFIGURED] Token 智能尚未人工确认，主 Agent 模型请求为 0')
    expect(guide.textContent).toContain('10,000,000')
    expect(guide.textContent).toContain('NetworkConsent')
    expect(guide.textContent).toContain('credits/quota')

    const closeButtons = within(guide).getAllByRole('button', { name: '关闭' })
    fireEvent.click(closeButtons.at(-1)!)
    await vi.waitFor(() => { expect(screen.queryByRole('dialog', { name: '智能体宇宙前置检查未通过' })).toBeNull() })
    expect(selectDetailed).toHaveBeenCalledTimes(1)
    expect(select).not.toHaveBeenCalled()
    expect(trigger().textContent).toContain('工作区内修改')
  })

  it('confirms the host Token policy from the guide dialog and then retries Agent Universe entry', async () => {
    const defaults = {
      mode: 'balanced' as const,
      dailyLimit: 10_000_000,
      taskLimit: 1_000_000,
      outputReserve: 8192,
      allowModelUpgrade: false,
      defaultProvider: 'deepseek-official',
      defaultModel: 'deepseek-flash',
    }
    const unconfigured = {
      state: 'unconfigured' as const,
      confirmed: false,
      config: defaults,
      confirmedAt: null,
      configHash: null,
      defaults,
    }
    const confirmed = {
      ...unconfigured,
      state: 'confirmed' as const,
      confirmed: true,
      confirmedAt: '2026-12-24T00:00:00.000Z',
      configHash: 'hash',
      config: { ...defaults, mode: 'economy' as const, dailyLimit: 5_000_000 },
    }
    const selectDetailed = vi.fn()
      .mockResolvedValueOnce({ ok: false, code: 'AGENTOS_TOKEN_UNCONFIGURED', message: 'Token 智能尚未人工确认，主 Agent 模型请求为 0' })
      .mockResolvedValueOnce({ ok: true })
    const loadTokenPolicy = vi.fn(async () => unconfigured)
    const confirmTokenPolicy = vi.fn(async () => confirmed)
    const { select } = setup({
      catalog: FIVE_CATALOG, selectDetailed, loadTokenPolicy, confirmTokenPolicy,
    })

    fireEvent.click(trigger())
    fireEvent.click(screen.getByRole('menuitem', { name: '智能体宇宙 OS' }))
    const dialog = screen.getByRole('dialog', { name: '确认进入智能体宇宙？' })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: accessZh['universe.confirm.acknowledge'] }))
    fireEvent.click(within(dialog).getByRole('button', { name: '确认并启用智能体宇宙' }))

    const guide = await screen.findByRole('dialog', { name: '智能体宇宙前置检查未通过' })
    const group = await within(guide).findByRole('group', { name: accessZh['universe.token.title'] })
    await vi.waitFor(() => {
      expect(within(group).getByLabelText(accessZh['universe.token.dailyLimit'])).toHaveProperty('disabled', false)
    })
    expect(loadTokenPolicy).toHaveBeenCalledTimes(1)
    expect(within(group).getByLabelText(accessZh['universe.token.dailyLimit'])).toHaveProperty('value', '10000000')
    expect(within(group).getByLabelText(accessZh['universe.token.taskLimit'])).toHaveProperty('value', '1000000')
    expect(within(group).getByLabelText(accessZh['universe.token.outputReserve'])).toHaveProperty('value', '8192')
    expect(group.textContent).toContain('deepseek-official / deepseek-flash')

    const confirm = within(guide).getByRole<HTMLButtonElement>('button', { name: accessZh['universe.token.confirm'] })
    expect(confirm.disabled).toBe(true)
    fireEvent.change(within(group).getByLabelText(accessZh['universe.token.mode']), { target: { value: 'economy' } })
    fireEvent.change(within(group).getByLabelText(accessZh['universe.token.dailyLimit']), { target: { value: '5000000' } })
    fireEvent.click(within(group).getByRole('checkbox', { name: accessZh['universe.token.acknowledge'] }))
    expect(confirm.disabled).toBe(false)
    fireEvent.click(confirm)

    await vi.waitFor(() => { expect(confirmTokenPolicy).toHaveBeenCalledTimes(1) })
    expect(confirmTokenPolicy).toHaveBeenCalledWith({
      mode: 'economy',
      dailyLimit: 5_000_000,
      taskLimit: 1_000_000,
      outputReserve: 8192,
      allowModelUpgrade: false,
      defaultProvider: 'deepseek-official',
      defaultModel: 'deepseek-flash',
    })
    await vi.waitFor(() => { expect(selectDetailed).toHaveBeenCalledTimes(2) })
    expect(selectDetailed).toHaveBeenNthCalledWith(1, 'agent-universe')
    expect(selectDetailed).toHaveBeenNthCalledWith(2, 'agent-universe')
    await vi.waitFor(() => { expect(screen.queryByRole('dialog', { name: '智能体宇宙前置检查未通过' })).toBeNull() })
    expect(select).not.toHaveBeenCalled()
  })

  it('rejects invalid Token numbers locally and keeps the guide open after a host confirmation refusal', async () => {
    const defaults = {
      mode: 'balanced' as const,
      dailyLimit: 10_000_000,
      taskLimit: 1_000_000,
      outputReserve: 8192,
      allowModelUpgrade: false,
      defaultProvider: 'deepseek-official',
      defaultModel: 'deepseek-flash',
    }
    const unconfigured = {
      state: 'unconfigured' as const,
      confirmed: false,
      config: defaults,
      confirmedAt: null,
      configHash: null,
      defaults,
    }
    const selectDetailed = vi.fn(async () => ({
      ok: false,
      code: 'AGENTOS_TOKEN_UNCONFIGURED',
      message: 'Token 智能尚未人工确认，主 Agent 模型请求为 0',
    }))
    const confirmTokenPolicy = vi.fn(async () => {
      const error = new Error('Daily and per-task token limits must be positive safe integers') as Error & { code?: string }
      error.code = 'AGENTOS_TOKEN_CONFIG_INVALID'
      throw error
    })
    setup({
      catalog: FIVE_CATALOG,
      selectDetailed,
      loadTokenPolicy: vi.fn(async () => unconfigured),
      confirmTokenPolicy,
    })

    fireEvent.click(trigger())
    fireEvent.click(screen.getByRole('menuitem', { name: '智能体宇宙 OS' }))
    const dialog = screen.getByRole('dialog', { name: '确认进入智能体宇宙？' })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: accessZh['universe.confirm.acknowledge'] }))
    fireEvent.click(within(dialog).getByRole('button', { name: '确认并启用智能体宇宙' }))
    const guide = await screen.findByRole('dialog', { name: '智能体宇宙前置检查未通过' })
    const group = await within(guide).findByRole('group', { name: accessZh['universe.token.title'] })
    await vi.waitFor(() => {
      expect(within(group).getByLabelText(accessZh['universe.token.dailyLimit'])).toHaveProperty('disabled', false)
    })
    fireEvent.click(within(group).getByRole('checkbox', { name: accessZh['universe.token.acknowledge'] }))
    fireEvent.change(within(group).getByLabelText(accessZh['universe.token.dailyLimit']), { target: { value: '0' } })
    fireEvent.click(within(guide).getByRole('button', { name: accessZh['universe.token.confirm'] }))
    expect(within(group).getByRole('alert').textContent).toBe(accessZh['universe.token.invalidNumber'])
    expect(confirmTokenPolicy).not.toHaveBeenCalled()

    fireEvent.change(within(group).getByLabelText(accessZh['universe.token.dailyLimit']), { target: { value: '5000000' } })
    fireEvent.click(within(guide).getByRole('button', { name: accessZh['universe.token.confirm'] }))
    await vi.waitFor(() => { expect(confirmTokenPolicy).toHaveBeenCalledTimes(1) })
    expect((await within(group).findByRole('alert')).textContent).toContain('[AGENTOS_TOKEN_CONFIG_INVALID]')
    expect(selectDetailed).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('dialog', { name: '智能体宇宙前置检查未通过' })).toBeTruthy()
  })

  it('renders English label, badge, confirmation, and guide copy under English dictionary', async () => {
    const selectDetailed = vi.fn(async () => ({
      ok: false,
      code: 'AGENTOS_NETWORK_CONSENT_REQUIRED',
      message: 'Cross-user network is not enabled by NetworkConsent',
    }))
    setup({ catalog: FIVE_CATALOG, selectDetailed, t: makeTranslate(accessEn) })

    fireEvent.click(screen.getByRole('button', { name: /^Access mode/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Agent Universe OS' }))
    const dialog = screen.getByRole('dialog', { name: 'Enter Agent Universe?' })
    expect(dialog.textContent).toContain('10M tokens/day')
    fireEvent.click(within(dialog).getByRole('checkbox', { name: accessEn['universe.confirm.acknowledge'] }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Enable Agent Universe' }))

    const guide = await screen.findByRole('dialog', { name: accessEn['universe.guide.title'] })
    expect(guide.textContent).toContain('[AGENTOS_NETWORK_CONSENT_REQUIRED] Cross-user network is not enabled by NetworkConsent')
    expect(guide.textContent).toContain('deepseek-official / deepseek-flash')
  })

  it('keeps pure helpers total and deterministic without prototype key collisions', () => {
    const noneAuto = orderCurrentSessionOptions([{ value: 'read-only' }, { value: 'agent-universe' }])
    expect(noneAuto.map(o => o.value)).toEqual(['read-only', 'agent-universe'])
    const noUniverse = orderCurrentSessionOptions([{ value: 'agent-universe' }, { value: 'auto' }].filter(o => o.value !== 'agent-universe'))
    expect(noUniverse.map(o => o.value)).toEqual(['auto'])
    expect(orderCurrentSessionOptions([{ value: '__proto__' }, { value: 'auto' }, { value: 'agent-universe' }]).map(o => o.value))
      .toEqual(['__proto__', 'auto', 'agent-universe'])
    expect(requiresPresetConfirmation('agent-universe')).toBe(true)
    expect(requiresPresetConfirmation('workspace-write')).toBe(false)
    expect(presetConfirmationCopy('agent-universe', makeTranslate(accessEn))?.confirmLabel).toBe('Enable Agent Universe')
    expect(presetConfirmationCopy('workspace-write', makeTranslate(accessEn))).toBeUndefined()
  })
})
