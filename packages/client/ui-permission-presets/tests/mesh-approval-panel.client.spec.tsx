// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MeshApprovalPanel, type MeshApprovalPanelProps } from '../src/client/MeshApprovalPanel.tsx'
import { zh } from '../src/client/locales.ts'
import type { MeshApprovalView } from '../src/client/mesh-approval.ts'

const dictionary: Record<string, string> = zh
const t: MeshApprovalPanelProps['t'] = (key, params) => {
  const template = dictionary[key] ?? key
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = params[name]
    if (typeof value === 'string') return value
    if (typeof value === 'number' || typeof value === 'boolean') return String(value)
    return ''
  })
}

function approval(overrides: Partial<MeshApprovalView> = {}): MeshApprovalView {
  return {
    requestId: 'req-1',
    actionKind: 'priority-mode.change',
    actionDigest: '0123456789abcdef0123456789abcdef',
    riskClass: 'G2',
    originNodeId: 'win-main',
    sessionId: null,
    summary: 'priority mode -> performance',
    expiresAtMs: Date.UTC(2026, 11, 24, 12, 30),
    status: 'pending',
    decidedBy: null,
    decidedAt: null,
    consumedAt: null,
    ...overrides,
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function requestUrl(input: string | URL): string {
  return typeof input === 'string' ? input : input.toString()
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('MeshApprovalPanel', () => {
  it('lists pending approvals with digest and makes no POST on mount', async () => {
    const row = approval()
    const fetchMock = vi.fn((input: string | URL, init?: RequestInit) => {
      expect(init?.method).toBe('GET')
      expect(requestUrl(input)).toBe('api/agentos/mesh/approvals')
      return Promise.resolve(jsonResponse({ pendingCount: 1, approvals: [row] }))
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<MeshApprovalPanel t={t} />)

    expect(await screen.findByText('priority mode -> performance')).toBeTruthy()
    expect(screen.getByText('跨设备审批')).toBeTruthy()
    expect(screen.getByText('待审批：1')).toBeTruthy()
    expect(screen.getByText('优先模式切换')).toBeTruthy()
    expect(screen.getByText('来源设备: win-main')).toBeTruthy()
    const digest = screen.getByText('0123456789ab')
    expect(digest.getAttribute('title')).toBe(row.actionDigest)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true)
  })

  it('sends exactly one approve POST with an encoded id and disables row buttons while pending', async () => {
    let resolvePost: (response: Response) => void = () => {}
    const postPromise = new Promise<Response>((resolve) => { resolvePost = resolve })
    const fetchMock = vi.fn((_input: string | URL, init?: RequestInit) => {
      if (init?.method === 'GET') {
        return Promise.resolve(jsonResponse({
          pendingCount: 1,
          approvals: [approval({ requestId: 'req/with space' })],
        }))
      }
      return postPromise
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<MeshApprovalPanel t={t} />)
    const approve = await screen.findByRole('button', { name: '批准' })
    fireEvent.click(approve)

    await waitFor(() => {
      expect(screen.getByRole<HTMLButtonElement>('button', { name: '批准' }).disabled).toBe(true)
      expect(screen.getByRole<HTMLButtonElement>('button', { name: '拒绝' }).disabled).toBe(true)
      expect(screen.getByRole<HTMLButtonElement>('button', { name: '取消请求' }).disabled).toBe(true)
    })
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
    const postCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')
    expect(postCall).toBeDefined()
    if (postCall === undefined) return
    expect(requestUrl(postCall[0])).toBe('api/agentos/mesh/approvals/req%2Fwith%20space/approve')
    expect(postCall[1]?.credentials).toBe('same-origin')
    expect(postCall[1]?.body).toBe('{}')

    resolvePost(jsonResponse(approval({
      requestId: 'req/with space',
      status: 'approved',
      decidedBy: 'owner',
      decidedAt: '2026-12-24T12:00:00.000Z',
    })))
    await waitFor(() => {
      expect(screen.getByText('待审批：0')).toBeTruthy()
      expect(screen.getByText('暂无待审批请求')).toBeTruthy()
    })
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })

  it('routes deny and cancel to their own decision endpoints', async () => {
    const fetchMock = vi.fn((input: string | URL, init?: RequestInit) => {
      if (init?.method === 'GET') {
        return Promise.resolve(jsonResponse({
          pendingCount: 2,
          approvals: [
            approval({ requestId: 'req-deny', actionKind: 'shell.exec', summary: 'deny me' }),
            approval({ requestId: 'req-cancel', actionKind: 'unknown.action', summary: 'cancel me' }),
          ],
        }))
      }
      const url = requestUrl(input)
      const id = url.includes('req-deny') ? 'req-deny' : 'req-cancel'
      const status = url.endsWith('/deny') ? 'denied' : 'cancelled'
      return Promise.resolve(jsonResponse(approval({ requestId: id, status })))
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<MeshApprovalPanel t={t} />)
    expect(await screen.findByText('deny me')).toBeTruthy()
    expect(screen.getByText('unknown.action')).toBeTruthy()
    expect(screen.getByText('Shell 命令')).toBeTruthy()

    fireEvent.click(screen.getAllByRole('button', { name: '拒绝' })[0] as HTMLButtonElement)
    await waitFor(() => { expect(screen.queryByText('deny me')).toBeNull() })
    fireEvent.click(screen.getByRole('button', { name: '取消请求' }))
    await waitFor(() => { expect(screen.queryByText('cancel me')).toBeNull() })

    const posts = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([input]) => requestUrl(input))
    expect(posts).toEqual([
      'api/agentos/mesh/approvals/req-deny/deny',
      'api/agentos/mesh/approvals/req-cancel/cancel',
    ])
  })

  it('shows localized errors for list and decision failures and keeps the row', async () => {
    const fetchMock = vi.fn((_input: string | URL, init?: RequestInit) => {
      if (init?.method === 'GET') {
        return Promise.resolve(jsonResponse({ pendingCount: 1, approvals: [approval()] }))
      }
      return Promise.resolve(jsonResponse({ code: 'AGENTOS_APPROVAL_ALREADY_USED', message: 'already used' }, 409))
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<MeshApprovalPanel t={t} />)
    fireEvent.click(await screen.findByRole('button', { name: '批准' }))
    expect(await screen.findByText('提交审批决定失败')).toBeTruthy()
    expect(screen.getByText('priority mode -> performance')).toBeTruthy()
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)

    cleanup()
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse({ code: 'forbidden', message: 'owner only' }, 403))))
    render(<MeshApprovalPanel t={t} />)
    expect(await screen.findByText('加载审批列表失败')).toBeTruthy()
  })

  it('renders the empty state', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse({ pendingCount: 0, approvals: [] }))))
    render(<MeshApprovalPanel t={t} />)
    expect(await screen.findByText('暂无待审批请求')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '批准' })).toBeNull()
    expect(screen.getByText('待审批：0')).toBeTruthy()
  })

  it('renders summaries as plain text with no raw HTML injection', async () => {
    const hostile = '<img src=x onerror=alert(1)><script>alert(2)</script>'
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse({
      pendingCount: 1,
      approvals: [approval({ requestId: 'req-html', summary: hostile })],
    }))))
    const { container } = render(<MeshApprovalPanel t={t} />)
    expect(await screen.findByText(hostile)).toBeTruthy()
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('script')).toBeNull()
  })
})
