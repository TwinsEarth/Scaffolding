import { describe, expect, it } from 'vitest'
import {
  createDesktopMeshPriorityPort,
  type DesktopMeshPriorityPort,
  type DesktopPriorityController,
} from '../src/client-mode/mesh-priority-port.ts'

describe('desktop mesh priority-mode adapter (v3.2.1 Step 08)', () => {
  it('maps controller status into the structural port status', () => {
    const controller: DesktopPriorityController = {
      status: () => ({ supported: true, mode: 'performance', phase: 'idle', lastError: null }),
      beginMode: async () => ({ ok: true, accepted: true }),
    }
    const port: DesktopMeshPriorityPort = createDesktopMeshPriorityPort(controller)
    expect(port.status()).toEqual({ supported: true, mode: 'performance', phase: 'idle' })

    const unsupported = createDesktopMeshPriorityPort({
      status: () => ({ supported: false, mode: 'standard', phase: 'degraded', lastError: 'helper-missing' }),
      beginMode: async () => ({ ok: true, accepted: true }),
    })
    expect(unsupported.status()).toEqual({
      supported: false,
      mode: 'standard',
      phase: 'degraded',
      reason: 'helper-missing',
    })

    const legacy = createDesktopMeshPriorityPort({
      status: () => ({ mode: 'standard', phase: 'idle' }),
      beginMode: async () => ({ ok: true, accepted: true }),
    })
    expect(legacy.status()).toEqual({ supported: true, mode: 'standard', phase: 'idle' })
  })

  it('forwards begin to beginMode with mode and requestId without calling setMode or undoLast', async () => {
    const calls: string[] = []
    const controller: DesktopPriorityController = {
      status: () => ({ supported: true, mode: 'standard', phase: 'idle' }),
      beginMode: async (intent) => {
        calls.push(`beginMode:${intent.mode}:${intent.requestId}`)
        return {
          ok: true,
          accepted: true,
          operationId: 'op-7',
          requestId: intent.requestId,
          mode: intent.mode,
          phase: 'applying',
        }
      },
      setMode: async (mode) => {
        calls.push(`setMode:${mode}`)
        return { ok: true }
      },
    }
    const port = createDesktopMeshPriorityPort(controller)
    const result = await port.begin({ mode: 'performance', requestId: 'mapr_req-1' })
    expect(result).toMatchObject({ ok: true, accepted: true, requestId: 'mapr_req-1', mode: 'performance' })
    expect(calls).toEqual(['beginMode:performance:mapr_req-1'])
  })

  it('falls back to setMode only when beginMode is unavailable', async () => {
    const calls: string[] = []
    const controller: DesktopPriorityController = {
      status: () => ({ supported: true, mode: 'standard', phase: 'idle' }),
      setMode: async (mode) => {
        calls.push(`setMode:${mode}`)
        return { ok: true, mode }
      },
    }
    const port = createDesktopMeshPriorityPort(controller)
    expect((await port.status()).supported).toBe(false)
    const result = await port.begin({ mode: 'hibernate', requestId: 'mapr_req-2' })
    expect(result).toEqual({ ok: true, mode: 'hibernate' })
    expect(calls).toEqual(['setMode:hibernate'])
  })

  it('propagates controller rejection envelopes as coded errors', async () => {
    const controller: DesktopPriorityController = {
      status: () => ({ supported: true, mode: 'standard', phase: 'idle' }),
      beginMode: async () => ({
        ok: false,
        accepted: false,
        error: 'operation-in-progress',
        issues: [{ field: '$.mode', rule: 'busy' }],
      }),
    }
    const port = createDesktopMeshPriorityPort(controller)
    await expect(port.begin({ mode: 'performance', requestId: 'mapr_req-3' })).rejects.toMatchObject({
      message: 'priority mode controller rejected request: operation-in-progress',
      code: 'operation-in-progress',
      issues: [{ field: '$.mode', rule: 'busy' }],
    })
  })

  it('propagates thrown controller errors unchanged and forwards cancel', async () => {
    const thrown = Object.assign(new Error('io-failure'), { code: 'EIO' })
    const calls: string[] = []
    const controller: DesktopPriorityController = {
      status: () => ({ supported: true, mode: 'standard', phase: 'idle' }),
      beginMode: async () => {
        throw thrown
      },
      cancel: async () => {
        calls.push('cancel')
        return { ok: true, cancelled: true }
      },
    }
    const port = createDesktopMeshPriorityPort(controller)
    await expect(port.begin({ mode: 'performance', requestId: 'mapr_req-4' })).rejects.toBe(thrown)
    await expect(port.cancel?.()).resolves.toEqual({ ok: true, cancelled: true })
    expect(calls).toEqual(['cancel'])

    const noCancel = createDesktopMeshPriorityPort({
      status: () => ({ supported: true }),
      beginMode: async () => ({ ok: true, accepted: true }),
    })
    expect(Object.prototype.hasOwnProperty.call(noCancel, 'cancel')).toBe(false)
  })
})
