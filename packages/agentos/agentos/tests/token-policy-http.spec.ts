import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import type { TokenPolicyConfig } from '@deepseek-ai/dsh-agentos-token'
import { TokenPolicyStore } from '@deepseek-ai/dsh-agentos-token'
import {
  TOKEN_POLICY_CONFIRM_PATH,
  TOKEN_POLICY_PATH,
  createTokenPolicyRouteHandlers,
  registerTokenPolicyRoutes,
  type TokenPolicyHttpService,
  type TokenPolicyRoutePeer,
} from '../src/token-policy-http.ts'

class TestRequest {
  readonly method: string
  readonly headers: Record<string, string>
  private readonly body: Buffer

  constructor(options: { method?: string; contentType?: string; body?: string } = {}) {
    this.method = options.method ?? 'GET'
    this.headers = options.contentType === undefined ? {} : { 'content-type': options.contentType }
    this.body = Buffer.from(options.body ?? '', 'utf8')
  }

  resume(): void {}

  async *[Symbol.asyncIterator](): AsyncIterableIterator<Buffer> {
    if (this.body.byteLength > 0) yield this.body
  }
}

class TestResponse {
  statusCode = 200
  readonly headers = new Map<string, string | string[]>()
  body = ''

  setHeader(name: string, value: string | string[]): void {
    this.headers.set(name.toLowerCase(), value)
  }

  end(chunk?: string): void {
    this.body = chunk ?? ''
  }

  json(): Record<string, unknown> {
    return JSON.parse(this.body) as Record<string, unknown>
  }
}

const OWNER: TokenPolicyRoutePeer = { principal: { kind: 'owner' } }

function createService() {
  const store = new TokenPolicyStore()
  const confirmations: Array<Partial<TokenPolicyConfig> | undefined> = []
  const service: TokenPolicyHttpService = {
    tokenPolicyStore: store,
    confirmTokenPolicy: (patch = {}) => {
      confirmations.push(patch)
      return store.confirm(patch)
    },
  }
  return { store, confirmations, service }
}

async function call(
  handler: ReturnType<typeof createTokenPolicyRouteHandlers>['get' | 'confirm'],
  req: TestRequest,
  peer: TokenPolicyRoutePeer | null = OWNER,
): Promise<TestResponse> {
  const res = new TestResponse()
  const rawReq: unknown = req
  const rawRes: unknown = res
  await handler(rawReq as IncomingMessage, rawRes as ServerResponse, peer === null ? undefined : peer)
  return res
}

describe('AgentOS Token policy HTTP routes', () => {
  it('GET returns unconfigured defaults for the owner and refuses other peers/methods', async () => {
    const { service } = createService()
    const handlers = createTokenPolicyRouteHandlers(service)

    const res = await call(handlers.get, new TestRequest())
    expect(res.statusCode).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.json()).toMatchObject({
      state: 'unconfigured',
      confirmed: false,
      confirmedAt: null,
      configHash: null,
      defaults: {
        mode: 'balanced',
        dailyLimit: 10_000_000,
        taskLimit: 1_000_000,
        outputReserve: 8192,
        allowModelUpgrade: false,
        defaultProvider: 'deepseek-official',
        defaultModel: 'deepseek-flash',
      },
    })

    expect((await call(handlers.get, new TestRequest(), { principal: { kind: 'guest' } })).statusCode).toBe(403)
    expect((await call(handlers.get, new TestRequest(), null)).statusCode).toBe(403)
    const wrongMethod = await call(handlers.get, new TestRequest({ method: 'POST' }))
    expect(wrongMethod.statusCode).toBe(405)
    expect(wrongMethod.headers.get('allow')).toBe('GET')
  })

  it('POST confirm applies the validated patch, persists confirmed state, and excludes unknown keys', async () => {
    const { service, store, confirmations } = createService()
    const handlers = createTokenPolicyRouteHandlers(service)
    const res = await call(handlers.confirm, new TestRequest({
      method: 'POST',
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({
        patch: {
          mode: 'economy',
          dailyLimit: 5_000_000,
          taskLimit: 500_000,
          outputReserve: 4096,
          defaultProvider: 'deepseek-official',
          defaultModel: 'deepseek-flash',
          unexpectedField: 'ignored',
        },
      }),
    }))

    expect(res.statusCode).toBe(200)
    expect(store.isConfirmed()).toBe(true)
    expect(confirmations).toHaveLength(1)
    expect(confirmations[0]).toEqual({
      mode: 'economy',
      dailyLimit: 5_000_000,
      taskLimit: 500_000,
      outputReserve: 4096,
      defaultProvider: 'deepseek-official',
      defaultModel: 'deepseek-flash',
    })
    const payload = res.json()
    expect(payload).toMatchObject({
      state: 'confirmed',
      confirmed: true,
      config: {
        mode: 'economy',
        dailyLimit: 5_000_000,
        taskLimit: 500_000,
        outputReserve: 4096,
        allowModelUpgrade: false,
      },
    })
    expect(typeof payload['confirmedAt']).toBe('string')
    expect(typeof payload['configHash']).toBe('string')
    expect((payload['defaults'] as Record<string, unknown>)['dailyLimit']).toBe(10_000_000)

    const after = await call(handlers.get, new TestRequest())
    expect(after.json()).toMatchObject({ state: 'confirmed', confirmed: true, config: { dailyLimit: 5_000_000 } })
  })

  it('accepts a bare patch object and an empty body', async () => {
    const first = createService()
    const firstHandlers = createTokenPolicyRouteHandlers(first.service)
    const bare = await call(firstHandlers.confirm, new TestRequest({
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({ allowModelUpgrade: true }),
    }))
    expect(bare.statusCode).toBe(200)
    expect(bare.json()).toMatchObject({ state: 'confirmed', config: { allowModelUpgrade: true } })

    const second = createService()
    const secondHandlers = createTokenPolicyRouteHandlers(second.service)
    const empty = await call(secondHandlers.confirm, new TestRequest({
      method: 'POST',
      contentType: 'application/json',
      body: '',
    }))
    expect(empty.statusCode).toBe(200)
    expect(empty.json()).toMatchObject({ state: 'confirmed', config: { allowModelUpgrade: false, dailyLimit: 10_000_000 } })
  })

  it('returns typed errors for invalid config, malformed bodies, wrong content type, and non-owner calls', async () => {
    const { service, store } = createService()
    const handlers = createTokenPolicyRouteHandlers(service)

    const invalid = await call(handlers.confirm, new TestRequest({
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({ patch: { dailyLimit: 0 } }),
    }))
    expect(invalid.statusCode).toBe(400)
    expect(invalid.json()).toMatchObject({ code: 'AGENTOS_TOKEN_CONFIG_INVALID' })
    expect(store.isConfirmed()).toBe(false)

    const badJson = await call(handlers.confirm, new TestRequest({
      method: 'POST',
      contentType: 'application/json',
      body: '{not-json',
    }))
    expect(badJson.statusCode).toBe(400)
    expect(badJson.json()).toMatchObject({ code: 'bad-request' })

    const badPatch = await call(handlers.confirm, new TestRequest({
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({ patch: 'nope' }),
    }))
    expect(badPatch.statusCode).toBe(400)
    expect(badPatch.json()).toMatchObject({ code: 'bad-request' })

    const wrongType = await call(handlers.confirm, new TestRequest({
      method: 'POST',
      contentType: 'text/plain',
      body: '{}',
    }))
    expect(wrongType.statusCode).toBe(415)
    expect(wrongType.json()).toMatchObject({ code: 'unsupported-media-type' })

    const wrongMethod = await call(handlers.confirm, new TestRequest({ method: 'GET' }))
    expect(wrongMethod.statusCode).toBe(405)
    expect(wrongMethod.headers.get('allow')).toBe('POST')

    const forbidden = await call(handlers.confirm, new TestRequest({
      method: 'POST',
      contentType: 'application/json',
      body: '{}',
    }), { principal: { kind: 'guest' } })
    expect(forbidden.statusCode).toBe(403)
    expect(store.isConfirmed()).toBe(false)
  })

  it('returns 500 when confirmation fails unexpectedly without leaking internals', async () => {
    const { service } = createService()
    service.confirmTokenPolicy = vi.fn(() => { throw new Error('disk is full at /secret/path') })
    const handlers = createTokenPolicyRouteHandlers(service)
    const res = await call(handlers.confirm, new TestRequest({
      method: 'POST',
      contentType: 'application/json',
      body: '{}',
    }))
    expect(res.statusCode).toBe(500)
    expect(res.json()).toEqual({ code: 'INTERNAL_ERROR', message: 'Token policy confirmation failed' })
  })

  it('registers both exact owner route paths through optional webServer injection', () => {
    const routes: Array<{ path: string; auth: string; kind: string }> = []
    const disposers: Array<() => void> = []
    const { service } = createService()
    const fakeCtx = {
      inject: (deps: string[], callback: (webCtx: unknown) => void) => {
        expect(deps).toEqual(['webServer'])
        callback({
          get: (name: string) => name === 'webServer'
            ? {
              register: (route: { path: string; auth: string; kind: string }) => {
                routes.push(route)
                return () => {}
              },
            }
            : undefined,
          effect: (setup: () => () => void) => {
            disposers.push(setup())
            return () => {}
          },
        })
        return undefined
      },
    }
    registerTokenPolicyRoutes(fakeCtx as never, service)
    expect(routes.map(route => ({ path: route.path, auth: route.auth, kind: route.kind }))).toEqual([
      { path: TOKEN_POLICY_PATH, auth: 'required', kind: 'exact' },
      { path: TOKEN_POLICY_CONFIRM_PATH, auth: 'required', kind: 'exact' },
    ])
    expect(disposers).toHaveLength(2)
  })
})
