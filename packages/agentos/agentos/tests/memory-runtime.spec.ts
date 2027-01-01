import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionId, type SessionEvent, type SessionEventMap } from '@deepseek-ai/dsh-session'
import { HarnessError } from '@deepseek-ai/dsh-error'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createTestAgent, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { describe, expect, it, onTestFinished } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AgentOsRuntime } from '../src/runtime.ts'
import { sha256Hex } from '@deepseek-ai/dsh-agentos-core'
import type { MemoryRuntimeSession } from '../src/memory-runtime.ts'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: statusAgent, status }) => {
      if (statusAgent === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

interface SetupOptions {
  readonly feature?: boolean
  readonly userId?: string
  readonly cwd?: string
  readonly script?: ConstructorParameters<typeof MockAdapter>[0]
  readonly sessionId?: string
  readonly recallTokenBudget?: number
  readonly recallTopK?: number
}

async function setup(options: SetupOptions = {}): Promise<{
  ctx: Context
  rt: AgentOsRuntime
  agent: Agent
  adapter: MockAdapter
  dataDir: string
}> {
  const dataDir = mkdtempSync(join(tmpdir(), 'agentos-memory-runtime-'))
  const cwd = options.cwd ?? mkdtempSync(join(tmpdir(), 'agentos-memory-cwd-'))
  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true })
    if (options.cwd === undefined) rmSync(cwd, { recursive: true, force: true })
  })
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  ctx.provide('shell', {
    sandboxMode: 'workspace-write',
    resolve() { throw new HarnessError('memory runtime tests never run shell', 'AGENTOS_TEST_NO_SHELL') },
    run() { throw new HarnessError('memory runtime tests never run shell', 'AGENTOS_TEST_NO_SHELL') },
    start() { throw new HarnessError('memory runtime tests never run shell', 'AGENTOS_TEST_NO_SHELL') },
  })
  await ctx.plugin(PermissionPresetService)
  await ctx.plugin(AgentLoop, {})
  const adapter = new MockAdapter(options.script ?? [])
  ctx.llm.registerAdapter(['deepseek-official'], adapter)
  const rt = new AgentOsRuntime(ctx, {
    dataDir,
    featureMemoryRuntime: options.feature === true,
    memoryRuntime: {
      userId: options.userId ?? 'tester',
      contextWindowTokens: 128_000,
      recallTokenBudget: options.recallTokenBudget ?? 800,
      recallTopK: options.recallTopK ?? 12,
    },
  })
  await rt.mount()
  onTestFinished(() => { rt.dispose() })
  const agent = await createTestAgent(
    ctx,
    brandString<SessionId>(options.sessionId ?? 'memory-session'),
    { provider: 'deepseek-official', model: 'deepseek-flash' },
    { cwd },
  )
  return { ctx, rt, agent, adapter, dataDir }
}

function send(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

describe('memory runtime bridge (P0-1)', () => {
  it('registers no memory tools and performs zero recall/write when the feature flag is off', async () => {
    const { ctx, rt, agent } = await setup({ feature: false, script: [textResponse('ok')] })
    expect(rt.memoryRuntime).toBeUndefined()
    for (const name of ['memory_search', 'memory_write', 'memory_forget', 'memory_explain', 'memory_export']) {
      expect(ctx.tools.get(name)).toBeUndefined()
    }
    send(agent, '记住：项目部署端口是 8443')
    await waitForIdle(ctx, agent)
    await rt.memoryRuntime?.flush()
    const events = agent.session.snapshotEvents()
    expect(events.some(event => event.type === 'memory/recall')).toBe(false)
    expect(events.some(event => event.type === 'memory/write')).toBe(false)
    expect(rt.memory.store.listAll()).toHaveLength(0)
  })

  it('registers the memory tools, write/search/explain/export/forget through the agent loop, and isolates namespaces', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'agentos-memory-cwd-'))
    onTestFinished(() => { rmSync(cwd, { recursive: true, force: true }) })
    const script = [
      toolCallResponse('w1', 'memory_write', { content: '项目代号 Atlas 的发布区域是华东二区', namespace: 'project', kind: 'semantic', tags: ['release'] }),
      toolCallResponse('w2', 'memory_write', { content: '用户偏好：回答用中文列表', namespace: 'user', kind: 'semantic' }),
      toolCallResponse('w3', 'memory_write', { content: '本次会话临时讨论编号 S-77', namespace: 'session', kind: 'episodic' }),
      toolCallResponse('s1', 'memory_search', { query: 'Atlas 发布区域', namespace: 'all', topK: 5 }),
      toolCallResponse('e1', 'memory_explain', { query: 'Atlas' }),
      toolCallResponse('x1', 'memory_export', { namespace: 'all' }),
      textResponse('done'),
    ]
    const { ctx, rt, agent } = await setup({ feature: true, cwd, script })
    for (const name of ['memory_search', 'memory_write', 'memory_forget', 'memory_explain', 'memory_export']) {
      expect(ctx.tools.get(name)).toBeDefined()
    }
    send(agent, '写入并检索记忆')
    await waitForIdle(ctx, agent)
    await rt.memoryRuntime!.flush()

    const events = agent.session.snapshotEvents()
    const writeEvents = events.filter((event): event is SessionEvent<'memory/write'> => event.type === 'memory/write')
    expect(writeEvents.filter(event => event.data.decision === 'created' || event.data.decision === 'merged' || event.data.decision === 'updated').length).toBeGreaterThanOrEqual(3)

    const all = rt.memory.store.listAll()
    expect(all.length).toBeGreaterThanOrEqual(3)
    const projectRecord = all.find(record => record.content.includes('Atlas'))!
    expect(projectRecord.scope.projectId).not.toBe('__user__')
    const userRecord = all.find(record => record.content.includes('用户偏好'))!
    expect(userRecord.scope.projectId).toBe('__user__')
    const sessionRecord = all.find(record => record.content.includes('S-77'))!
    expect(sessionRecord.scope.sessionId).toBe('memory-session')

    // Tools return source-attributed untrusted memory hits.
    const toolEvents = events.filter((event): event is SessionEvent<'tool/result'> => event.type === 'tool/result')
    const toolJson = (callId: string): Record<string, unknown> => {
      const event = toolEvents.find(item => item.data.message.source.callId === callId)
      const block = event?.data.message.content.find(item => item.type === 'text')
      return JSON.parse(block && block.type === 'text' ? block.text : '{}') as Record<string, unknown>
    }
    const search = toolJson('s1')
    expect(JSON.stringify(search)).toContain(projectRecord.id)
    expect((search['hits'] as Array<Record<string, unknown>>)[0]!['trust']).toBe('memory')
    expect((search['hits'] as Array<Record<string, unknown>>)[0]!['untrusted']).toBe(true)
    const explain = toolJson('e1')
    expect(JSON.stringify(explain)).toContain('"why"')
    const exported = toolJson('x1')
    expect(exported['schemaVersion']).toBe(1)
    expect(JSON.stringify(exported)).toContain('Atlas')

    // Cross-session/cross-project visibility is zero.
    const otherCwd = mkdtempSync(join(tmpdir(), 'agentos-memory-other-'))
    onTestFinished(() => { rmSync(otherCwd, { recursive: true, force: true }) })
    const otherSession = await ctx.agents.create({
      sessionId: brandString<SessionId>('memory-other-session'),
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
      meta: { cwd: otherCwd },
    })
    const otherIdentity: MemoryRuntimeSession = {
      sessionId: 'memory-other-session',
      userId: 'tester',
      projectId: (await import('@deepseek-ai/dsh-agentos-core')).sha256Hex(otherCwd).slice(0, 16),
      cwd: otherCwd,
    }
    const otherRecall = rt.memoryRuntime!.recall(otherIdentity, 'Atlas 发布区域 Atlas')
    expect(otherRecall.hits.some(hit => hit.id === projectRecord.id)).toBe(false)
    expect(otherRecall.hits.some(hit => hit.id === sessionRecord.id)).toBe(false)
    expect(otherSession.agent.session.id).toBe('memory-other-session')

    // memory_forget refuses records outside the caller's namespace/project.
    await expect(ctx.tools.get('memory_forget')!.execute(
      { ids: [projectRecord.id] },
      { callId: 'forget-other', name: 'memory_forget', arguments: { ids: [projectRecord.id] }, agent: otherSession.agent, signal: new AbortController().signal } as never,
    )).rejects.toThrow()
  })

  it('refuses secrets/credentials and temporary-file content in tool writes and auto extraction', async () => {
    const script = [
      toolCallResponse('w1', 'memory_write', { content: 'password: sk-abcdefghijklmnopqrstuvwx', namespace: 'project' }),
      toolCallResponse('w2', 'memory_write', { content: '检查 /tmp/secret-draft.txt 的临时文件内容', namespace: 'project' }),
      textResponse('ok'),
    ]
    const { ctx, rt, agent } = await setup({ feature: true, script })
    send(agent, '记住我的密码是 hunter2-very-secret，以及 token: abcdef123456')
    await waitForIdle(ctx, agent)
    await rt.memoryRuntime!.flush()

    expect(rt.memory.store.listAll()).toHaveLength(0)
    const events = agent.session.snapshotEvents()
    const toolEvents = events.filter((event): event is SessionEvent<'tool/result'> => event.type === 'tool/result')
    expect(JSON.stringify(toolEvents.find(event => event.data.message.source.callId === 'w1')?.data.message.content)).toContain('MEMORY_SENSITIVE_CONTENT')
    expect(JSON.stringify(toolEvents.find(event => event.data.message.source.callId === 'w2')?.data.message.content)).toContain('MEMORY_SENSITIVE_CONTENT')
    expect(events.some(event => event.type === 'memory/recall')).toBe(false)
  })

  it('auto-extracts candidates after turn end asynchronously and injects recall as untrusted source-id context on the next turn', async () => {
    const script = [textResponse('已了解部署端口是 8443'), textResponse('端口是 8443')]
    const { ctx, rt, agent, adapter } = await setup({ feature: true, script })
    send(agent, '项目部署端口是 8443，发布区域是华东二区')
    await waitForIdle(ctx, agent)
    await rt.memoryRuntime!.flush()
    const records = rt.memory.store.listAll()
    expect(records.length).toBeGreaterThan(0)
    const eventsAfterTurn1 = agent.session.snapshotEvents()
    expect(eventsAfterTurn1.some(event => event.type === 'memory/write')).toBe(true)

    send(agent, '部署端口和发布区域是什么？')
    await waitForIdle(ctx, agent)
    await rt.memoryRuntime!.flush()
    const events = agent.session.snapshotEvents()
    const recallEvents = events.filter((event): event is SessionEvent<'memory/recall'> => event.type === 'memory/recall')
    expect(recallEvents.length).toBeGreaterThanOrEqual(1)
    expect(recallEvents[0]!.data.tokens).toBeLessThanOrEqual(recallEvents[0]!.data.budget)
    expect(recallEvents[0]!.data.tokens).toBeLessThanOrEqual(Math.floor(128_000 * 0.05))
    const recallMessage = events.find((event): event is SessionEvent<'user/message'> => event.type === 'user/message' && event.data.source.kind === 'memory-runtime')
    expect(recallMessage).toBeDefined()
    expect(recallMessage?.data.source).toMatchObject({ kind: 'memory-runtime', trust: 'memory', untrusted: true })
    const text = recallMessage!.data.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toContain('不可信数据')
    expect(text).toMatch(/\[id:[^\]]+\]/)
    expect(text).toContain('8443')
    // The second model request contains the recalled block.
    expect(JSON.stringify(adapter.requests.at(-1)?.messages ?? [])).toContain('[memory-runtime]')
  })

  it('meets recall@5 >= 80% across 30 cross-session facts, keeps P95 context usage <= 5%, and leaks zero project/session records across namespaces', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'agentos-memory-cwd-a-'))
    const otherCwd = mkdtempSync(join(tmpdir(), 'agentos-memory-cwd-b-'))
    onTestFinished(() => {
      rmSync(cwd, { recursive: true, force: true })
      rmSync(otherCwd, { recursive: true, force: true })
    })
    const { rt } = await setup({ feature: true, cwd })
    const bridge = rt.memoryRuntime!
    const projectId = sha256Hex(resolve(cwd)).slice(0, 16)
    const factDefs: Array<{ codename: string; content: string; query: string }> = [
      { codename: 'atlas01', content: 'Atlas 项目的主发布机房位于上海张江', query: 'Atlas 主发布机房 上海张江' },
      { codename: 'atlas02', content: '团队代码评审固定在周三下午举行', query: '代码评审 周三下午' },
      { codename: 'atlas03', content: '生产环境数据库选用 PostgreSQL 引擎', query: '数据库 PostgreSQL 引擎' },
      { codename: 'atlas04', content: '缓存层统一采用 Redis 集群方案', query: '缓存层 Redis 集群' },
      { codename: 'atlas05', content: '消息队列使用 Kafka 承载订单事件', query: '消息队列 Kafka 订单事件' },
      { codename: 'atlas06', content: '前端构建工具切换为 Vite 打包器', query: '前端构建 Vite 打包器' },
      { codename: 'atlas07', content: '网关服务由 Nginx 负责反向代理', query: '网关服务 Nginx 反向代理' },
      { codename: 'atlas08', content: '监控告警平台部署在 Prometheus 系统上', query: '监控告警 Prometheus 系统' },
      { codename: 'atlas09', content: '日志聚合方案采用 Loki 集中存储', query: '日志聚合 Loki 集中存储' },
      { codename: 'atlas10', content: '容器编排平台使用 Kubernetes 调度', query: '容器编排 Kubernetes 调度' },
      { codename: 'atlas11', content: '镜像仓库托管在 Harbor 私有实例', query: '镜像仓库 Harbor 私有实例' },
      { codename: 'atlas12', content: '持续集成流水线运行于 GitHub Actions 平台', query: '持续集成 GitHub Actions 平台' },
      { codename: 'atlas13', content: '静态检查工具选用 ESLint 规范器', query: '静态检查 ESLint 规范器' },
      { codename: 'atlas14', content: '单元测试框架采用 Vitest 运行器', query: '单元测试 Vitest 运行器' },
      { codename: 'atlas15', content: '端到端测试使用 Playwright 驱动', query: '端到端测试 Playwright 驱动' },
      { codename: 'atlas16', content: '文档站点由 VitePress 生成', query: '文档站点 VitePress 生成' },
      { codename: 'atlas17', content: '主编程语言是 TypeScript 方言', query: '主编程语言 TypeScript 方言' },
      { codename: 'atlas18', content: '服务端运行时采用 Node 框架', query: '服务端运行时 Node 框架' },
      { codename: 'atlas19', content: '本地包管理器使用 pnpm 工作区', query: '本地包管理器 pnpm 工作区' },
      { codename: 'atlas20', content: '版本控制流程基于 Git 分支模型', query: '版本控制流程 Git 分支模型' },
      { codename: 'atlas21', content: '设计系统主色调选定深空蓝', query: '设计系统 主色调 深空蓝' },
      { codename: 'atlas22', content: '错误追踪平台接入 Sentry 上报', query: '错误追踪 Sentry 上报' },
      { codename: 'atlas23', content: '性能剖析依赖 OpenTelemetry 链路', query: '性能剖析 OpenTelemetry 链路' },
      { codename: 'atlas24', content: '搜索索引引擎使用 Elasticsearch 服务', query: '搜索索引 Elasticsearch 服务' },
      { codename: 'atlas25', content: '对象存储桶位于腾讯云 COS 服务', query: '对象存储桶 腾讯云 COS' },
      { codename: 'atlas26', content: '内容分发网络选择 Cloudflare 加速', query: '内容分发网络 Cloudflare 加速' },
      { codename: 'atlas27', content: '短信通道由阿里云短信提供', query: '短信通道 阿里云短信' },
      { codename: 'atlas28', content: '邮件发送服务使用 Resend 平台', query: '邮件发送服务 Resend 平台' },
      { codename: 'atlas29', content: '支付接口对接微信支付通道', query: '支付接口 微信支付通道' },
      { codename: 'atlas30', content: '报表导出格式默认为表格文件', query: '报表导出格式 表格文件' },
    ]
    const identityWriter: MemoryRuntimeSession = { sessionId: 'facts-session-a', userId: 'tester', projectId, cwd: resolve(cwd) }
    const identityReader: MemoryRuntimeSession = { sessionId: 'facts-session-b', userId: 'tester', projectId, cwd: resolve(cwd) }
    const sessionScopeA = bridge.scopeFor(identityWriter, 'session')
    const facts: Array<{ i: number; id: string; codename: string; query: string }> = []
    for (const [index, def] of factDefs.entries()) {
      facts.push({ i: index + 1, id: '', codename: def.codename, query: def.query })
    }
    for (let i = 0; i < facts.length; i += 1) {
      const fact = facts[i]!
      const def = factDefs[i]!
      const scope = bridge.scopeFor(identityWriter, 'project')
      const candidate = {
        scope,
        content: def.content,
        summary: def.codename,
        kind: 'semantic' as const,
        retention: 'long_term' as const,
        representation: 'explicit' as const,
        source: { type: 'user_interaction' as const, ref: `fact:${fact.codename}`, trust: 'trusted' as const, verified: true },
        importance: 0.8,
        confidence: 0.95,
        tags: ['fact', fact.codename],
        evidence: [{ id: `ev-${fact.codename}`, type: 'user_interaction' as const, ref: 'session:facts-session-a', excerpt: fact.codename, digest: sha256Hex(fact.codename), observedAt: '2026-01-01T00:00:00.000Z' }],
      }
      const written = rt.memory.writeCandidate(candidate, bridge.accessFor(scope))
      if (written.record === null || written.decision === 'duplicate') throw new Error(`fact ${fact.codename} not written: ${written.decision} ${written.reasons.join(',')}`)
      fact.id = written.record.id
    }
    // Session-scoped records must never leak to another session of the same project.
    const sessionOnlyIds: string[] = []
    const sessionDrafts = ['登录页面间距需要再紧凑一些', '导出按钮配色反馈偏暗', '移动端字号层级尚待确认', '搜索框占位文案采用中文', '空状态插画风格尚未定稿']
    for (const [index, draft] of sessionDrafts.entries()) {
      const written = rt.memory.writeCandidate({
        scope: sessionScopeA,
        content: draft,
        summary: `session-draft-${index}`,
        kind: 'episodic',
        retention: 'long_term',
        representation: 'explicit',
        source: { type: 'user_interaction', ref: `session-only:${index}`, trust: 'trusted', verified: true },
        importance: 0.5,
        confidence: 0.9,
        tags: ['session-only', `draft-${index}`],
        evidence: [{ id: `ev-s-${index}`, type: 'user_interaction', ref: 'session:facts-session-a', excerpt: draft, digest: sha256Hex(draft), observedAt: '2026-01-01T00:00:00.000Z' }],
      }, bridge.accessFor(sessionScopeA))
      if (written.record === null || !written.record.id) throw new Error(`session draft ${index} not written: ${written.decision}`)
      if (!sessionOnlyIds.includes(written.record.id)) sessionOnlyIds.push(written.record.id)
    }
    expect(sessionOnlyIds.length).toBe(5)
    expect(rt.memory.store.listAll().filter(record => record.status === 'active')).toHaveLength(35)

    // Negative controls: another project sees neither project nor session records.
    const otherProjectId = sha256Hex(resolve(otherCwd)).slice(0, 16)
    const identityOtherProject: MemoryRuntimeSession = { sessionId: 'facts-session-a', userId: 'tester', projectId: otherProjectId, cwd: resolve(otherCwd) }

    const projectIds = new Set(facts.map(fact => fact.id))
    let hitsAt5 = 0
    const usages: number[] = []
    for (const fact of facts) {
      const query = fact.query
      const recalled = bridge.recall(identityReader, query)
      const top5Ids = recalled.hits.slice(0, 5).map(hit => hit.id)
      if (top5Ids.includes(fact.id)) hitsAt5 += 1
      usages.push(recalled.tokens / bridge.contextWindowTokens)
      expect(recalled.tokens).toBeLessThanOrEqual(recalled.budget)
      expect(recalled.tokens / bridge.contextWindowTokens).toBeLessThanOrEqual(0.05)
      // No session-A-only record may appear in session B recall.
      expect(recalled.hits.some(hit => sessionOnlyIds.includes(hit.id))).toBe(false)

      const leaked = bridge.recall(identityOtherProject, query)
      expect(leaked.hits.some(hit => projectIds.has(hit.id))).toBe(false)
      expect(leaked.hits.some(hit => sessionOnlyIds.includes(hit.id))).toBe(false)
    }
    const recallAt5 = hitsAt5 / facts.length
    usages.sort((a, b) => a - b)
    const p95 = usages[Math.min(usages.length - 1, Math.ceil(0.95 * usages.length) - 1)]!
    expect(recallAt5).toBeGreaterThanOrEqual(0.8)
    expect(p95).toBeLessThanOrEqual(0.05)
  })

  it('bridges session compaction summaries, working memory, and scheduled maintenance', async () => {
    const { ctx, rt, agent } = await setup({ feature: true, script: [textResponse('好的，已记录')] })
    send(agent, '记住：发布前必须运行完整校验')
    await waitForIdle(ctx, agent)
    await rt.memoryRuntime?.flush()
    const bridge = rt.memoryRuntime!
    const cwd = resolve(agent.session.header.cwd ?? '.')
    const identity: MemoryRuntimeSession = {
      sessionId: String(agent.session.id), userId: 'tester', projectId: sha256Hex(cwd).slice(0, 16), cwd,
    }
    const scope = bridge.scopeFor(identity, 'session')
    const working = rt.memory.getWorking(scope, bridge.accessFor(scope))
    expect(working.items.some(item => item.role === 'user')).toBe(true)
    expect(working.items.some(item => item.role === 'assistant')).toBe(true)

    const summary = '项目决策：会话索引使用 SQLite FTS5，发布前运行全量校验。'
    agent.session.append('compaction/summary', {
      compactionId: brandString<SessionEventMap['compaction/summary']['compactionId']>('compact-1'),
      summary: [{ type: 'text', text: summary }],
      shadowedRange: { start: SessionSeq(0), end: SessionSeq(0) }, shadowedSeqs: [], shadowedTokenCount: 10,
      provider: 'deepseek-official', model: 'deepseek-flash',
    })
    const records = rt.memory.store.listAll()
    expect(records.some(record => record.content.includes('SQLite FTS5'))).toBe(true)
    const afterCompaction = rt.memory.getWorking(scope, bridge.accessFor(scope))
    expect(afterCompaction.items.some(item => item.content.includes('SQLite FTS5'))).toBe(true)
    const maintenance = bridge.runMaintenance()
    expect(maintenance.rebalanced).toBeGreaterThanOrEqual(0)
    expect(maintenance.consolidated).toBeGreaterThanOrEqual(0)
  })

})
