import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { describe, expect, it, onTestFinished } from 'vitest'
import { AgentOsRuntime } from '../src/runtime.ts'
import type { MeshShellPort } from '../src/mesh-capability-broker.ts'
import {
  MESH_APPROVALS_PATH,
  MESH_EVENTS_PATH,
  MESH_HTTP_BASE,
  MESH_PRIORITY_MODE_PATH,
  createMeshHttpHandlers,
  type MeshRouteHandler,
  type MeshRoutePeer,
} from '../src/mesh-http.ts'
import type { MeshPriorityMode, MeshPriorityModePort } from '../src/mesh-priority-mode.ts'

class FakeAdapter extends LlmAdapter {
  async *stream(_options: GenerateOptions): AsyncGenerator<StreamChunk> {
    yield { type: 'text-delta', index: 0, text: 'ok' }
  }
}

async function mountHost(): Promise<Context> {
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
  })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  ctx.provide('shell', {
    sandboxMode: 'workspace-write',
    resolve() { throw new HarnessError('mesh http tests never run shell', 'AGENTOS_TEST_NO_SHELL') },
    run() { throw new HarnessError('mesh http tests never run shell', 'AGENTOS_TEST_NO_SHELL') },
    start() { throw new HarnessError('mesh http tests never run shell', 'AGENTOS_TEST_NO_SHELL') },
  })
  await ctx.plugin(PermissionPresetService)
  ctx.llm.registerAdapter(['deepseek-official'], new FakeAdapter())
  return ctx
}

class TestRequest {
  readonly url: string
  readonly method: string
  readonly headers: Record<string, string>
  private readonly body: Buffer

  constructor(options: { url?: string; method?: string; body?: string; contentType?: string } = {}) {
    this.url = options.url ?? MESH_HTTP_BASE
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

const OWNER: MeshRoutePeer = { principal: { kind: 'owner' } }
const GUEST: MeshRoutePeer = { principal: { kind: 'guest' } }

interface HttpHarness {
  readonly rt: AgentOsRuntime
  readonly handlers: ReturnType<typeof createMeshHttpHandlers>
  readonly shellCalls: () => number
  readonly priorityBeginInputs: readonly { readonly mode: MeshPriorityMode; readonly requestId: string }[]
  readonly nodeId: string
}

async function mountHarness(options: { withPriorityPort?: boolean } = {}): Promise<HttpHarness> {
  const base = mkdtempSync(join(tmpdir(), 'agentos-mesh-http-'))
  const ctx = await mountHost()
  let shellCalls = 0
  const shell: MeshShellPort = {
    exec: async () => {
      shellCalls += 1
      return { exitCode: 0, stdout: '', stderr: '' }
    },
  }
  const priorityBeginInputs: Array<{ mode: MeshPriorityMode; requestId: string }> = []
  const priorityPort: MeshPriorityModePort = {
    status: () => ({ supported: true, mode: 'standard', phase: 'idle' }),
    begin: async (input) => {
      priorityBeginInputs.push(input)
      return { ok: true, accepted: true, operationId: 'op-http-1', mode: input.mode, phase: 'applying' }
    },
  }
  const rt = new AgentOsRuntime(ctx, {
    dataDir: join(base, 'data'),
    meshAutoLeader: true,
    meshNodeId: 'http-mothership',
    meshProactive: {
      rules: [{
        ruleId: 'mobile-notify',
        eventTypes: ['mobile.notification'],
        sources: ['mobile'],
        action: 'notify',
      }],
    },
    meshShell: shell,
    ...(options.withPriorityPort === true ? { meshPriorityMode: priorityPort } : {}),
  })
  await rt.mount()
  onTestFinished(() => {
    rt.dispose()
    rmSync(base, { recursive: true, force: true })
  })
  return {
    rt,
    handlers: createMeshHttpHandlers(rt),
    shellCalls: () => shellCalls,
    priorityBeginInputs,
    nodeId: rt.meshMothership.nodeId,
  }
}

async function call(
  handler: MeshRouteHandler,
  req: TestRequest,
  peer: MeshRoutePeer | null = OWNER,
): Promise<TestResponse> {
  const res = new TestResponse()
  const rawReq: unknown = req
  const rawRes: unknown = res
  await handler(rawReq as IncomingMessage, rawRes as ServerResponse, peer === null ? undefined : peer)
  return res
}

function approvalUrl(requestId: string, action: string): string {
  return `${MESH_APPROVALS_PATH}/${encodeURIComponent(requestId)}/${action}`
}

function submitG2(harness: HttpHarness, summary: string): string {
  return harness.rt.mesh.approvals.submit({
    actionKind: 'shell.exec',
    actionDigest: 'digest-1',
    riskClass: 'G2',
    originNodeId: harness.nodeId,
    summary,
  }).requestId
}

describe('Personal Agent Mesh owner-only HTTP routes (v3.2.1 Step 06)', () => {
  it('GET /api/agentos/mesh returns snapshot for owner only and enforces methods', async () => {
    const harness = await mountHarness()
    const res = await call(harness.handlers.handle, new TestRequest({ url: MESH_HTTP_BASE, method: 'GET' }))
    expect(res.statusCode).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('content-type')).toContain('application/json')
    const payload = res.json()
    expect(payload['snapshot']).toMatchObject({ protocolVersion: '1' })
    expect(Array.isArray(payload['openStreams'])).toBe(true)

    expect((await call(harness.handlers.handle, new TestRequest({ url: MESH_HTTP_BASE, method: 'GET' }), GUEST)).statusCode).toBe(403)
    expect((await call(harness.handlers.handle, new TestRequest({ url: MESH_HTTP_BASE, method: 'GET' }), null)).statusCode).toBe(403)
    const wrongMethod = await call(harness.handlers.getMesh, new TestRequest({ url: MESH_HTTP_BASE, method: 'POST' }))
    expect(wrongMethod.statusCode).toBe(405)
    expect(wrongMethod.headers.get('allow')).toBe('GET')
    expect((await call(harness.handlers.handle, new TestRequest({ url: `${MESH_HTTP_BASE}/unknown`, method: 'GET' }))).statusCode).toBe(404)
  })

  it('lists pending approvals and records approve, deny and cancel transitions exactly once', async () => {
    const harness = await mountHarness()
    const approveId = submitG2(harness, 'approve me')
    const denyId = submitG2(harness, 'deny me')
    const cancelId = submitG2(harness, 'cancel me')

    const list = await call(harness.handlers.handle, new TestRequest({ url: MESH_APPROVALS_PATH, method: 'GET' }))
    expect(list.statusCode).toBe(200)
    expect(list.json()['pendingCount']).toBe(3)
    expect((list.json()['approvals'] as Array<Record<string, unknown>>).map(item => item['requestId'])).toContain(approveId)

    const approved = await call(harness.handlers.handle, new TestRequest({
      url: approvalUrl(approveId, 'approve'),
      method: 'POST',
      body: '{}',
    }))
    expect(approved.statusCode).toBe(200)
    expect(approved.json()).toMatchObject({ requestId: approveId, status: 'approved', decidedBy: 'owner' })

    const secondApprove = await call(harness.handlers.handle, new TestRequest({
      url: approvalUrl(approveId, 'approve'),
      method: 'POST',
      body: '{}',
    }))
    expect(secondApprove.statusCode).toBe(409)
    expect(secondApprove.json()).toMatchObject({ code: 'AGENTOS_APPROVAL_INVALID' })

    const denied = await call(harness.handlers.handle, new TestRequest({ url: approvalUrl(denyId, 'deny'), method: 'POST' }))
    expect(denied.statusCode).toBe(200)
    expect(denied.json()).toMatchObject({ requestId: denyId, status: 'denied', decidedBy: 'owner' })

    const cancelled = await call(harness.handlers.handle, new TestRequest({ url: approvalUrl(cancelId, 'cancel'), method: 'POST' }))
    expect(cancelled.statusCode).toBe(200)
    expect(cancelled.json()).toMatchObject({ requestId: cancelId, status: 'cancelled', decidedBy: 'owner' })

    const remaining = await call(harness.handlers.getApprovals, new TestRequest({ url: MESH_APPROVALS_PATH, method: 'GET' }))
    expect(remaining.json()['pendingCount']).toBe(0)
    expect(remaining.json()['approvals']).toEqual([])

    const unknown = await call(harness.handlers.handle, new TestRequest({ url: approvalUrl('missing-id', 'approve'), method: 'POST' }))
    expect(unknown.statusCode).toBe(404)
    expect(unknown.json()).toMatchObject({ code: 'AGENTOS_APPROVAL_INVALID' })

    const invalidAction = await call(harness.handlers.handle, new TestRequest({ url: approvalUrl(approveId, 'execute'), method: 'POST' }))
    expect(invalidAction.statusCode).toBe(405)
    const wrongMethod = await call(harness.handlers.approvalAction, new TestRequest({ url: approvalUrl(approveId, 'approve'), method: 'GET' }))
    expect(wrongMethod.statusCode).toBe(405)
    expect(wrongMethod.headers.get('allow')).toBe('POST')
    expect((await call(harness.handlers.getApprovals, new TestRequest({ url: MESH_APPROVALS_PATH, method: 'POST' }))).statusCode).toBe(405)

    expect(() => harness.rt.mesh.approvals.submit({
      actionKind: 'shell.exec',
      actionDigest: 'digest-g3',
      riskClass: 'G3',
      originNodeId: harness.nodeId,
    })).toThrow(/G3/)
  })

  it('rejects non-owner, malformed and oversized approval requests without mutating state', async () => {
    const harness = await mountHarness()
    const id = submitG2(harness, 'guarded')
    const url = approvalUrl(id, 'approve')
    expect((await call(harness.handlers.approvalAction, new TestRequest({ url, method: 'POST' }), GUEST)).statusCode).toBe(403)
    expect((await call(harness.handlers.getApprovals, new TestRequest({ url: MESH_APPROVALS_PATH, method: 'GET' }), GUEST)).statusCode).toBe(403)
    expect((await call(harness.handlers.approvalAction, new TestRequest({ url, method: 'POST', body: '{' }))).statusCode).toBe(400)
    expect((await call(harness.handlers.approvalAction, new TestRequest({ url, method: 'POST', body: '[]' }))).statusCode).toBe(400)
    const oversized = await call(harness.handlers.approvalAction, new TestRequest({
      url,
      method: 'POST',
      body: 'x'.repeat(65 * 1024),
    }))
    expect(oversized.statusCode).toBe(413)
    expect(oversized.json()).toMatchObject({ code: 'payload-too-large' })
    expect(harness.rt.mesh.approvals.get(id).status).toBe('pending')
  })

  it('ingests valid proactive events with dedupe and rejects dangerous or non-allowlisted bodies', async () => {
    const harness = await mountHarness()
    const body = {
      source: 'mobile',
      eventType: 'mobile.notification',
      dedupeKey: 'notif-1',
      payload: { title: 'hello', count: 2 },
    }
    const first = await call(harness.handlers.handle, new TestRequest({
      url: MESH_EVENTS_PATH,
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify(body),
    }))
    expect(first.statusCode).toBe(200)
    const decision = first.json()['decision'] as Record<string, unknown>
    expect(decision).toMatchObject({ status: 'triggered', ruleIds: ['mobile-notify'] })
    expect((decision['intents'] as unknown[]).length).toBe(1)
    expect(harness.shellCalls()).toBe(0)

    const duplicate = await call(harness.handlers.handle, new TestRequest({
      url: MESH_EVENTS_PATH,
      method: 'POST',
      body: JSON.stringify(body),
    }))
    expect(duplicate.statusCode).toBe(200)
    expect((duplicate.json()['decision'] as Record<string, unknown>)).toMatchObject({ status: 'duplicate', intents: [] })

    const badSource = await call(harness.handlers.postEvents, new TestRequest({
      url: MESH_EVENTS_PATH,
      method: 'POST',
      body: JSON.stringify({ source: 'network', eventType: 'mobile.notification' }),
    }))
    expect(badSource.statusCode).toBe(400)

    const edgeSource = await call(harness.handlers.postEvents, new TestRequest({
      url: MESH_EVENTS_PATH,
      method: 'POST',
      body: JSON.stringify({ source: 'edge', eventType: 'mobile.notification' }),
    }))
    expect(edgeSource.statusCode).toBe(400)

    const commandTopLevel = await call(harness.handlers.postEvents, new TestRequest({
      url: MESH_EVENTS_PATH,
      method: 'POST',
      body: JSON.stringify({ source: 'mobile', eventType: 'mobile.notification', command: 'rm -rf /' }),
    }))
    expect(commandTopLevel.statusCode).toBe(400)
    expect(commandTopLevel.json()).toMatchObject({ code: 'forbidden-event-field' })

    const commandInPayload = await call(harness.handlers.postEvents, new TestRequest({
      url: MESH_EVENTS_PATH,
      method: 'POST',
      body: JSON.stringify({ source: 'desktop', eventType: 'desktop.event', payload: { nested: { tool: 'shell' } } }),
    }))
    expect(commandInPayload.statusCode).toBe(400)
    expect(commandInPayload.json()).toMatchObject({ code: 'forbidden-event-field' })

    const badType = await call(harness.handlers.postEvents, new TestRequest({
      url: MESH_EVENTS_PATH,
      method: 'POST',
      body: JSON.stringify({ source: 'desktop', eventType: '9bad type' }),
    }))
    expect(badType.statusCode).toBe(400)

    const hugePayload = await call(harness.handlers.postEvents, new TestRequest({
      url: MESH_EVENTS_PATH,
      method: 'POST',
      body: JSON.stringify({ source: 'desktop', eventType: 'desktop.event', payload: { blob: 'a'.repeat(9 * 1024) } }),
    }))
    expect(hugePayload.statusCode).toBe(400)
    expect(hugePayload.json()).toMatchObject({ code: 'payload-too-large' })
    expect(harness.shellCalls()).toBe(0)
  })

  it('rejects invalid event methods, owners, JSON and oversized bodies', async () => {
    const harness = await mountHarness()
    expect((await call(harness.handlers.postEvents, new TestRequest({ url: MESH_EVENTS_PATH, method: 'POST', body: '{"source":"mobile"}' }), GUEST)).statusCode).toBe(403)
    expect((await call(harness.handlers.postEvents, new TestRequest({ url: MESH_EVENTS_PATH, method: 'POST', body: '{"source":"mobile"}' }), null)).statusCode).toBe(403)
    const wrongMethod = await call(harness.handlers.postEvents, new TestRequest({ url: MESH_EVENTS_PATH, method: 'GET' }))
    expect(wrongMethod.statusCode).toBe(405)
    expect(wrongMethod.headers.get('allow')).toBe('POST')
    expect((await call(harness.handlers.postEvents, new TestRequest({ url: MESH_EVENTS_PATH, method: 'POST', body: '{' }))).statusCode).toBe(400)
    expect((await call(harness.handlers.postEvents, new TestRequest({ url: MESH_EVENTS_PATH, method: 'POST', body: '[]' }))).statusCode).toBe(400)
    const oversized = await call(harness.handlers.postEvents, new TestRequest({
      url: MESH_EVENTS_PATH,
      method: 'POST',
      body: 'x'.repeat(65 * 1024),
    }))
    expect(oversized.statusCode).toBe(413)
    expect(harness.rt.mesh.log.verify().ok).toBe(true)
  })

  it('serves owner-only priority-mode status and fails closed without a configured port', async () => {
    const harness = await mountHarness()
    const status = await call(harness.handlers.handle, new TestRequest({
      url: MESH_PRIORITY_MODE_PATH,
      method: 'GET',
    }))
    expect(status.statusCode).toBe(200)
    expect(status.headers.get('cache-control')).toBe('no-store')
    expect(status.json()).toMatchObject({
      status: { supported: false, phase: 'unavailable' },
      pending: [],
    })

    expect((await call(harness.handlers.getPriorityMode, new TestRequest({ url: MESH_PRIORITY_MODE_PATH, method: 'GET' }), GUEST)).statusCode).toBe(403)
    expect((await call(harness.handlers.postPriorityRequest, new TestRequest({
      url: `${MESH_PRIORITY_MODE_PATH}/request`,
      method: 'POST',
      body: JSON.stringify({ mode: 'performance' }),
    }), GUEST)).statusCode).toBe(403)
    expect((await call(harness.handlers.postPriorityApply, new TestRequest({
      url: `${MESH_PRIORITY_MODE_PATH}/apply`,
      method: 'POST',
      body: JSON.stringify({ requestId: 'mapr_x' }),
    }), GUEST)).statusCode).toBe(403)

    const getWrongMethod = await call(harness.handlers.getPriorityMode, new TestRequest({
      url: MESH_PRIORITY_MODE_PATH,
      method: 'POST',
    }))
    expect(getWrongMethod.statusCode).toBe(405)
    expect(getWrongMethod.headers.get('allow')).toBe('GET')
    expect((await call(harness.handlers.postPriorityRequest, new TestRequest({
      url: `${MESH_PRIORITY_MODE_PATH}/request`,
      method: 'GET',
    }))).headers.get('allow')).toBe('POST')
    expect((await call(harness.handlers.postPriorityApply, new TestRequest({
      url: `${MESH_PRIORITY_MODE_PATH}/apply`,
      method: 'GET',
    }))).headers.get('allow')).toBe('POST')

    const noPort = await call(harness.handlers.handle, new TestRequest({
      url: `${MESH_PRIORITY_MODE_PATH}/request`,
      method: 'POST',
      body: JSON.stringify({ mode: 'performance' }),
    }))
    expect(noPort.statusCode).toBe(503)
    expect(noPort.json()).toMatchObject({ code: 'AGENTOS_MESH_CAPABILITY_UNAVAILABLE' })

    for (const body of ['', '{', '[]', JSON.stringify({ mode: 'turbo' }), JSON.stringify({})]) {
      const invalidMode = await call(harness.handlers.postPriorityRequest, new TestRequest({
        url: `${MESH_PRIORITY_MODE_PATH}/request`,
        method: 'POST',
        body,
      }))
      expect(invalidMode.statusCode).toBe(400)
    }
    const invalidApply = await call(harness.handlers.postPriorityApply, new TestRequest({
      url: `${MESH_PRIORITY_MODE_PATH}/apply`,
      method: 'POST',
      body: JSON.stringify({ requestId: '' }),
    }))
    expect(invalidApply.statusCode).toBe(400)
    const unknownApply = await call(harness.handlers.postPriorityApply, new TestRequest({
      url: `${MESH_PRIORITY_MODE_PATH}/apply`,
      method: 'POST',
      body: JSON.stringify({ requestId: 'mapr_unknown' }),
    }))
    expect(unknownApply.statusCode).toBe(400)
    expect(unknownApply.json()).toMatchObject({ code: 'AGENTOS_APPROVAL_INVALID' })
    expect((await call(harness.handlers.postPriorityApply, new TestRequest({
      url: `${MESH_PRIORITY_MODE_PATH}/apply`,
      method: 'POST',
      body: JSON.stringify({ requestId: 'mapr_unknown' }),
      contentType: 'application/json',
    }))).statusCode).toBe(400)
    const oversized = await call(harness.handlers.postPriorityRequest, new TestRequest({
      url: `${MESH_PRIORITY_MODE_PATH}/request`,
      method: 'POST',
      body: 'x'.repeat(65 * 1024),
    }))
    expect(oversized.statusCode).toBe(413)
    expect(harness.rt.mesh.approvals.pendingCount()).toBe(0)
  })

  it('requests, approves and single-use applies priority mode through owner-only HTTP routes', async () => {
    const harness = await mountHarness({ withPriorityPort: true })
    const initial = await call(harness.handlers.handle, new TestRequest({
      url: MESH_PRIORITY_MODE_PATH,
      method: 'GET',
    }))
    expect(initial.statusCode).toBe(200)
    expect(initial.json()).toMatchObject({
      status: { supported: true, mode: 'standard', phase: 'idle' },
      pending: [],
    })

    const requested = await call(harness.handlers.handle, new TestRequest({
      url: `${MESH_PRIORITY_MODE_PATH}/request`,
      method: 'POST',
      body: JSON.stringify({ mode: 'performance' }),
    }))
    expect(requested.statusCode).toBe(200)
    expect(requested.headers.get('cache-control')).toBe('no-store')
    const requestId = requested.json()['requestId'] as string
    expect(requested.json()).toMatchObject({
      requestId,
      actionKind: 'priority-mode.change',
      status: 'pending',
    })
    expect(harness.priorityBeginInputs).toHaveLength(0)

    const pending = await call(harness.handlers.getPriorityMode, new TestRequest({
      url: MESH_PRIORITY_MODE_PATH,
      method: 'GET',
    }))
    expect(pending.json()['pending']).toMatchObject([{
      requestId,
      mode: 'performance',
      approvalStatus: 'pending',
    }])

    const applyBeforeApprove = await call(harness.handlers.postPriorityApply, new TestRequest({
      url: `${MESH_PRIORITY_MODE_PATH}/apply`,
      method: 'POST',
      body: JSON.stringify({ requestId }),
    }))
    expect(applyBeforeApprove.statusCode).toBe(403)
    expect(applyBeforeApprove.json()).toMatchObject({ code: 'AGENTOS_POLICY_DENIED' })
    expect(harness.priorityBeginInputs).toHaveLength(0)

    const approved = await call(harness.handlers.approvalAction, new TestRequest({
      url: approvalUrl(requestId, 'approve'),
      method: 'POST',
      body: '{}',
    }))
    expect(approved.statusCode).toBe(200)

    const applied = await call(harness.handlers.handle, new TestRequest({
      url: `${MESH_PRIORITY_MODE_PATH}/apply`,
      method: 'POST',
      body: JSON.stringify({ requestId }),
    }))
    expect(applied.statusCode).toBe(200)
    expect(applied.json()).toMatchObject({
      requestId,
      mode: 'performance',
      status: 'applied',
      result: { ok: true, accepted: true, operationId: 'op-http-1', phase: 'applying' },
    })
    expect(harness.priorityBeginInputs).toEqual([{ mode: 'performance', requestId }])
    expect(harness.rt.mesh.approvals.get(requestId).status).toBe('consumed')

    const secondApply = await call(harness.handlers.postPriorityApply, new TestRequest({
      url: `${MESH_PRIORITY_MODE_PATH}/apply`,
      method: 'POST',
      body: JSON.stringify({ requestId }),
    }))
    expect(secondApply.statusCode).toBe(409)
    expect(secondApply.json()).toMatchObject({ code: 'AGENTOS_APPROVAL_ALREADY_USED' })
    expect(harness.priorityBeginInputs).toHaveLength(1)

    const finalSnapshot = await call(harness.handlers.getPriorityMode, new TestRequest({
      url: MESH_PRIORITY_MODE_PATH,
      method: 'GET',
    }))
    expect(finalSnapshot.json()['pending']).toEqual([])
  })
})
