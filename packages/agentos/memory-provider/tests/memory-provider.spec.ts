import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { AgentMemorySystem } from '@deepseek-ai/dsh-agentos-memory'
import { describe, expect, it, onTestFinished } from 'vitest'
import MemoryFederationService, {
  AgentOsMemoryProvider,
  McpMemoryProvider,
  Mem0MemoryProvider,
  MemoryFederationError,
  RetainDbMemoryProvider,
  SupermemoryMemoryProvider,
  type McpToolCallClient,
  type MemoryFederationSkip,
  type MemoryHttpRequest,
  type MemoryHttpResponse,
  type MemoryHttpTransport,
  type MemoryProvider,
  type MemoryProviderCapabilities,
  type MemoryProviderItem,
  type MemoryProviderScope,
  type MemoryProviderRetention,
} from '@deepseek-ai/dsh-memory-provider'

const TENANT = 'acme'
const DAY_MS = 86_400_000

function tempDir(prefix = 'memory-provider-'): string {
  const path = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => { rmSync(path, { recursive: true, force: true }) })
  return path
}

function scope(extra: Partial<MemoryProviderScope> = {}): MemoryProviderScope {
  return { tenantId: TENANT, userId: 'u1', projectId: 'p1', ...extra }
}

async function mount(config: Record<string, unknown> = {}): Promise<{ ctx: Context; federation: MemoryFederationService }> {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(MemoryFederationService, { builtin: false, ...config })
  return { ctx, federation: ctx.memoryFederation }
}

interface StaticProviderOptions {
  readonly id: string
  readonly local?: boolean
  readonly region?: string
  readonly priority?: number
  readonly retention?: MemoryProviderRetention
  readonly items?: readonly MemoryProviderItem[]
  readonly capabilities?: Partial<MemoryProviderCapabilities>
}

function staticProvider(options: StaticProviderOptions): MemoryProvider {
  const items = options.items ?? []
  const local = options.local ?? true
  const residency = { local, ...(options.region === undefined ? {} : { region: options.region }) }
  return {
    descriptor: {
      id: options.id,
      kind: 'native',
      vendor: options.id,
      capabilities: { recall: true, remember: true, forget: true, explain: true, ...options.capabilities },
      residency,
      ...(options.retention === undefined ? {} : { retention: options.retention }),
      priority: options.priority ?? 0,
    },
    async recall() { return { items } },
    async remember() { return { id: `${options.id}-new`, decision: 'created', reasons: ['fake'] } },
    async forget(request) { return { forgottenIds: request.ids === undefined ? [] : [...request.ids] } },
    async explain(request) {
      const found = items.find(item => item.id === request.id)
      if (found === undefined) return null
      return { id: found.id, content: found.content, residency, summary: `Held by ${options.id}` }
    },
  }
}

function recordingTransport(handler: (request: MemoryHttpRequest) => MemoryHttpResponse | Promise<MemoryHttpResponse>): {
  requests: MemoryHttpRequest[]
  transport: MemoryHttpTransport
} {
  const requests: MemoryHttpRequest[] = []
  const transport: MemoryHttpTransport = async (request) => {
    requests.push(request)
    return handler(request)
  }
  return { requests, transport }
}

function reasonsByProvider(skipped: readonly MemoryFederationSkip[]): Record<string, string> {
  return Object.fromEntries(skipped.map(item => [item.providerId, item.reason]))
}

describe('memory federation built-in AgentOS provider', () => {
  it('runs remember → recall → explain → forget through the default built-in provider', async () => {
    const { federation } = await mount({ tenantId: TENANT, builtin: true, builtinDataDir: tempDir() })
    expect(federation.providers().map(provider => provider.id)).toEqual(['agentos'])
    expect(federation.providers()[0]!.kind).toBe('builtin')
    expect(federation.providers()[0]!.residency).toEqual({ local: true })

    const written = await federation.remember({
      scope: scope(),
      content: 'The release checklist requires two verifiers before tagging.',
      tags: ['release'],
      factKey: 'release:verifiers',
    })
    expect(written.providerId).toBe('agentos')
    expect(written.decision).toBe('created')
    expect(written.id).toBeTruthy()

    const recalled = await federation.recall({ scope: scope(), query: 'release checklist verifiers' })
    expect(recalled.tenantId).toBe(TENANT)
    expect(recalled.skipped).toEqual([])
    expect(recalled.dropped).toBe(0)
    const item = recalled.items.find(entry => entry.content.includes('release checklist'))
    expect(item).toBeDefined()
    expect(item!.sources.map(source => source.providerId)).toEqual(['agentos'])
    expect(item!.factKey).toBe('release:verifiers')
    expect(item!.tags).toContain('release')
    expect(item!.score).toBeGreaterThan(0)

    const explained = await federation.explain({ scope: scope(), id: written.id! })
    expect(explained.found).toBe(true)
    expect(explained.providerId).toBe('agentos')
    expect(explained.content).toContain('release checklist')
    expect(explained.residency).toEqual({ local: true })
    expect(explained.provenance?.['factKey']).toBe('release:verifiers')

    const forgot = await federation.forget({ scope: scope(), ids: [written.id!], reason: 'test cleanup' })
    expect(forgot.forgottenCount).toBe(1)
    expect(forgot.byProvider['agentos']).toEqual([written.id])
    const after = await federation.recall({ scope: scope(), query: 'release checklist verifiers' })
    expect(after.items.some(entry => entry.content.includes('release checklist'))).toBe(false)
  })

  it('persists built-in memories across a service restart', async () => {
    const dataDir = tempDir()
    const first = new Context()
    onTestFinished(async () => { await first.fiber.dispose() })
    await first.plugin(MemoryFederationService, { tenantId: TENANT, builtin: true, builtinDataDir: dataDir })
    const written = await first.memoryFederation.remember({ scope: scope(), content: 'Persisted note about incident rotation' })
    await first.fiber.dispose()

    const second = new Context()
    onTestFinished(async () => { await second.fiber.dispose() })
    await second.plugin(MemoryFederationService, { tenantId: TENANT, builtin: true, builtinDataDir: dataDir })
    const result = await second.memoryFederation.recall({ scope: scope(), query: 'incident rotation' })
    expect(result.items.some(entry => entry.content === 'Persisted note about incident rotation')).toBe(true)
    const explained = await second.memoryFederation.explain({ scope: scope(), id: written.id! })
    expect(explained.found).toBe(true)
    expect(explained.providerId).toBe('agentos')
  })

  it('exposes the AgentOS kernel through a directly constructed provider', async () => {
    const system = new AgentMemorySystem({ dataDir: tempDir('memory-provider-kernel-') })
    const provider = new AgentOsMemoryProvider({ system, id: 'agentos-direct' })
    expect(provider.descriptor).toMatchObject({ id: 'agentos-direct', kind: 'builtin', vendor: 'agentos', residency: { local: true }, priority: 100 })
    const written = await provider.remember({ scope: scope(), content: 'Kernel direct write about backup retention' })
    expect(written.decision).toBe('created')
    expect(written.id).toBeTruthy()
    const recalled = await provider.recall({ scope: scope(), query: 'backup retention' })
    expect(recalled.items.some(item => item.content === 'Kernel direct write about backup retention')).toBe(true)
    const explained = await provider.explain({ scope: scope(), id: written.id! })
    expect(explained?.provenance).toMatchObject({ kind: 'semantic', status: 'active' })
    expect(await provider.explain({ scope: scope({ userId: 'other-user' }), id: written.id! })).toBeNull()
    const forgotten = await provider.forget({ scope: scope(), query: 'backup retention', reason: 'cleanup' })
    expect(forgotten.forgottenIds).toContain(written.id)
  })
})

describe('memory federation scope, registry and policy guards', () => {
  it('enforces tenant isolation, scope validity and registry errors', async () => {
    const { federation } = await mount({ tenantId: TENANT })
    await expect(federation.recall({ scope: scope({ tenantId: 'other' }), query: 'x' })).rejects.toMatchObject({ code: 'TENANT_MISMATCH' })
    await expect(federation.recall({ scope: scope({ userId: ' ' }), query: 'x' })).rejects.toMatchObject({ code: 'INVALID_SCOPE' })
    await expect(federation.recall({ scope: { tenantId: TENANT, userId: 'u1', projectId: '' }, query: 'x' })).rejects.toMatchObject({ code: 'INVALID_SCOPE' })
    await expect(federation.recall({ scope: scope({ visibility: 'shared' }), query: 'x' })).rejects.toMatchObject({ code: 'INVALID_SCOPE' })
    await expect(federation.remember({ scope: scope(), content: 'orphan write' })).rejects.toMatchObject({ code: 'PROVIDER_NOT_FOUND' })
    await expect(federation.explain({ scope: scope(), id: 'x' })).resolves.toMatchObject({ found: false, providerId: null })

    const first = federation.register(staticProvider({ id: 'p1' }))
    expect(() => federation.register(staticProvider({ id: 'p1' }))).toThrow(MemoryFederationError)
    expect(() => federation.register(staticProvider({ id: 'p1' }))).toThrow(/already registered/)
    expect(federation.providers().map(provider => provider.id)).toEqual(['p1'])
    first()
    expect(federation.providers()).toEqual([])
    const second = federation.register(staticProvider({ id: 'p1' }))
    expect(federation.unregister('p1')).toBe(true)
    expect(federation.unregister('p1')).toBe(false)
    second()
  })

  it('keeps private scopes off remote providers and enforces allowed regions', async () => {
    const { federation } = await mount({ tenantId: TENANT, allowedRegions: ['eu'] })
    federation.register(staticProvider({ id: 'local-memory', local: true, items: [{ id: 'l1', content: 'Local memory about deploy windows', score: 0.7 }] }))
    federation.register(staticProvider({ id: 'remote-eu', local: false, region: 'eu', items: [{ id: 'r1', content: 'EU memory about deploy windows', score: 0.8 }] }))
    federation.register(staticProvider({ id: 'remote-us', local: false, region: 'us', items: [{ id: 'r2', content: 'US memory about deploy windows', score: 0.95 }] }))
    federation.register(staticProvider({ id: 'remote-noregion', local: false, items: [{ id: 'r3', content: 'Undeclared memory about deploy windows', score: 0.9 }] }))

    const privateResult = await federation.recall({ scope: scope(), query: 'deploy windows' })
    expect(privateResult.items.map(item => item.content)).toEqual(['Local memory about deploy windows'])
    expect(reasonsByProvider(privateResult.skipped)).toEqual({
      'remote-eu': 'residency',
      'remote-us': 'residency',
      'remote-noregion': 'residency',
    })

    await expect(federation.remember({ scope: scope(), content: 'secret', providerId: 'remote-eu' })).rejects.toMatchObject({ code: 'RESIDENCY_DENIED' })
    await expect(federation.forget({ scope: scope(), reason: 'cleanup', providerId: 'remote-eu' })).rejects.toMatchObject({ code: 'RESIDENCY_DENIED' })

    const shared = scope({ visibility: 'shared', sharedNamespace: 'team-alpha' })
    const sharedResult = await federation.recall({ scope: shared, query: 'deploy windows' })
    expect(sharedResult.items.map(item => item.content).sort()).toEqual([
      'EU memory about deploy windows',
      'Local memory about deploy windows',
    ])
    expect(reasonsByProvider(sharedResult.skipped)).toEqual({
      'remote-us': 'residency',
      'remote-noregion': 'residency',
    })
    const written = await federation.remember({ scope: shared, content: 'shared eu note', providerId: 'remote-eu' })
    expect(written).toMatchObject({ providerId: 'remote-eu', id: 'remote-eu-new', decision: 'created', reasons: ['fake'] })
  })

  it('allows remote providers for private scopes only when explicitly configured', async () => {
    const { federation } = await mount({ tenantId: TENANT, allowRemotePrivate: true })
    federation.register(staticProvider({ id: 'remote', local: false, region: 'us', items: [{ id: 'r1', content: 'Remote private memory', score: 0.8 }] }))
    const result = await federation.recall({ scope: scope(), query: 'memory' })
    expect(result.items.map(item => item.content)).toEqual(['Remote private memory'])
    expect(result.skipped).toEqual([])
    const written = await federation.remember({ scope: scope(), content: 'private remote note', providerId: 'remote' })
    expect(written.providerId).toBe('remote')
  })

  it('drops expired and over-age items on federated recall', async () => {
    const now = Date.now()
    const recent = new Date(now - 60_000).toISOString()
    const twoDaysAgo = new Date(now - 2 * DAY_MS).toISOString()
    const ancient = '2020-01-01T00:00:00.000Z'
    const { federation } = await mount({ tenantId: TENANT, retentionMaxAgeDays: 365 })
    federation.register(staticProvider({
      id: 'aging',
      retention: { maxAgeDays: 30 },
      items: [
        { id: 'fresh', content: 'Fresh fact about caching', score: 0.9, updatedAt: recent },
        { id: 'expired', content: 'Expired fact about caching', score: 0.8, expiresAt: '2020-01-01T00:00:00.000Z' },
        { id: 'stale', content: 'Stale fact about caching', score: 0.7, updatedAt: ancient },
      ],
    }))
    const result = await federation.recall({ scope: scope(), query: 'caching' })
    expect(result.considered).toBe(3)
    expect(result.dropped).toBe(2)
    expect(result.items.map(item => item.content)).toEqual(['Fresh fact about caching'])

    const narrow = await mount({ tenantId: TENANT, retentionMaxAgeDays: 365 })
    narrow.federation.register(staticProvider({
      id: 'short',
      retention: { maxAgeDays: 1 },
      items: [{ id: 'x', content: 'Two day old fact', score: 1, updatedAt: twoDaysAgo }],
    }))
    const narrowed = await narrow.federation.recall({ scope: scope(), query: 'fact' })
    expect(narrowed.items).toHaveLength(0)
    expect(narrowed.dropped).toBe(1)
  })
})

describe('memory federation conflict resolution', () => {
  function twoVariants(extraConfig: Record<string, unknown>) {
    return mount({ tenantId: TENANT, ...extraConfig }).then(({ federation }) => {
      federation.register(staticProvider({
        id: 'primary',
        priority: 10,
        items: [{
          id: 'a1',
          content: 'Deploy target is staging',
          score: 0.8,
          confidence: 0.6,
          updatedAt: '2026-01-15T00:00:00.000Z',
          factKey: 'deploy:target',
        }],
      }))
      federation.register(staticProvider({
        id: 'secondary',
        priority: 5,
        items: [{
          id: 'b1',
          content: 'Deploy target is production',
          score: 0.7,
          confidence: 0.9,
          updatedAt: '2026-06-15T00:00:00.000Z',
          factKey: 'deploy:target',
        }],
      }))
      return federation
    })
  }

  it('resolves fact-key conflicts by provider priority by default and drops losers', async () => {
    const federation = await twoVariants({})
    const result = await federation.recall({ scope: scope(), query: 'deploy target' })
    expect(result.items.map(item => item.content)).toEqual(['Deploy target is staging'])
    expect(result.conflicts).toHaveLength(1)
    const conflict = result.conflicts[0]!
    expect(conflict).toMatchObject({ factKey: 'deploy:target', strategy: 'priority', resolved: true })
    expect(conflict.winner).toMatchObject({ providerId: 'primary', id: 'a1', content: 'Deploy target is staging' })
    expect(conflict.losers).toEqual([expect.objectContaining({ providerId: 'secondary', id: 'b1', content: 'Deploy target is production' })])
  })

  it('honours configured providerPriority over descriptor priority', async () => {
    const federation = await twoVariants({ providerPriority: ['secondary', 'primary'] })
    const result = await federation.recall({ scope: scope(), query: 'deploy target' })
    expect(result.items.map(item => item.content)).toEqual(['Deploy target is production'])
    expect(result.conflicts[0]!.winner.providerId).toBe('secondary')
  })

  it('resolves by recency and by confidence when configured', async () => {
    const byRecency = await (await twoVariants({ conflictResolution: 'recency' })).recall({ scope: scope(), query: 'deploy target' })
    expect(byRecency.items.map(item => item.content)).toEqual(['Deploy target is production'])
    expect(byRecency.conflicts[0]!.strategy).toBe('recency')

    const byConfidence = await (await twoVariants({ conflictResolution: 'confidence' })).recall({ scope: scope(), query: 'deploy target' })
    expect(byConfidence.items.map(item => item.content)).toEqual(['Deploy target is production'])
    expect(byConfidence.conflicts[0]!.strategy).toBe('confidence')
  })

  it('keeps every variant under the union strategy while still reporting the conflict', async () => {
    const federation = await twoVariants({ conflictResolution: 'union' })
    const result = await federation.recall({ scope: scope(), query: 'deploy target' })
    expect(result.items.map(item => item.content).sort()).toEqual(['Deploy target is production', 'Deploy target is staging'])
    expect(result.conflicts).toHaveLength(1)
    expect(result.conflicts[0]!.resolved).toBe(false)
    expect(result.conflicts[0]!.losers).toHaveLength(1)
  })
})

describe('memory federation provider isolation', () => {
  it('isolates failing, hanging and incapable providers', async () => {
    const { federation } = await mount({ tenantId: TENANT, providerTimeoutMs: 40 })
    federation.register(staticProvider({ id: 'healthy', items: [{ id: 'h1', content: 'Healthy provider memory', score: 0.5 }] }))
    federation.register(staticProvider({ id: 'readonly-metadata', capabilities: { recall: false, remember: false, forget: false, explain: false } }))
    federation.register({
      descriptor: {
        id: 'broken',
        kind: 'native',
        vendor: 'broken',
        capabilities: { recall: true, remember: true, forget: true, explain: true },
        residency: { local: true },
      },
      async recall() { throw new Error('boom') },
      async remember() { throw new Error('boom') },
      async forget() { throw new Error('boom') },
      async explain() { throw new Error('boom') },
    })
    federation.register({
      descriptor: {
        id: 'slow',
        kind: 'native',
        vendor: 'slow',
        capabilities: { recall: true, remember: true, forget: true, explain: true },
        residency: { local: true },
      },
      recall() { return new Promise(() => {}) },
      async remember() { return { id: null, decision: 'rejected' } },
      async forget() { return { forgottenIds: [] } },
      explain() { return new Promise(() => {}) },
    })

    const result = await federation.recall({ scope: scope(), query: 'memory' })
    expect(result.items.map(item => item.content)).toEqual(['Healthy provider memory'])
    expect(reasonsByProvider(result.skipped)).toEqual({
      'readonly-metadata': 'capability',
      broken: 'error',
      slow: 'timeout',
    })
    expect(result.skipped.find(item => item.providerId === 'broken')?.detail).toContain('boom')

    await expect(federation.remember({ scope: scope(), content: 'x', providerId: 'readonly-metadata' })).rejects.toMatchObject({ code: 'CAPABILITY_UNSUPPORTED' })
    await expect(federation.forget({ scope: scope(), reason: 'x', providerId: 'readonly-metadata' })).rejects.toMatchObject({ code: 'CAPABILITY_UNSUPPORTED' })

    const forget = await federation.forget({ scope: scope(), ids: ['h1'], reason: 'cleanup' })
    expect(forget.byProvider['healthy']).toEqual(['h1'])
    expect(forget.byProvider['slow']).toEqual([])
    expect(forget.forgottenCount).toBe(1)
    expect(reasonsByProvider(forget.skipped)).toEqual({
      'readonly-metadata': 'capability',
      broken: 'error',
    })

    // explain falls through failing providers and reports not-found instead of throwing
    const explained = await federation.explain({ scope: scope(), id: 'h1' })
    expect(explained).toMatchObject({ found: true, providerId: 'healthy', content: 'Healthy provider memory' })
  })
})

describe('MCP memory provider through the federation', () => {
  it('merges identical content across providers, explains and forgets through MCP tools', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = []
    const client: McpToolCallClient = {
      async callTool(name, args) {
        calls.push({ name, args })
        if (name === 'memory_add') return { id: 'm-1', decision: 'created' }
        if (name === 'memory_search') {
          return {
            items: [
              {
                id: 'm-1',
                content: '  deploy   FREEZE starts on Friday ',
                score: 0.92,
                confidence: 0.8,
                updatedAt: '2026-12-31T00:00:00.000Z',
                tags: ['mcp-tag'],
                factKey: 'deploy:freeze',
              },
              {
                id: 'm-2',
                content: 'Rollback requires release manager approval',
                score: 0.55,
                tags: ['release'],
              },
            ],
          }
        }
        if (name === 'memory_get') {
          if (args['id'] === 'm-2') {
            return { found: true, id: 'm-2', content: 'Rollback requires release manager approval', provenance: { origin: 'slack' } }
          }
          return { found: false }
        }
        if (name === 'memory_delete') return { forgottenIds: ['m-2'] }
        return {}
      },
    }
    const { federation } = await mount({ tenantId: TENANT, builtin: true, builtinDataDir: tempDir() })
    const mcp = new McpMemoryProvider({
      id: 'mem0-mcp',
      vendor: 'mem0',
      priority: 5,
      residency: { local: true },
      client,
      tools: { recall: 'memory_search', remember: 'memory_add', forget: 'memory_delete', explain: 'memory_get' },
    })
    expect(mcp.descriptor.capabilities).toEqual({ recall: true, remember: true, forget: true, explain: true })
    federation.register(mcp)

    const builtinWrite = await federation.remember({
      scope: scope(),
      content: 'Deploy freeze starts on Friday',
      tags: ['release'],
      factKey: 'deploy:freeze',
    })
    expect(builtinWrite.providerId).toBe('agentos')

    const result = await federation.recall({ scope: scope(), query: 'deploy freeze' })
    const merged = result.items.find(item => item.content.toLowerCase().includes('freeze'))
    expect(merged).toBeDefined()
    expect(merged!.sources.map(source => source.providerId).sort()).toEqual(['agentos', 'mem0-mcp'])
    expect(merged!.sources.find(source => source.providerId === 'mem0-mcp')!.score).toBe(0.92)
    expect(merged!.score).toBe(0.92)
    expect(merged!.confidence).toBe(0.8)
    expect(merged!.tags).toEqual(expect.arrayContaining(['release', 'mcp-tag']))
    expect(merged!.factKey).toBe('deploy:freeze')
    // The built-in record was written "now", later than the MCP record, so the merged item keeps the latest timestamp.
    expect(Date.parse(merged!.updatedAt!)).toBeGreaterThan(Date.parse('2026-12-31T00:00:00.000Z'))
    expect(result.conflicts).toEqual([])
    expect(result.items.filter(item => item.content.toLowerCase().includes('freeze'))).toHaveLength(1)
    const rollback = result.items.find(item => item.content === 'Rollback requires release manager approval')
    expect(rollback).toBeDefined()
    expect(rollback!.sources).toEqual([{ providerId: 'mem0-mcp', id: 'm-2', score: 0.55 }])
    expect(result.items.map(item => item.content)).toEqual([
      'Deploy freeze starts on Friday',
      'Rollback requires release manager approval',
    ])

    const recallCall = calls.find(call => call.name === 'memory_search')!
    expect(recallCall.args['query']).toBe('deploy freeze')
    expect(recallCall.args['scope']).toEqual({ tenantId: TENANT, userId: 'u1', projectId: 'p1' })

    const explained = await federation.explain({ scope: scope(), id: 'm-2' })
    expect(explained).toMatchObject({ found: true, providerId: 'mem0-mcp', id: 'm-2', content: 'Rollback requires release manager approval' })
    expect(explained.provenance).toEqual({ origin: 'slack' })

    const forgot = await federation.forget({ scope: scope(), query: 'rollback', reason: 'cleanup' })
    expect(forgot.byProvider['mem0-mcp']).toEqual(['m-2'])
    expect(forgot.forgottenCount).toBe(1)
    const deleteCall = calls.find(call => call.name === 'memory_delete')!
    expect(deleteCall.args['query']).toBe('rollback')
    expect(deleteCall.args['reason']).toBe('cleanup')
  })

  it('reports capability-limited MCP tool sets', () => {
    const mcp = new McpMemoryProvider({
      id: 'recall-only',
      residency: { local: false, region: 'us' },
      client: { async callTool() { return [] } },
      tools: { recall: 'search' },
    })
    expect(mcp.descriptor.capabilities).toEqual({ recall: true, remember: false, forget: false, explain: false })
  })
})

describe('native HTTP memory providers', () => {
  it('maps Mem0 REST calls with tenant-scoped user ids', async () => {
    const { requests, transport } = recordingTransport((request) => {
      if (request.method === 'POST' && request.url.endsWith('/v1/memories/')) {
        return { status: 200, body: JSON.stringify({ id: 'mem0-1', success: true }) }
      }
      if (request.url.endsWith('/v2/memories/search/')) {
        return {
          status: 200,
          body: JSON.stringify({
            results: [{
              id: 'mem0-1',
              memory: 'Prefers dark mode',
              score: 0.81,
              confidence: 0.7,
              updated_at: '2026-12-30T10:00:00.000Z',
              metadata: { factKey: 'ui:theme' },
            }],
          }),
        }
      }
      if (request.method === 'GET') {
        return { status: 200, body: JSON.stringify({ id: 'mem0-1', memory: 'Prefers dark mode', metadata: { factKey: 'ui:theme' } }) }
      }
      return { status: 200, body: '{}' }
    })
    const provider = new Mem0MemoryProvider({ apiKey: 'mem0-key', transport })
    expect(provider.descriptor).toMatchObject({ id: 'mem0', kind: 'native', vendor: 'mem0', residency: { local: false } })

    const written = await provider.remember({ scope: scope(), content: 'Prefers dark mode', factKey: 'ui:theme', metadata: { origin: 'cli' } })
    expect(written).toEqual({ id: 'mem0-1', decision: 'created' })
    expect(requests[0]!.url).toBe('https://api.mem0.ai/v1/memories/')
    expect(requests[0]!.method).toBe('POST')
    expect(requests[0]!.headers['Authorization']).toBe('Token mem0-key')
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      messages: [{ role: 'user', content: 'Prefers dark mode' }],
      user_id: `${TENANT}:u1`,
      metadata: { origin: 'cli', factKey: 'ui:theme' },
    })

    const recalled = await provider.recall({ scope: scope(), query: 'theme', topK: 5 })
    expect(JSON.parse(requests[1]!.body!)).toEqual({ query: 'theme', user_id: `${TENANT}:u1`, limit: 5 })
    expect(recalled.items).toHaveLength(1)
    expect(recalled.items[0]).toMatchObject({
      id: 'mem0-1',
      content: 'Prefers dark mode',
      score: 0.81,
      confidence: 0.7,
      updatedAt: '2026-12-30T10:00:00.000Z',
      factKey: 'ui:theme',
    })

    const explained = await provider.explain({ scope: scope(), id: 'mem0-1' })
    expect(explained).toMatchObject({ id: 'mem0-1', content: 'Prefers dark mode', summary: 'Stored in Mem0 as memory mem0-1.' })
    expect(requests[2]!.url).toBe('https://api.mem0.ai/v1/memories/mem0-1/')
    expect(requests[2]!.method).toBe('GET')

    const forgotten = await provider.forget({ scope: scope(), ids: ['mem0-1'], reason: 'cleanup' })
    expect(forgotten.forgottenIds).toEqual(['mem0-1'])
    expect(requests[3]!.url).toBe('https://api.mem0.ai/v1/memories/mem0-1/')
    expect(requests[3]!.method).toBe('DELETE')

    const missing = await new Mem0MemoryProvider({ apiKey: 'k', transport: async () => ({ status: 404, body: '' }) }).explain({ scope: scope(), id: 'nope' })
    expect(missing).toBeNull()
  })

  it('maps RetainDB REST calls with project and user scoping', async () => {
    const { requests, transport } = recordingTransport((request) => {
      if (request.url.endsWith('/v1/memory') && request.method === 'POST') {
        return { status: 200, body: JSON.stringify({ success: true, mode: 'async', trace_id: 'trace-7' }) }
      }
      if (request.url.endsWith('/v1/memory/search')) {
        return {
          status: 200,
          body: JSON.stringify({
            results: [{
              memory: { id: 'rdb-1', content: 'Uses pnpm workspaces', memory_type: 'fact', updated_at: '2026-12-29T08:00:00.000Z', metadata: { factKey: 'repo:pkg' } },
              score: 0.9,
            }],
          }),
        }
      }
      if (request.method === 'GET') {
        return { status: 200, body: JSON.stringify({ memory: { id: 'rdb-1', content: 'Uses pnpm workspaces', memory_type: 'fact' } }) }
      }
      return { status: 200, body: JSON.stringify({ success: true }) }
    })
    const provider = new RetainDbMemoryProvider({ apiKey: 'rdb-key', transport })
    expect(provider.descriptor).toMatchObject({ id: 'retaindb', kind: 'native', vendor: 'retaindb', residency: { local: false } })

    const written = await provider.remember({ scope: scope(), content: 'Uses pnpm workspaces', kind: 'semantic', factKey: 'repo:pkg' })
    expect(written).toEqual({ id: null, decision: 'created' })
    expect(requests[0]!.url).toBe('https://api.retaindb.com/v1/memory')
    expect(requests[0]!.headers['Authorization']).toBe('Bearer rdb-key')
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      project: `${TENANT}:p1`,
      user_id: `${TENANT}:u1`,
      content: 'Uses pnpm workspaces',
      memory_type: 'semantic',
      metadata: { factKey: 'repo:pkg' },
    })

    const recalled = await provider.recall({ scope: scope(), query: 'workspaces', topK: 3 })
    expect(JSON.parse(requests[1]!.body!)).toEqual({
      project: `${TENANT}:p1`,
      user_id: `${TENANT}:u1`,
      query: 'workspaces',
      include_pending: true,
      top_k: 3,
    })
    expect(recalled.items[0]).toMatchObject({ id: 'rdb-1', content: 'Uses pnpm workspaces', score: 0.9, updatedAt: '2026-12-29T08:00:00.000Z', factKey: 'repo:pkg' })

    const explained = await provider.explain({ scope: scope(), id: 'rdb-1' })
    expect(explained).toMatchObject({ id: 'rdb-1', content: 'Uses pnpm workspaces', provenance: { memoryType: 'fact' } })
    expect(requests[2]!.url).toBe('https://api.retaindb.com/v1/memory/rdb-1')

    const forgotten = await provider.forget({ scope: scope(), ids: ['rdb-1'], reason: 'cleanup' })
    expect(forgotten.forgottenIds).toEqual(['rdb-1'])
    expect(requests[3]!.method).toBe('DELETE')
    expect(requests[3]!.url).toBe('https://api.retaindb.com/v1/memory/rdb-1')

    const fixed = new RetainDbMemoryProvider({ apiKey: 'k', project: 'team-project', transport: async () => ({ status: 200, body: '[]' }) })
    await fixed.recall({ scope: scope(), query: 'q' })
  })

  it('maps Supermemory REST calls with container tags and chunked results', async () => {
    const { requests, transport } = recordingTransport((request) => {
      if (request.url.endsWith('/v3/memories') && request.method === 'POST') {
        return { status: 200, body: JSON.stringify({ id: 'sm-1', status: 'queued' }) }
      }
      if (request.url.endsWith('/v3/search')) {
        return {
          status: 200,
          body: JSON.stringify({
            results: [{
              documentId: 'doc-9',
              score: 0.5,
              chunks: [
                { content: 'noise chunk', score: 0.1, isRelevant: false },
                { content: 'TypeScript strict mode everywhere', score: 0.77, isRelevant: true },
              ],
            }],
          }),
        }
      }
      if (request.method === 'GET') {
        return { status: 200, body: JSON.stringify({ id: 'sm-1', content: 'TypeScript strict mode everywhere', updatedAt: '2026-12-28T00:00:00.000Z' }) }
      }
      return { status: 200, body: '{}' }
    })
    const provider = new SupermemoryMemoryProvider({ apiKey: 'sm-key', transport })
    expect(provider.descriptor).toMatchObject({ id: 'supermemory', kind: 'native', vendor: 'supermemory', residency: { local: false } })

    const written = await provider.remember({ scope: scope(), content: 'TypeScript strict mode everywhere', factKey: 'ts:strict' })
    expect(written).toEqual({ id: 'sm-1', decision: 'created' })
    expect(requests[0]!.url).toBe('https://api.supermemory.ai/v3/memories')
    expect(requests[0]!.headers['Authorization']).toBe('Bearer sm-key')
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      content: 'TypeScript strict mode everywhere',
      containerTags: [`${TENANT}:u1`, `${TENANT}:p1`],
      metadata: { factKey: 'ts:strict' },
    })

    const recalled = await provider.recall({ scope: scope(), query: 'strict mode', topK: 4 })
    expect(JSON.parse(requests[1]!.body!)).toEqual({
      q: 'strict mode',
      containerTags: [`${TENANT}:u1`, `${TENANT}:p1`],
      limit: 4,
    })
    expect(recalled.items).toEqual([{ id: 'doc-9', content: 'TypeScript strict mode everywhere', score: 0.77 }])

    const explained = await provider.explain({ scope: scope(), id: 'sm-1' })
    expect(explained).toMatchObject({ id: 'sm-1', content: 'TypeScript strict mode everywhere' })
    expect(requests[2]!.url).toBe('https://api.supermemory.ai/v3/memories/sm-1')

    const forgotten = await provider.forget({ scope: scope(), ids: ['sm-1'], reason: 'cleanup' })
    expect(forgotten.forgottenIds).toEqual(['sm-1'])
    expect(requests[3]!.method).toBe('DELETE')
    expect(requests[3]!.url).toBe('https://api.supermemory.ai/v3/memories/sm-1')

    const notFound = await new SupermemoryMemoryProvider({ apiKey: 'k', transport: async () => ({ status: 404, body: '' }) }).explain({ scope: scope(), id: 'missing' })
    expect(notFound).toBeNull()
  })

  it('fails closed with PROVIDER_FAILURE on non-2xx responses and transport errors', async () => {
    const failing = new Mem0MemoryProvider({ apiKey: 'k', transport: async () => ({ status: 500, body: 'boom' }) })
    await expect(failing.recall({ scope: scope(), query: 'q' })).rejects.toMatchObject({ code: 'PROVIDER_FAILURE', name: 'MemoryFederationError' })

    const unreachable = new RetainDbMemoryProvider({ apiKey: 'k', transport: async () => { throw new Error('ECONNREFUSED') } })
    await expect(unreachable.recall({ scope: scope(), query: 'q' })).rejects.toMatchObject({ code: 'PROVIDER_FAILURE' })
    await expect(unreachable.recall({ scope: scope(), query: 'q' })).rejects.toThrow(/ECONNREFUSED/)

    const throttled = new SupermemoryMemoryProvider({ apiKey: 'k', transport: async () => ({ status: 429, body: '{"error":"rate limited"}' }) })
    await expect(throttled.recall({ scope: scope(), query: 'q' })).rejects.toMatchObject({ code: 'PROVIDER_FAILURE' })
  })

  it('joins a native provider to the federation when a shared region is allowed and skips it otherwise', async () => {
    const transport = async (request: MemoryHttpRequest): Promise<MemoryHttpResponse> => {
      if (request.url.endsWith('/v2/memories/search/')) {
        return {
          status: 200,
          body: JSON.stringify({ results: [{ id: 'mem0-9', memory: 'Team prefers trunk based development', score: 0.66 }] }),
        }
      }
      return { status: 200, body: '{}' }
    }
    const { federation } = await mount({ tenantId: TENANT, allowedRegions: ['sg'] })
    federation.register(new Mem0MemoryProvider({ apiKey: 'k', residency: { local: false, region: 'sg' }, transport }))
    const shared = scope({ visibility: 'shared', sharedNamespace: 'team-alpha' })
    const result = await federation.recall({ scope: shared, query: 'trunk based development' })
    expect(result.items).toEqual([{
      content: 'Team prefers trunk based development',
      score: 0.66,
      confidence: 0.5,
      expiresAt: null,
      tags: [],
      sources: [{ providerId: 'mem0', id: 'mem0-9', score: 0.66 }],
    }])

    const privateResult = await federation.recall({ scope: scope(), query: 'trunk based development' })
    expect(privateResult.items).toEqual([])
    expect(privateResult.skipped).toEqual([{ providerId: 'mem0', reason: 'residency', detail: 'private scope may not leave local providers' }])
  })
})
