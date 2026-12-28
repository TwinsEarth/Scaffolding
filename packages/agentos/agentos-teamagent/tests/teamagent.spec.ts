import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { AgentOsError, AuditLedger, isAgentOsError } from '@deepseek-ai/dsh-agentos-core'
import {
  DockerSocketTeamSandboxDriver,
  InMemoryTeamNotificationChannel,
  LocalDirectoryTeamSandboxDriver,
  SimulatedTeamExecutorPort,
  SimulatedTeamGitMergePort,
  TEAM_ADMIN_TRANSLATIONS,
  TeamAgentSystem,
  TeamApprovalStore,
  TeamPermissionGuard,
  TeamSandboxManager,
  buildTeamLocalCommandMarkdown,
  buildTeamLocalSkillMarkdown,
  buildTeamOpenApiDocument,
  getTeamAdminMessages,
  installTeamLocalFlow,
  listTeamLocalHosts,
  listTeamMcpTools,
  matchesTeamCron,
  nextTeamCronMatch,
  parseTeamCron,
  resolveTeamLocalHost,
  type DockerSocketTransport,
  type TeamExecutorPort,
  type TeamMainBotHandler,
  type TeamScriptPort,
} from '../src/index.ts'

const START = Date.parse('2026-12-25T00:00:00.000Z')

interface Clock {
  readonly now: () => number
  readonly advance: (ms: number) => void
}

function makeClock(start = START): Clock {
  let current = start
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms
    },
  }
}

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentos-teamagent-'))
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

function errorCodeOf(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (error) {
    if (isAgentOsError(error) || error instanceof AgentOsError) return error.code
    throw error
  }
  return undefined
}

async function errorCodeOfAsync(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn()
  } catch (error) {
    if (isAgentOsError(error) || error instanceof AgentOsError) return error.code
    throw error
  }
  return undefined
}

interface Env {
  readonly system: TeamAgentSystem
  readonly clock: Clock
  readonly dir: string
  readonly audit: AuditLedger
  readonly gitMerge: SimulatedTeamGitMergePort
  readonly members: {
    readonly owner: string
    readonly dev: string
    readonly qa: string
    readonly techLead: string
    readonly designLead: string
    readonly productLead: string
    readonly viewer: string
  }
}

interface EnvOptions {
  readonly handler?: TeamMainBotHandler
  readonly scriptPort?: TeamScriptPort
  readonly executorPort?: TeamExecutorPort
  readonly maxPendingApprovalsPerProject?: number
  readonly maxActiveRunsPerProject?: number
  readonly sandboxDriver?: DockerSocketTeamSandboxDriver | LocalDirectoryTeamSandboxDriver
}

function makeEnv(options: EnvOptions = {}): Env {
  const dir = makeDir()
  const clock = makeClock()
  const audit = new AuditLedger()
  const gitMerge = new SimulatedTeamGitMergePort()
  const system = new TeamAgentSystem({
    stateDir: join(dir, 'state'),
    audit,
    now: clock.now,
    gitMerge,
    sandboxDriver: options.sandboxDriver ?? new LocalDirectoryTeamSandboxDriver(join(dir, 'sandboxes')),
    ...(options.handler !== undefined ? { mainBotHandler: options.handler } : {}),
    ...(options.scriptPort !== undefined ? { scriptPort: options.scriptPort } : {}),
    ...(options.executorPort !== undefined ? { executorPort: options.executorPort } : {}),
    ...(options.maxPendingApprovalsPerProject !== undefined
      ? { maxPendingApprovalsPerProject: options.maxPendingApprovalsPerProject }
      : {}),
    ...(options.maxActiveRunsPerProject !== undefined ? { maxActiveRunsPerProject: options.maxActiveRunsPerProject } : {}),
  })
  const register = (username: string, displayName: string) => system.directory.registerAccount({ username, password: 'password123', displayName }).id
  const members = {
    owner: register('alice', 'Alice'),
    dev: register('bob', 'Bob'),
    qa: register('carol', 'Carol'),
    techLead: register('dave', 'Dave'),
    designLead: register('erin', 'Erin'),
    productLead: register('frank', 'Frank'),
    viewer: register('grace', 'Grace'),
  }
  system.directory.createProject({
    id: 'proj-1',
    name: 'Fleet Project',
    description: 'TeamAgent test project',
    ownerId: members.owner,
    ownerName: 'Alice',
    defaultBranch: 'main',
    repoUrl: 'https://example.local/team/fleet.git',
    repoRef: 'main',
  })
  system.directory.upsertMember('proj-1', { memberId: members.dev, name: 'Bob', role: 'developer' })
  system.directory.upsertMember('proj-1', { memberId: members.qa, name: 'Carol', role: 'qa-lead' })
  system.directory.upsertMember('proj-1', { memberId: members.techLead, name: 'Dave', role: 'tech-lead' })
  system.directory.upsertMember('proj-1', { memberId: members.designLead, name: 'Erin', role: 'design-lead' })
  system.directory.upsertMember('proj-1', { memberId: members.productLead, name: 'Frank', role: 'product-lead' })
  system.directory.upsertMember('proj-1', { memberId: members.viewer, name: 'Grace', role: 'viewer' })
  return { system, clock, dir, audit, gitMerge, members }
}

describe('AgentOS TeamAgent v3.2.3', () => {
  it('v3.2.3: registers the 10 built-in coding CLI executors and resolves commands', () => {
    const { system } = makeEnv()
    const ids = system.executors.list().map(item => item.id)
    expect(ids).toEqual(expect.arrayContaining([
      'codebuddy', 'codex', 'claude-code', 'opencode', 'cursor-cli', 'antigravity', 'kimi-code', 'pi', 'deepseek-harness', 'zcode',
    ]))
    expect(ids.length).toBe(10)
    const resolved = system.executors.resolveCommand('codex', 'fix failing test')
    expect(resolved.command).toBe('codex')
    expect(resolved.args).toContain('fix failing test')
    system.executors.register({ id: 'custom-cli', displayName: 'Custom CLI', command: 'custom', args: ['--prompt'], protocol: 'argv-prompt' })
    expect(system.executors.has('custom-cli')).toBe(true)
    expect(errorCodeOf(() => system.executors.get('missing-executor'))).toBe('AGENTOS_TEAMAGENT_NOT_FOUND')
  })

  it('v3.2.3: reusable roles support CRUD, executor validation and version history', () => {
    const { system } = makeEnv()
    const builtin = system.roles.list().map(role => role.id)
    expect(builtin).toEqual(expect.arrayContaining(['product-manager', 'planner', 'architect', 'implementer', 'reviewer', 'tester', 'bug-fixer']))
    const role = system.roles.create({
      id: 'security-reviewer',
      name: 'Security Reviewer',
      systemPrompt: '只读审查安全边界与凭据处理。',
      executorId: 'claude-code',
      model: 'claude-sonnet-4',
      rules: ['不得读取明文密钥'],
      skills: ['security-review'],
      mcpTools: ['policy-check'],
      artifacts: [{ name: 'security-report', kind: 'report', required: true, description: '安全审查报告' }],
      approvalGate: { required: false, approvers: ['tech-lead'] },
      tags: ['security'],
    })
    expect(role.version).toBe(1)
    expect(errorCodeOf(() => system.roles.create({
      id: 'bad-role',
      name: 'Bad Role',
      systemPrompt: 'x',
      executorId: 'missing-cli',
    }))).toBe('AGENTOS_TEAMAGENT_EXECUTOR_UNAVAILABLE')
    const updated = system.roles.update('security-reviewer', { rules: [...role.rules, '输出必须附证据'], approvalGate: { required: true, approvers: ['tech-lead'] } })
    expect(updated.version).toBe(2)
    expect(updated.rules).toContain('输出必须附证据')
    expect(updated.approvalGate.required).toBe(true)
    expect(system.roles.history('security-reviewer')).toHaveLength(2)
    system.roles.remove('security-reviewer')
    expect(errorCodeOf(() => system.roles.get('security-reviewer'))).toBe('AGENTOS_TEAMAGENT_NOT_FOUND')
    expect(errorCodeOf(() =>{  system.roles.remove('reviewer') })).toBe('AGENTOS_TEAMAGENT_INVALID')
  })

  it('v3.2.3: SOP designer validates five node types, failure/rollback edges, versions and four built-in SOPs', () => {
    const { system } = makeEnv()
    for (const sopId of ['backend-delivery', 'frontend-delivery', 'bugfix-delivery', 'product-proposal']) {
      const sop = system.sops.resolvePublished(sopId)
      expect(sop.status).toBe('published')
      expect(sop.digest).toMatch(/^[a-f0-9]{64}$/u)
    }
    const draft = system.sops.create({
      id: 'full-flow',
      name: '全节点流程',
      description: 'agent → script → sub_sop → preview → human_gate',
      nodes: [
        { id: 'spec', name: '规格', type: 'agent', roleId: 'planner', instruction: '输出规格', dependsOn: [], consumes: [], produces: [{ name: 'spec', kind: 'markdown', required: true, description: '规格' }], retryLimit: 1 },
        { id: 'check', name: '脚本校验', type: 'script', script: 'echo ok', scriptShell: 'bash', dependsOn: ['spec'], consumes: ['spec'], produces: [{ name: 'verify-report', kind: 'test-report', required: true, description: '脚本证据' }], retryLimit: 0 },
        { id: 'proposal', name: '子 SOP', type: 'sub_sop', subSop: { sopId: 'product-proposal' }, dependsOn: ['check'], consumes: ['verify-report'], produces: [{ name: 'proposal-report', kind: 'markdown', required: true, description: '子 SOP 产物' }], retryLimit: 0 },
        { id: 'preview', name: '预览', type: 'preview', preview: { command: 'npm run preview', artifactName: 'preview' }, dependsOn: ['proposal'], consumes: ['proposal-report'], produces: [{ name: 'preview', kind: 'preview', required: false, description: '预览' }], retryLimit: 1 },
        { id: 'approve', name: '人工验收', type: 'human_gate', gate: { title: '终审', instructions: '检查产物', approvers: ['tech-lead'] }, dependsOn: ['preview'], consumes: ['preview'], produces: [], retryLimit: 0 },
      ],
      edges: [
        { from: 'spec', to: 'check', kind: 'next' },
        { from: 'check', to: 'proposal', kind: 'next' },
        { from: 'proposal', to: 'preview', kind: 'next' },
        { from: 'preview', to: 'approve', kind: 'next' },
        { from: 'check', to: 'spec', kind: 'failure' },
        { from: 'approve', to: 'spec', kind: 'rollback' },
      ],
    })
    expect(system.sops.validate(draft).ok).toBe(true)
    const v1 = system.sops.publish('full-flow')
    expect(v1.version).toBe(1)
    expect(v1.digest).toBeDefined()
    const v2draft = system.sops.createDraft('full-flow')
    expect(v2draft.version).toBe(2)
    system.sops.update('full-flow', {
      nodes: v2draft.nodes.map(node => (node.id === 'spec' ? { ...node, retryLimit: 2 } : node)),
    })
    const v2 = system.sops.publish('full-flow')
    expect(v2.version).toBe(2)
    const history = system.sops.history('full-flow')
    expect(history.map(item => item.status)).toEqual(['archived', 'published'])
    const bad = system.sops.create({
      id: 'bad-sop',
      name: 'Bad',
      nodes: [
        { id: 'a', name: 'A', type: 'agent', roleId: 'planner', dependsOn: [], consumes: [], produces: [{ name: 'a', kind: 'markdown', required: true, description: 'a' }], retryLimit: 0 },
        { id: 'b', name: 'B', type: 'human_gate', gate: { title: 'B', instructions: 'B', approvers: [] }, dependsOn: ['a'], consumes: [], produces: [], retryLimit: 0 },
      ],
      edges: [{ from: 'a', to: 'b', kind: 'rollback' }],
    })
    const validation = system.sops.validate(bad)
    expect(validation.ok).toBe(false)
    expect(validation.issues.map(issue => issue.code)).toContain('rollback_not_upstream')
    expect(errorCodeOf(() => system.sops.publish('bad-sop'))).toBe('AGENTOS_TEAMAGENT_SOP_INVALID')
  })

  it('v3.2.3: directory supports password auth with hashed sessions, project members, capabilities, theme and locale', () => {
    const { system, dir } = makeEnv()
    const account = system.directory.registerAccount({ username: 'zoe', password: 'supersecret99', displayName: 'Zoe' })
    expect('passwordHash' in account).toBe(false)
    expect('passwordSalt' in account).toBe(false)
    expect(errorCodeOf(() => system.directory.login('zoe', 'wrong-password'))).toBe('AGENTOS_TEAMAGENT_SCOPE_DENIED')
    const login = system.directory.login('zoe', 'supersecret99')
    expect(login.account.username).toBe('zoe')
    expect(system.directory.authenticate(login.token).id).toBe(account.id)
    const raw = readFileSync(join(dir, 'state', 'teamagent.directory.json'), 'utf8')
    expect(raw).not.toContain(login.token)
    expect(raw).not.toContain('supersecret99')
    expect(system.directory.setAccountTheme(account.id, 'dark').theme).toBe('dark')
    expect(system.directory.setAccountLocale(account.id, 'en-US').locale).toBe('en-US')
    expect(system.directory.supportedLocales()).toEqual(['zh-CN', 'en-US'])
    system.directory.logout(login.token)
    expect(errorCodeOf(() => system.directory.authenticate(login.token))).toBe('AGENTOS_TEAMAGENT_SCOPE_DENIED')

    const project = system.directory.getProject('proj-1')
    expect(project.members.some(member => member.memberId === system.directory.listAccounts()[0]?.id)).toBe(true)
    const env = makeEnv()
    expect(env.system.directory.can('proj-1', env.members.viewer, 'schedule')).toBe(false)
    expect(env.system.directory.can('proj-1', env.members.viewer, 'chat')).toBe(true)
    expect(errorCodeOf(() => env.system.directory.requireCapability('proj-1', env.members.viewer, 'run'))).toBe('AGENTOS_TEAMAGENT_SCOPE_DENIED')
    expect(env.system.directory.canApprove('proj-1', env.members.techLead, ['tech-lead'])).toBe(true)
    expect(errorCodeOf(() => env.system.directory.removeMember('proj-1', env.members.owner))).toBe('AGENTOS_TEAMAGENT_INVALID')
    expect(getTeamAdminMessages('zh-CN').title).toBe(TEAM_ADMIN_TRANSLATIONS['zh-CN'].title)
    expect(getTeamAdminMessages('en-US').approvals).toBe('Needs Review')
  })

  it('v3.2.3: runs a built-in SOP with executor/model/MCP/Skill overrides, artifacts, human gate and context', async () => {
    const { system, members } = makeEnv()
    const run = await system.runs.start({
      projectId: 'proj-1',
      sopId: 'backend-delivery',
      input: '实现团队计费接口',
      actorId: members.owner,
      executorId: 'codex',
      model: 'gpt-5',
      mcpTools: ['browser'],
      skills: ['delivery-checklist'],
    })
    expect(run.status).toBe('waiting_approval')
    expect(run.overrides).toMatchObject({ executorId: 'codex', model: 'gpt-5', mcpTools: ['browser'], skills: ['delivery-checklist'] })
    expect(Object.values(run.roleSnapshots).every(role => role.executorId === 'codex' && role.model === 'gpt-5')).toBe(true)
    expect(run.roleSnapshots['backend-engineer']?.mcpTools).toContain('browser')
    expect(run.roleSnapshots['backend-engineer']?.skills).toContain('delivery-checklist')
    expect(run.nodes.find(node => node.nodeId === 'plan')?.status).toBe('succeeded')
    expect(run.nodes.find(node => node.nodeId === 'implement')?.status).toBe('succeeded')
    expect(run.nodes.find(node => node.nodeId === 'verify')?.status).toBe('succeeded')
    expect(run.nodes.find(node => node.nodeId === 'approve')?.status).toBe('waiting_approval')
    expect(run.nodes.find(node => node.nodeId === 'approve')?.approvalId).toBeDefined()

    const planAttempt = run.nodes.find(node => node.nodeId === 'plan')?.attempts[0]
    expect(planAttempt?.model).toBe('gpt-5')
    expect(planAttempt?.usage.inputTokens).toBeGreaterThan(0)
    expect(planAttempt?.usage.costUsd).toBeGreaterThan(0)
    expect(run.nodes.find(node => node.nodeId === 'plan')?.attempts[0]?.toolCalls.length ?? 0).toBeGreaterThan(0)

    expect(run.artifacts.map(item => item.name)).toEqual(expect.arrayContaining(['plan', 'design', 'patch', 'test-report', 'review']))
    expect(run.artifactHistory.length).toBeGreaterThanOrEqual(5)

    const pending = system.approvals.pending('proj-1')
    expect(pending).toHaveLength(1)
    const gate = pending[0]
    expect(gate?.kind).toBe('human_gate')
    expect(gate?.approvers).toEqual([members.techLead])
    expect(errorCodeOf(() => system.approvals.decide(gate?.id ?? '', { action: 'reject', actorId: members.dev, comment: 'not approver' }))).toBe('AGENTOS_TEAMAGENT_APPROVAL_DENIED')

    const resolved = await system.runs.decideApproval(gate?.id ?? '', {
      action: 'approve',
      actorId: members.techLead,
      comment: '验收通过',
      context: '上线前请附带回滚脚本',
    })
    expect(resolved.run?.status).toBe('succeeded')
    const finished = system.runs.get(run.id)
    expect(finished.status).toBe('succeeded')
    expect(finished.nodes.find(node => node.nodeId === 'approve')?.gateContext).toBe('上线前请附带回滚脚本')
    expect(finished.finishedAt).toBeDefined()
  })

  it('v3.2.3: human gate request_changes rolls back upstream, reject fails, pause/resume/takeover/cancel are controlled', async () => {
    const { system, members } = makeEnv()
    const run = await system.runs.start({ projectId: 'proj-1', sopId: 'bugfix-delivery', input: '修复登录超时 bug', actorId: members.owner })
    const firstGate = system.approvals.pending('proj-1')[0]
    expect(firstGate?.kind).toBe('human_gate')
    const changes = await system.runs.decideApproval(firstGate?.id ?? '', {
      action: 'request_changes',
      actorId: members.qa,
      comment: '补充一个回归用例',
    })
    expect(changes.run?.status).toBe('waiting_approval')
    const afterRollback = system.runs.get(run.id)
    expect(afterRollback.rollbacks['approve']).toBe(1)
    expect(afterRollback.artifacts.find(item => item.name === 'patch')).toBeDefined()
    expect(afterRollback.artifactHistory.filter(item => item.name === 'patch').length).toBeGreaterThan(1)
    const secondGate = system.approvals.pending('proj-1')[0]
    expect(secondGate?.id).not.toBe(firstGate?.id)
    const approved = await system.runs.decideApproval(secondGate?.id ?? '', { action: 'approve', actorId: members.qa, comment: '通过' })
    expect(approved.run?.status).toBe('succeeded')

    const rejectedRun = await system.runs.start({ projectId: 'proj-1', sopId: 'product-proposal', input: '做一个新功能', actorId: members.owner })
    const rejectGate = system.approvals.pending('proj-1').find(item => item.runId === rejectedRun.id)
    const rejected = await system.runs.decideApproval(rejectGate?.id ?? '', { action: 'reject', actorId: members.productLead, comment: '不符合方向' })
    expect(rejected.run?.status).toBe('failed')

    const pausedRun = await system.runs.start({ projectId: 'proj-1', sopId: 'product-proposal', input: '暂停测试', actorId: members.owner })
    const paused = system.runs.pause(pausedRun.id, members.owner)
    expect(paused.status).toBe('paused')
    expect(paused.pausedFrom).toBe('waiting_approval')
    expect((await system.runs.advance(pausedRun.id)).status).toBe('paused')
    const resumed = await system.runs.resume(pausedRun.id, members.owner)
    expect(resumed.status).toBe('waiting_approval')

    const taken = system.runs.takeover(pausedRun.id, members.owner)
    expect(taken.status).toBe('taken_over')
    expect(taken.takenOverBy).toBe(members.owner)
    expect(system.approvals.pending('proj-1').some(item => item.runId === pausedRun.id)).toBe(false)

    const cancelRun = await system.runs.start({ projectId: 'proj-1', sopId: 'product-proposal', input: '取消测试', actorId: members.owner })
    const cancelled = system.runs.cancel(cancelRun.id, members.owner, '不需要了')
    expect(cancelled.status).toBe('cancelled')
  })

  it('v3.2.3: script gate failures self-heal via failure edges and fail after rollback limit', async () => {
    let calls = 0
    const failOnce: TeamScriptPort = {
      run() {
        calls += 1
        if (calls === 1) {
          return Promise.resolve({ exitCode: 1, stdout: '', stderr: 'test failure on first run', timedOut: false, durationMs: 5, summary: 'failed once' })
        }
        return Promise.resolve({ exitCode: 0, stdout: 'tests passed', stderr: '', timedOut: false, durationMs: 5, summary: 'passed' })
      },
    }
    const onceEnv = makeEnv({ scriptPort: failOnce })
    const healed = await onceEnv.system.runs.start({ projectId: 'proj-1', sopId: 'bugfix-delivery', input: 'first script fails', actorId: onceEnv.members.owner })
    expect(healed.status).toBe('waiting_approval')
    expect(healed.rollbacks['verify']).toBe(1)
    const verifyNode = healed.nodes.find(node => node.nodeId === 'verify')
    expect(verifyNode?.attempts.filter(attempt => !attempt.ok)).toHaveLength(1)
    expect(verifyNode?.attempts.filter(attempt => attempt.ok)).toHaveLength(1)

    const alwaysFail: TeamScriptPort = {
      run() {
        return Promise.resolve({ exitCode: 2, stdout: '', stderr: 'always fails', timedOut: false, durationMs: 5, summary: 'failed' })
      },
    }
    const failEnv = makeEnv({ scriptPort: alwaysFail })
    const failed = await failEnv.system.runs.start({ projectId: 'proj-1', sopId: 'backend-delivery', input: 'script always fails', actorId: failEnv.members.owner })
    expect(failed.status).toBe('failed')
    expect(failed.rollbacks['verify']).toBe(3)
    expect(failed.error).toContain('失败回退次数超过上限')
  })

  it('v3.2.3: permission guard supports confirm, auto-review independent reviewer and full-auto destructive interception', async () => {
    const deterministic = new TeamPermissionGuard()
    const read = await deterministic.evaluate({ projectId: 'proj-1', conversationId: 'c1', actorId: 'u1', operation: 'git status', mode: 'confirm', authorized: true })
    expect(read.decision).toBe('allow')
    expect(read.readOnly).toBe(true)
    const confirmWrite = await deterministic.evaluate({ projectId: 'proj-1', conversationId: 'c1', actorId: 'u1', operation: 'edit code: src/a.ts', mode: 'confirm', authorized: true })
    expect(confirmWrite.decision).toBe('require-human')
    const fullAuto = await deterministic.evaluate({ projectId: 'proj-1', conversationId: 'c1', actorId: 'u1', operation: 'edit code: src/a.ts', mode: 'full-auto', authorized: true })
    expect(fullAuto.decision).toBe('allow')
    const destructive = await deterministic.evaluate({ projectId: 'proj-1', conversationId: 'c1', actorId: 'u1', operation: 'edit code: clean', mode: 'full-auto', authorized: true, destructive: true })
    expect(destructive.decision).toBe('require-human')
    const highRisk = await deterministic.evaluate({ projectId: 'proj-1', conversationId: 'c1', actorId: 'u1', operation: 'rm -rf /tmp/x', mode: 'full-auto', authorized: true })
    expect(highRisk.decision).toBe('require-human')
    const unauthorized = await deterministic.evaluate({ projectId: 'proj-1', conversationId: 'c1', actorId: 'u1', operation: 'edit code: src/a.ts', mode: 'full-auto', authorized: false })
    expect(unauthorized.decision).toBe('deny')
    expect(unauthorized.reasons).toContain('issuer_not_authorized')
    const autoWithoutReviewer = await deterministic.evaluate({ projectId: 'proj-1', conversationId: 'c1', actorId: 'u1', operation: 'edit code: src/a.ts', mode: 'auto-review', authorized: true })
    expect(autoWithoutReviewer.decision).toBe('require-human')
    expect(autoWithoutReviewer.reasons).toContain('independent_reviewer_unavailable')

    let seenInput: unknown
    const reviewerGuard = new TeamPermissionGuard({
      reviewer: {
        review(input) {
          seenInput = input
          return Promise.resolve({ risk: 'low', approved: true, rationale: '常规编辑' })
        },
      },
    })
    const auto = await reviewerGuard.evaluate({ projectId: 'proj-1', conversationId: 'c1', actorId: 'u1', operation: 'edit code: src/a.ts', mode: 'auto-review', authorized: true })
    expect(auto.decision).toBe('allow')
    expect(auto.reviewer).toBe('independent-model')
    expect(Object.keys(seenInput ?? {})).not.toContain('transcript')

    const rejectingGuard = new TeamPermissionGuard({
      reviewer: { review: () => Promise.resolve({ risk: 'high', approved: false, rationale: '越界修改' }) },
    })
    const rejected = await rejectingGuard.evaluate({ projectId: 'proj-1', conversationId: 'c1', actorId: 'u1', operation: 'edit code: src/a.ts', mode: 'auto-review', authorized: true })
    expect(rejected.decision).toBe('require-human')
  })

  it('v3.2.3: approvals inbox supports pending filters, comments, reject/request_changes validation and downstream context', () => {
    const dir = makeDir()
    const store = new TeamApprovalStore(join(dir, 'approvals.json'))
    const approval = store.request({ projectId: 'p1', kind: 'human_gate', title: 'Review', instructions: 'Inspect', approvers: ['u1'], requestedBy: 'u2' })
    expect(store.pending('p1')).toHaveLength(1)
    expect(store.pending('p1', 'u2')).toHaveLength(0)
    expect(store.pending('p1', 'u1')).toHaveLength(1)
    store.addComment(approval.id, 'u1', '补充了上下文')
    expect(errorCodeOf(() => store.decide(approval.id, { action: 'request_changes', actorId: 'u1' }))).toBe('AGENTOS_TEAMAGENT_INVALID')
    const changes = store.decide(approval.id, { action: 'request_changes', actorId: 'u1', comment: '补测试', context: '新增回归用例' })
    expect(changes.status).toBe('changes_requested')
    expect(changes.decision?.context).toBe('新增回归用例')
    expect(store.list({ status: 'changes_requested' })).toHaveLength(1)
    expect(errorCodeOf(() => store.decide(approval.id, { action: 'approve', actorId: 'u1' }))).toBe('AGENTOS_TEAMAGENT_RUN_STATE_INVALID')
  })

  it('v3.2.3: chat workbench binds one workspace, mentions roles/SOPs, handles permission confirmation, previews files and archives', async () => {
    const { system, dir, members } = makeEnv()
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const workspace = await system.sandboxes.provision({ workspaceId: 'ws-1', projectId: 'proj-1', name: 'Main Workspace', repoPath: repo, targetPath: '/workspace' })
    expect(workspace.status).toBe('ready')
    const conversation = system.chat.createConversation({
      projectId: 'proj-1',
      title: '团队共享会话',
      createdBy: members.owner,
      executorId: 'codex',
      model: 'gpt-5',
      permissionMode: 'auto-review',
      workspaceId: workspace.id,
    })
    expect(conversation.workspaceId).toBe('ws-1')
    expect(errorCodeOf(() => system.chat.createConversation({
      projectId: 'proj-1',
      title: '冲突会话',
      createdBy: members.owner,
      workspaceId: workspace.id,
    }))).toBe('AGENTOS_TEAMAGENT_SCOPE_DENIED')

    const roleMsg = await system.chat.sendMessage({ conversationId: conversation.id, authorId: members.dev, content: '@role:architect 请评估这个模块的风险' })
    expect(roleMsg.status).toBe('completed')
    const roleReply = system.chat.listMessages(conversation.id).find(message => message.replyToMessageId === roleMsg.id)
    expect(roleReply?.content).toContain('只读角色咨询')
    expect(roleReply?.usage?.inputTokens).toBeGreaterThan(0)
    const files = system.chat.listGeneratedFiles(roleMsg.id)
    expect(files[0]?.path).toContain('consultations/')
    const preview = system.chat.previewGeneratedFile(roleMsg.id, files[0]?.path ?? '')
    expect(preview.content).toContain('architect')
    const download = system.chat.downloadGeneratedFile(roleMsg.id, files[0]?.path ?? '')
    expect(download.contentType).toContain('markdown')
    expect(download.content).toBe(preview.content)

    const updated = system.chat.updateSettings(conversation.id, members.owner, { permissionMode: 'confirm' })
    expect(updated.permissionMode).toBe('confirm')
    const confirmMsg = await system.chat.sendMessage({ conversationId: conversation.id, authorId: members.dev, content: '调整样式和文案' })
    expect(confirmMsg.status).toBe('completed')
    const confirmReply = system.chat.listMessages(conversation.id).find(message => message.replyToMessageId === confirmMsg.id)
    expect(confirmReply?.content).toContain('需要人工确认')
    const permissionApproval = system.approvals.pending('proj-1').find(item => item.conversationId === conversation.id)
    expect(permissionApproval?.kind).toBe('permission')
    expect(permissionApproval?.subject?.['messageId']).toBe(confirmMsg.id)

    const fullAutoConv = system.chat.createConversation({ projectId: 'proj-1', title: 'SOP 派发会话', createdBy: members.owner, executorId: 'deepseek-harness', model: 'deepseek-chat', permissionMode: 'full-auto' })
    const sopMsg = await system.chat.sendMessage({ conversationId: fullAutoConv.id, authorId: members.owner, content: '@sop:product-proposal 新需求：支持导出报表' })
    expect(sopMsg.status).toBe('completed')
    const sopReply = system.chat.listMessages(fullAutoConv.id).find(message => message.replyToMessageId === sopMsg.id)
    expect(sopReply?.runId).toBeDefined()
    const dispatched = system.runs.get(sopReply?.runId ?? '')
    expect(dispatched.status).toBe('waiting_approval')
    expect(dispatched.conversationId).toBe(fullAutoConv.id)
    expect(dispatched.overrides).toMatchObject({ executorId: 'deepseek-harness', model: 'deepseek-chat' })

    const snapshot = await system.chat.checkpointWorkspace(conversation.id, members.owner, 'before-archive')
    expect(snapshot.snapshotRef).toContain('local:ws-1:')
    const archived = await system.chat.archiveConversation(conversation.id, members.owner)
    expect(archived.status).toBe('archived')
    expect(system.sandboxes.get(workspace.id).boundConversationId).toBeUndefined()
    expect(await errorCodeOfAsync(() => system.chat.sendMessage({ conversationId: conversation.id, authorId: members.dev, content: ' archived?' }))).toBe('AGENTOS_TEAMAGENT_RUN_STATE_INVALID')
  })

  it('v3.2.3: chat queues busy turns and steer interrupts the active turn with priority', async () => {
    let calls = 0
    const order: string[] = []
    const handler: TeamMainBotHandler = async ({ message, signal }) => {
      calls += 1
      order.push(`start:${message.content}`)
      if (calls === 1) {
        await new Promise<void>((_resolve, reject) => {
          const onAbort = () => {
            reject(new Error('aborted'))
          }
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
        })
      }
      order.push(`done:${message.content}`)
      return { content: `handled:${message.content}` }
    }
    const { system, members } = makeEnv({ handler })
    const conversation = system.chat.createConversation({ projectId: 'proj-1', title: '排队与打断', createdBy: members.owner, permissionMode: 'full-auto' })
    const firstPromise = system.chat.sendMessage({ conversationId: conversation.id, authorId: members.owner, content: 'first long task' })
    while (calls === 0) await Promise.resolve()
    const second = await system.chat.sendMessage({ conversationId: conversation.id, authorId: members.dev, content: 'queued task' })
    expect(second.status).toBe('queued')
    expect(system.chat.queuedCount(conversation.id)).toBe(1)
    const steer = await system.chat.steer({ conversationId: conversation.id, authorId: members.dev, content: 'urgent steer' })
    expect(steer.steer).toBe(true)
    expect(steer.status).toBe('completed')
    await firstPromise
    await system.chat.waitForIdle(conversation.id)
    const messages = system.chat.listMessages(conversation.id)
    const firstMessage = messages.find(message => message.content === 'first long task')
    expect(firstMessage?.status).toBe('interrupted')
    expect(order.indexOf('done:urgent steer')).toBeLessThan(order.indexOf('done:queued task'))
    expect(order.filter(entry => entry.startsWith('done:'))).toEqual(['done:urgent steer', 'done:queued task'])
  })

  it('v3.2.3: sub-SOP nodes wait for child approvals, synchronize back and complete preview + parent gate', async () => {
    const { system, members } = makeEnv()
    system.sops.create({
      id: 'orchestrated-flow',
      name: '编排流程',
      nodes: [
        { id: 'spec', name: '规格', type: 'agent', roleId: 'planner', instruction: '规格', dependsOn: [], consumes: [], produces: [{ name: 'spec', kind: 'markdown', required: true, description: 'spec' }], retryLimit: 1 },
        { id: 'check', name: '脚本', type: 'script', script: 'echo gate-ok', scriptShell: 'bash', dependsOn: ['spec'], consumes: ['spec'], produces: [{ name: 'verify-report', kind: 'test-report', required: true, description: 'gate' }], retryLimit: 0 },
        { id: 'proposal', name: '子 SOP', type: 'sub_sop', subSop: { sopId: 'product-proposal' }, dependsOn: ['check'], consumes: ['verify-report'], produces: [{ name: 'proposal-report', kind: 'markdown', required: true, description: 'child artifacts' }], retryLimit: 0 },
        { id: 'preview', name: '预览', type: 'preview', preview: { command: 'npm run preview', artifactName: 'preview' }, dependsOn: ['proposal'], consumes: ['proposal-report'], produces: [{ name: 'preview', kind: 'preview', required: false, description: 'preview' }], retryLimit: 1 },
        { id: 'approve', name: '人工验收', type: 'human_gate', gate: { title: '终审', instructions: 'check', approvers: ['tech-lead'] }, dependsOn: ['preview'], consumes: ['preview'], produces: [], retryLimit: 0 },
      ],
      edges: [
        { from: 'spec', to: 'check', kind: 'next' },
        { from: 'check', to: 'proposal', kind: 'next' },
        { from: 'proposal', to: 'preview', kind: 'next' },
        { from: 'preview', to: 'approve', kind: 'next' },
        { from: 'approve', to: 'spec', kind: 'rollback' },
      ],
    })
    system.sops.publish('orchestrated-flow')
    const parent = await system.runs.start({ projectId: 'proj-1', sopId: 'orchestrated-flow', input: '端到端编排', actorId: members.owner })
    expect(parent.status).toBe('waiting_approval')
    const parentNode = parent.nodes.find(node => node.nodeId === 'proposal')
    expect(parentNode?.childRunId).toBeDefined()
    const child = system.runs.get(parentNode?.childRunId ?? '')
    expect(child.parentRun).toEqual({ runId: parent.id, nodeId: 'proposal' })
    expect(child.status).toBe('waiting_approval')
    const childGate = system.approvals.pending('proj-1').find(item => item.runId === child.id)
    expect(childGate?.approvers).toEqual([members.productLead])
    const childResolved = await system.runs.decideApproval(childGate?.id ?? '', { action: 'approve', actorId: members.productLead, comment: '子流程通过' })
    expect(childResolved.run?.status).toBe('succeeded')
    const afterChild = system.runs.get(parent.id)
    expect(afterChild.nodes.find(node => node.nodeId === 'proposal')?.status).toBe('succeeded')
    expect(afterChild.nodes.find(node => node.nodeId === 'preview')?.status).toBe('succeeded')
    expect(afterChild.status).toBe('waiting_approval')
    const parentGate = system.approvals.pending('proj-1').find(item => item.runId === parent.id)
    expect(parentGate?.kind).toBe('human_gate')
    expect(parentGate?.approvers).toEqual([members.techLead])
    const done = await system.runs.decideApproval(parentGate?.id ?? '', { action: 'approve', actorId: members.techLead, comment: '终审通过' })
    expect(done.run?.status).toBe('succeeded')
    expect(done.run?.artifacts.map(item => item.name)).toEqual(expect.arrayContaining(['spec', 'verify-report', 'proposal-report', 'preview']))
  })

  it('v3.2.3: run permission mode confirm gates every mutating node and resumes after permission approval', async () => {
    const { system, members } = makeEnv()
    let run = await system.runs.start({
      projectId: 'proj-1',
      sopId: 'product-proposal',
      input: '权限确认模式端到端',
      actorId: members.owner,
      permissionMode: 'confirm',
    })
    expect(run.status).toBe('waiting_approval')
    let permissionApprovals = 0
    for (let index = 0; index < 10; index += 1) {
      const pendingPermission = system.approvals.pending('proj-1').find(item => item.runId === run.id && item.kind === 'permission')
      if (pendingPermission === undefined) break
      permissionApprovals += 1
      const decided = await system.runs.decideApproval(pendingPermission.id, { action: 'approve', actorId: members.owner, comment: '允许执行' })
      run = decided.run ?? system.runs.get(run.id)
      expect(run.status).not.toBe('failed')
    }
    expect(permissionApprovals).toBeGreaterThanOrEqual(1)
    const gate = system.approvals.pending('proj-1').find(item => item.runId === run.id && item.kind === 'human_gate')
    expect(gate?.approvers).toEqual([members.productLead])
    const done = await system.runs.decideApproval(gate?.id ?? '', { action: 'approve', actorId: members.productLead, comment: '验收通过' })
    expect(done.run?.status).toBe('succeeded')
  })

  it('v3.2.3: Docker Socket driver speaks the Engine HTTP protocol over an injectable transport and fails closed', async () => {
    const calls: Array<{ readonly method: string; readonly path: string; readonly body: unknown }> = []
    const transport: DockerSocketTransport = {
      request(method, path, body) {
        calls.push({ method, path, body })
        if (path === '/version') return Promise.resolve({ status: 200, body: JSON.stringify({ Version: '27.0.0' }) })
        if (path === '/containers/create') return Promise.resolve({ status: 201, body: JSON.stringify({ Id: 'cid123' }) })
        if (path === '/containers/cid123/start') return Promise.resolve({ status: 204, body: '' })
        if (path.endsWith('/pause') || path.endsWith('/unpause')) return Promise.resolve({ status: 204, body: '' })
        return Promise.resolve({ status: 200, body: '{}' })
      },
    }
    const driver = new DockerSocketTeamSandboxDriver({ transport, socketPath: '/fake/docker.sock' })
    expect(await driver.health()).toEqual({ ok: true, detail: 'docker socket /fake/docker.sock' })
    const dir = makeDir()
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const manager = new TeamSandboxManager(join(dir, 'workspaces.json'), driver, new AuditLedger(), makeClock().now)
    const workspace = await manager.provision({ workspaceId: 'ws-docker', projectId: 'proj-1', name: 'Docker WS', repoPath: repo })
    expect(workspace.status).toBe('ready')
    expect(workspace.driverId).toBe('docker-socket')
    expect(workspace.sandboxId).toBe('docker:cid123')
    expect(workspace.containerId).toBe('cid123')
    const createCall = calls.find(call => call.path === '/containers/create')
    const createBody = createCall?.body as { Image: string; HostConfig: { Binds: string[] } }
    expect(createBody.Image).toBe('node:22')
    expect(createBody.HostConfig.Binds).toEqual([`${repo}:/workspace:rw`])
    expect(calls.some(call => call.method === 'POST' && call.path === '/containers/cid123/start')).toBe(true)
    expect((await manager.pause('ws-docker')).status).toBe('paused')
    expect((await manager.resume('ws-docker')).status).toBe('ready')
    expect(calls.some(call => call.path === '/containers/cid123/pause')).toBe(true)
    expect(calls.some(call => call.path === '/containers/cid123/unpause')).toBe(true)

    const failingTransport: DockerSocketTransport = {
      request(_method, path) {
        if (path === '/version') return Promise.resolve({ status: 500, body: 'daemon error' })
        return Promise.resolve({ status: 500, body: '{"message":"image missing"}' })
      },
    }
    const failingDriver = new DockerSocketTeamSandboxDriver({ transport: failingTransport, socketPath: '/fake/docker.sock' })
    expect(await failingDriver.health()).toEqual({ ok: false, detail: 'docker /version returned 500' })
    const failingManager = new TeamSandboxManager(join(dir, 'workspaces-fail.json'), failingDriver, new AuditLedger(), makeClock().now)
    expect(await errorCodeOfAsync(() => failingManager.provision({ workspaceId: 'ws-fail', projectId: 'proj-1', name: 'Fail WS', repoPath: repo }))).toBe('AGENTOS_TEAMAGENT_SANDBOX_FAILED')
    expect(failingManager.get('ws-fail').status).toBe('failed')
    const throwingDriver = new DockerSocketTeamSandboxDriver({
      transport: { request: () => Promise.reject(new Error('ECONNREFUSED')) },
      socketPath: '/fake/docker.sock',
    })
    expect((await throwingDriver.health()).ok).toBe(false)
  })

  it('v3.2.3: state slices reopen with data, audit continuity and corrupt-state fail-closed errors', async () => {
    const dir = makeDir()
    const stateDir = join(dir, 'state')
    const clock = makeClock()
    const driver = new LocalDirectoryTeamSandboxDriver(join(dir, 'sandboxes'))
    const audit = new AuditLedger()
    const open = (ledger: AuditLedger) => new TeamAgentSystem({ stateDir, audit: ledger, now: clock.now, sandboxDriver: driver })
    const first = open(audit)
    const account = first.directory.registerAccount({ username: 'persist-user', password: 'password123', displayName: 'Persist User' })
    first.directory.createProject({ id: 'proj-persist', name: 'Persist Project', description: 'persist', ownerId: account.id, ownerName: 'Persist User', defaultBranch: 'main' })
    const conversation = first.chat.createConversation({ projectId: 'proj-persist', title: '持久会话', createdBy: account.id, permissionMode: 'full-auto' })
    await first.chat.sendMessage({ conversationId: conversation.id, authorId: account.id, content: '@role:reviewer 评审持久化' })
    const run = await first.runs.start({ projectId: 'proj-persist', sopId: 'product-proposal', input: '保存等待审批状态', actorId: account.id })
    expect(run.status).toBe('waiting_approval')

    const secondAudit = new AuditLedger()
    const second = open(secondAudit)
    expect(second.directory.listAccounts().find(item => item.id === account.id)?.username).toBe('persist-user')
    expect(second.directory.getProject('proj-persist').name).toBe('Persist Project')
    expect(second.chat.getConversation(conversation.id).title).toBe('持久会话')
    expect(second.chat.listMessages(conversation.id).length).toBeGreaterThanOrEqual(2)
    expect(second.runs.get(run.id).status).toBe('waiting_approval')
    expect(second.approvals.pending('proj-persist', undefined).some(item => item.runId === run.id && item.kind === 'human_gate')).toBe(true)
    expect(second.sops.resolvePublished('product-proposal').status).toBe('published')
    expect(errorCodeOf(() => second.directory.registerAccount({ username: 'persist-user', password: 'password123' }))).toBe('AGENTOS_TEAMAGENT_INVALID')

    writeFileSync(join(stateDir, 'teamagent.roles.json'), '{ not-json', 'utf8')
    expect(errorCodeOf(() => open(new AuditLedger()))).toBe('AGENTOS_TEAMAGENT_PERSISTENCE_CORRUPT')
  })

  it('v3.2.3: cron expressions parse, match with fixed offsets and compute next fire', () => {
    const cron = parseTeamCron('0 2 * * *')
    expect([...cron.minute]).toEqual([0])
    expect([...cron.hour]).toEqual([2])
    expect(matchesTeamCron('0 2 * * *', Date.parse('2026-12-25T18:00:00.000Z'), 480)).toBe(true)
    expect(matchesTeamCron('0 2 * * *', Date.parse('2026-12-25T02:00:00.000Z'), 480)).toBe(false)
    expect(nextTeamCronMatch('*/15 * * * *', Date.parse('2026-12-25T00:07:30.000Z'), 0)).toBe(Date.parse('2026-12-25T00:15:00.000Z'))
    expect(matchesTeamCron('0 9 * * mon-fri', Date.parse('2026-12-25T01:00:00.000Z'), 480)).toBe(true)
    expect(errorCodeOf(() => parseTeamCron('0 2 * *'))).toBe('AGENTOS_TEAMAGENT_SCHEDULE_INVALID')
    expect(errorCodeOf(() => parseTeamCron('99 2 * * *'))).toBe('AGENTOS_TEAMAGENT_SCHEDULE_INVALID')
  })

  it('v3.2.3: shared versioned task template market validates placeholders, versions and publication', () => {
    const { system } = makeEnv()
    const builtins = system.schedules.listTemplates().map(template => template.id)
    expect(builtins).toEqual(expect.arrayContaining(['daily-health-scan', 'dependency-security-check', 'issue-bugfix', 'requirement-intake']))
    const rendered = system.schedules.renderTemplate('issue-bugfix', { issueId: '#42' })
    expect(rendered.text).toContain('#42')
    expect(rendered.params['severity']).toBe('medium')
    expect(errorCodeOf(() => system.schedules.renderTemplate('issue-bugfix', {}))).toBe('AGENTOS_TEAMAGENT_SCHEDULE_INVALID')
    const draft = system.schedules.createTemplate({
      id: 'nightly-triage',
      name: '夜间巡检',
      promptTemplate: '巡检范围 {{scope}}，输出 {{scope}} 摘要。',
      category: 'health',
      parameters: [{ name: 'scope', description: '范围', required: true }],
      targetSopId: 'product-proposal',
      createdBy: 'system',
    })
    expect(draft.status).toBe('draft')
    expect(errorCodeOf(() => system.schedules.publishTemplate('nightly-triage'))).toBeUndefined()
    const historyBefore = system.schedules.templateHistory('nightly-triage')
    expect(historyBefore).toHaveLength(1)
    const draft2 = system.schedules.createTemplateDraft('nightly-triage')
    expect(draft2.version).toBe(2)
    system.schedules.updateTemplate('nightly-triage', { promptTemplate: '深入巡检 {{scope}} 并输出风险清单。' })
    expect(errorCodeOf(() => system.schedules.renderTemplate('nightly-triage', { scope: 'src' }, 2))).toBe('AGENTOS_TEAMAGENT_SCHEDULE_INVALID')
    const published2 = system.schedules.publishTemplate('nightly-triage')
    expect(published2.version).toBe(2)
    const history = system.schedules.templateHistory('nightly-triage')
    expect(history.map(item => item.status)).toEqual(['archived', 'published'])
    expect(system.schedules.getTemplate('nightly-triage').version).toBe(2)
    expect(system.schedules.renderTemplate('nightly-triage', { scope: 'src' }, 1).text).toContain('巡检范围 src')
    const badDraft = system.schedules.createTemplate({
      id: 'bad-template',
      name: 'Bad',
      promptTemplate: 'hello {{missing}}',
      createdBy: 'system',
    })
    expect(badDraft.status).toBe('draft')
    expect(errorCodeOf(() => system.schedules.publishTemplate('bad-template'))).toBe('AGENTOS_TEAMAGENT_SCHEDULE_INVALID')
  })

  it('v3.2.3: AI schedules fire due tasks, auto-create requirements, and skip at queue watermarks', async () => {
    const { system, clock, dir, members } = makeEnv({ maxPendingApprovalsPerProject: 1, maxActiveRunsPerProject: 1 })
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const workspace = await system.sandboxes.provision({ workspaceId: 'ws-sched', projectId: 'proj-1', name: 'Scheduled WS', repoPath: repo })
    expect(errorCodeOf(() => system.schedules.createSchedule({
      projectId: 'proj-1',
      name: '缺少工作区',
      cron: '0 2 * * *',
      templateId: 'issue-bugfix',
      params: { issueId: '#9' },
      createdBy: members.owner,
    }))).toBe('AGENTOS_TEAMAGENT_SCHEDULE_INVALID')
    expect(errorCodeOf(() => system.schedules.createSchedule({
      projectId: 'proj-1',
      name: '缺参数',
      cron: 'bad cron',
      templateId: 'issue-bugfix',
      workspaceId: workspace.id,
      params: { issueId: '#9' },
      createdBy: members.owner,
    }))).toBe('AGENTOS_TEAMAGENT_SCHEDULE_INVALID')
    const schedule = system.schedules.createSchedule({
      projectId: 'proj-1',
      name: '夜间 Issue 修复',
      cron: '0 2 * * *',
      timezoneOffsetMinutes: 480,
      templateId: 'requirement-intake',
      params: { title: '夜间巡检自动需求', summary: '自动检查 #77 的回归状态' },
      workspaceId: workspace.id,
      createRequirement: true,
      createdBy: members.owner,
    })
    expect(schedule.enabled).toBe(true)
    expect(schedule.nextRunAt).toBe('2026-12-25T18:00:00.000Z')
    const early = await system.schedules.tick(clock.now())
    expect(early.results).toHaveLength(0)
    clock.advance(18 * 60 * 60 * 1000)
    const fired = await system.schedules.tick(clock.now())
    expect(fired.results).toHaveLength(1)
    expect(fired.results[0]?.status).toBe('started')
    const runId = fired.results[0]?.runId ?? ''
    const requirementId = fired.results[0]?.requirementId ?? ''
    const requirement = system.delivery.getRequirement(requirementId)
    expect(requirement.source).toBe('schedule')
    expect(requirement.labels).toEqual(expect.arrayContaining(['scheduled', 'template:requirement-intake']))
    expect(requirement.description).toContain('自动检查 #77 的回归状态')
    expect(requirement.status).toBe('waiting_approval')
    const run = system.runs.get(runId)
    expect(run.requirementId).toBe(requirementId)
    expect(run.workspaceId).toBe(workspace.id)
    expect(run.overrides).toBeUndefined()
    const stored = system.schedules.getSchedule(schedule.id)
    expect(stored.lastRunId).toBe(runId)
    expect(stored.lastResult).toBe('waiting_approval')
    expect(stored.nextRunAt).toBe('2026-12-26T18:00:00.000Z')
    const noDue = await system.schedules.tick(clock.now())
    expect(noDue.results).toHaveLength(0)

    const watermarkSchedule = system.schedules.createSchedule({
      projectId: 'proj-1',
      name: '每分钟新需求',
      cron: '* * * * *',
      timezoneOffsetMinutes: 0,
      templateId: 'requirement-intake',
      params: { title: '自动需求', summary: '每分钟检查' },
      createRequirement: true,
      createdBy: members.owner,
    })
    clock.advance(90_000)
    const skipped = await system.schedules.tick(clock.now())
    expect(skipped.results).toHaveLength(1)
    expect(skipped.results[0]?.status).toBe('skipped')
    expect(['active_runs_watermark', 'needs_review_watermark']).toContain(skipped.results[0]?.reason)
    expect(system.schedules.getSchedule(watermarkSchedule.id).lastResult).toBe('skipped')
    const disabled = system.schedules.setScheduleEnabled(watermarkSchedule.id, false, members.owner)
    expect(disabled.enabled).toBe(false)
    expect(disabled.nextRunAt).toBeUndefined()
    expect(errorCodeOf(() => system.schedules.updateSchedule(schedule.id, members.viewer, { name: 'hack' }))).toBe('AGENTOS_TEAMAGENT_SCOPE_DENIED')
  })

  it('v3.2.3: delivery tracks requirements to MRs, merge approvals, direct merges and detects merged state', async () => {
    const { system, members } = makeEnv()
    const requirement = system.delivery.createRequirement({
      projectId: 'proj-1',
      title: '支付域对账需求',
      description: '新增对账导出能力',
      authorId: members.owner,
      labels: ['domain:payments'],
      priority: 'high',
    })
    expect(requirement.status).toBe('open')
    const dispatched = await system.delivery.dispatchRequirement(requirement.id, {
      actorId: members.owner,
      sopId: 'backend-delivery',
      executorId: 'claude-code',
      model: 'claude-sonnet-4',
      skills: ['payments-domain'],
    })
    expect(dispatched.run.status).toBe('waiting_approval')
    expect(dispatched.requirement.status).toBe('waiting_approval')
    expect(dispatched.run.overrides).toMatchObject({ executorId: 'claude-code', model: 'claude-sonnet-4', skills: ['payments-domain'] })
    const gate = system.approvals.pending('proj-1').find(item => item.runId === dispatched.run.id)
    await system.runs.decideApproval(gate?.id ?? '', { action: 'approve', actorId: members.techLead, comment: '通过' })
    const synced = system.delivery.syncRequirementFromRun(dispatched.run.id, members.owner)
    expect(synced?.status).toBe('ready_for_delivery')
    const { mr, requirement: mrRequirement } = await system.delivery.createMergeRequest({
      requirementId: requirement.id,
      actorId: members.owner,
      sourceBranch: 'feat/payments-reconciliation',
      provider: 'github',
    })
    expect(mr.status).toBe('open')
    expect(mrRequirement.status).toBe('mr_open')
    expect(system.delivery.listMergeRequests({ projectId: 'proj-1' })).toHaveLength(1)
    const approval = system.delivery.requestMergeApproval(mr.id, members.owner, [members.techLead])
    expect(approval.kind).toBe('merge')
    expect(await errorCodeOfAsync(() => system.delivery.mergeApprovedMergeRequest(approval.id, mr.id, members.owner))).toBe('AGENTOS_TEAMAGENT_APPROVAL_DENIED')
    system.approvals.decide(approval.id, { action: 'approve', actorId: members.techLead, comment: '同意合并' })
    const merged = await system.delivery.mergeApprovedMergeRequest(approval.id, mr.id, members.owner)
    expect(merged.mr.status).toBe('merged')
    expect(merged.requirement?.status).toBe('merged')
    expect(merged.requirement?.mergedAt).toBeDefined()

    const secondReq = system.delivery.createRequirement({ projectId: 'proj-1', title: '直接合并', description: 'x', authorId: members.owner })
    const secondMr = await system.delivery.createMergeRequest({ requirementId: secondReq.id, actorId: members.owner, sourceBranch: 'feat/direct', provider: 'gitlab' })
    expect(await errorCodeOfAsync(() => system.delivery.mergeMergeRequest(secondMr.mr.id, members.owner, 'direct merge'))).toBe('AGENTOS_TEAMAGENT_APPROVAL_DENIED')
    expect(system.delivery.getMergeRequest(secondMr.mr.id).status).toBe('open')
    const secondApproval = system.delivery.requestMergeApproval(secondMr.mr.id, members.owner, [members.techLead])
    system.approvals.decide(secondApproval.id, { action: 'approve', actorId: members.techLead, comment: '同意直接合并请求' })
    const approvedSecond = await system.delivery.mergeApprovedMergeRequest(secondApproval.id, secondMr.mr.id, members.owner)
    expect(approvedSecond.mr.status).toBe('merged')
    expect(await system.delivery.detectMerges('proj-1', members.owner)).toHaveLength(0)
    expect(system.delivery.listMergeRequests({ projectId: 'proj-1', status: 'merged' })).toHaveLength(2)
  })

  it('v3.2.3: integration batch resolves merge conflicts by dispatching a repair SOP and creates a summary MR', async () => {
    const { system, gitMerge, members } = makeEnv()
    const reqA = system.delivery.createRequirement({ projectId: 'proj-1', title: '改动 A', description: 'A', authorId: members.owner })
    const reqB = system.delivery.createRequirement({ projectId: 'proj-1', title: '改动 B', description: 'B', authorId: members.owner })
    const mrA = await system.delivery.createMergeRequest({ requirementId: reqA.id, actorId: members.owner, sourceBranch: 'feat/a', targetBranch: 'main' })
    const mrB = await system.delivery.createMergeRequest({ requirementId: reqB.id, actorId: members.owner, sourceBranch: 'feat/b', targetBranch: 'main' })
    gitMerge.queueConflict('feat/a', 'integration/sprint', { files: ['src/shared.ts'], summary: 'both branches changed src/shared.ts' })
    const batch = await system.delivery.mergeIntegrationBatch({
      projectId: 'proj-1',
      integrationBranch: 'integration/sprint',
      mrIds: [mrA.mr.id, mrB.mr.id],
      actorId: members.owner,
      repairSopId: 'bugfix-delivery',
    })
    expect(batch.status).toBe('conflict')
    const stepA = batch.steps[0]
    expect(stepA?.status).toBe('conflict')
    expect(stepA?.repairRunId).toBeDefined()
    const repairRun = system.runs.get(stepA?.repairRunId ?? '')
    expect(repairRun.status).toBe('waiting_approval')
    const repairGate = system.approvals.pending('proj-1').find(item => item.runId === repairRun.id)
    await system.runs.decideApproval(repairGate?.id ?? '', { action: 'approve', actorId: members.qa, comment: '冲突修复通过' })
    const resumed = await system.delivery.continueIntegrationBatch(batch.id, members.owner)
    expect(resumed.status).toBe('completed')
    expect(resumed.steps.map(step => step.status)).toEqual(['merged', 'merged'])
    expect(resumed.summaryMr).toBeDefined()
    const summary = system.delivery.getMergeRequest(resumed.summaryMr?.id ?? '')
    expect(summary.requirementId).toBe(`batch:${batch.id}`)
    expect(summary.sourceBranch).toBe('integration/sprint')
    expect(summary.status).toBe('open')
    expect(system.delivery.listBatches('proj-1')).toHaveLength(1)
  })

  it('v3.2.3: insights aggregates engineering metrics, business domains, token/cost rows and exports HTML/SVG', async () => {
    const { system, members } = makeEnv()
    const requirement = system.delivery.createRequirement({
      projectId: 'proj-1',
      title: '支付域自动对账',
      description: 'spec',
      authorId: members.owner,
      labels: ['domain:payments'],
    })
    const dispatched = await system.delivery.dispatchRequirement(requirement.id, { actorId: members.owner, sopId: 'backend-delivery', model: 'claude-sonnet-4' })
    const gate = system.approvals.pending('proj-1').find(item => item.runId === dispatched.run.id)
    await system.runs.decideApproval(gate?.id ?? '', { action: 'approve', actorId: members.techLead, comment: 'ok' })
    const conv = system.chat.createConversation({ projectId: 'proj-1', title: '洞察会话', createdBy: members.owner, executorId: 'codex', model: 'gpt-5', permissionMode: 'full-auto' })
    await system.chat.sendMessage({ conversationId: conv.id, authorId: members.owner, content: '@role:reviewer 请简短评审' })
    const report = system.insights.buildReport('proj-1')
    expect(report.projectId).toBe('proj-1')
    expect(report.runs.total).toBe(1)
    expect(report.runs.succeeded).toBe(1)
    expect(report.runs.attempts).toBeGreaterThan(0)
    expect(report.runs.successRate).toBe(1)
    expect(report.requirements.total).toBe(1)
    expect(report.requirements.merged).toBe(0)
    expect(report.chat.conversations).toBe(1)
    expect(report.chat.messages).toBeGreaterThanOrEqual(2)
    expect(report.costs.inputTokens).toBeGreaterThan(0)
    expect(report.costs.totalUsd).toBeGreaterThan(0)
    expect(report.costs.byModel.some(row => row.key === 'claude-sonnet-4')).toBe(true)
    expect(report.costs.byModel.some(row => row.key === 'gpt-5')).toBe(true)
    expect(report.costs.bySop.some(row => row.key === 'backend-delivery@1')).toBe(true)
    expect(report.costs.byConversation.some(row => row.key === conv.id)).toBe(true)
    const payments = report.domains.find(domain => domain.domain === 'payments')
    expect(payments?.requirements).toBe(1)
    expect(payments?.runs).toBe(1)
    expect(payments?.costUsd ?? 0).toBeGreaterThan(0)
    const html = system.insights.exportHtml('proj-1')
    expect(html).toContain('<!doctype html>')
    expect(html).toContain('TeamAgent Engineering Report')
    expect(html).toContain('<svg')
    expect(html).toContain('payments')
    const svg = system.insights.exportSvg('proj-1')
    expect(svg.startsWith('<svg')).toBe(true)
    expect(svg).toContain('Business domains')
  })

  it('v3.2.3: engineering RSI reviews a failed run, scores health and applies prescriptions into SOP and roles', async () => {
    const simulated = new SimulatedTeamExecutorPort()
    const failingExecutor: TeamExecutorPort = {
      execute(request) {
        if (request.role.id === 'backend-engineer') {
          return Promise.resolve({
            ok: false,
            exitCode: 1,
            summary: '实现节点失败：类型错误',
            output: 'TS2322 type error in src/service.ts',
            artifacts: [],
            toolCalls: [{ tool: 'executor', summary: 'deepseek-harness exited 1', ok: false, at: new Date().toISOString() }],
            usage: { inputTokens: 120, outputTokens: 30 },
            error: 'TS2322 type error in src/service.ts',
          })
        }
        return simulated.execute(request)
      },
    }
    const { system, members } = makeEnv({ executorPort: failingExecutor })
    system.sops.create({
      id: 'rsi-flow',
      name: 'RSI 复盘流程',
      nodes: [
        { id: 'build', name: '实现', type: 'agent', roleId: 'backend-engineer', instruction: '实现服务端改动', dependsOn: [], consumes: [], produces: [{ name: 'patch', kind: 'patch', required: true, description: '代码改动' }], retryLimit: 1 },
      ],
      edges: [],
    })
    system.sops.publish('rsi-flow')
    const run = await system.runs.start({ projectId: 'proj-1', sopId: 'rsi-flow', input: '失败运行用于复盘', actorId: members.owner })
    expect(run.status).toBe('failed')
    expect(run.nodes[0]?.attempts.filter(attempt => !attempt.ok)).toHaveLength(2)
    const sopBefore = system.sops.resolvePublished('rsi-flow')
    const roleBefore = system.roles.get('backend-engineer')
    const prescription = system.evolution.reviewRun(run.id, { gateCommand: 'npm test' })
    expect(prescription.runId).toBe(run.id)
    expect(prescription.healthScore).toBeLessThan(90)
    expect(prescription.healthScore).toBeGreaterThanOrEqual(0)
    expect(prescription.items.length).toBeGreaterThanOrEqual(3)
    expect(prescription.diagnosis.some(line => line.includes('节点 build 失败'))).toBe(true)
    expect(prescription.diagnosis.some(line => line.includes('Token'))).toBe(true)
    const kinds = prescription.items.map(item => item.kind)
    expect(kinds).toEqual(expect.arrayContaining(['sop', 'role', 'gate']))
    expect(prescription.items.some(item => item.rolePatch?.requireApprovalGate === true && item.targetRoleId === 'backend-engineer')).toBe(true)
    expect(prescription.items.some(item => item.sopPatch?.retryLimit?.['build'] === 2)).toBe(true)
    const scriptGate = prescription.items.find(item => item.sopPatch?.addGate !== undefined)
    expect(scriptGate?.sopPatch?.addGate?.command).toBe('npm test')
    expect(scriptGate?.sopPatch?.addGate?.afterNodeId).toBe('build')
    expect(system.evolution.reviewRun(run.id)).toEqual(prescription)
    const applied = system.evolution.applyPrescription(prescription.id, { actorId: members.owner })
    expect(applied.prescription.status).toBe('applied')
    expect(applied.appliedItemIds.length).toBe(prescription.items.length)
    expect(applied.roleVersions['backend-engineer']).toBeGreaterThan(roleBefore.version)
    expect(applied.sopVersions['rsi-flow']).toBeGreaterThan(sopBefore.version)
    const roleAfter = system.roles.get('backend-engineer')
    expect(roleAfter.rules.length).toBeGreaterThan(roleBefore.rules.length)
    expect(roleAfter.rules.some(rule => rule.includes('RSI'))).toBe(true)
    expect(roleAfter.approvalGate.required).toBe(true)
    const sopAfter = system.sops.resolvePublished('rsi-flow')
    expect(sopAfter.version).toBe(applied.sopVersions['rsi-flow'])
    expect(sopAfter.nodes.find(node => node.id === 'build')?.retryLimit).toBe(2)
    expect(sopAfter.nodes.find(node => node.id.startsWith('rsi-gate-'))?.script).toBe('npm test')
    expect(system.evolution.listPrescriptions('proj-1')).toHaveLength(1)
    expect(errorCodeOf(() => system.evolution.applyPrescription('missing'))).toBe('AGENTOS_TEAMAGENT_NOT_FOUND')

    const secondRun = await system.runs.start({ projectId: 'proj-1', sopId: 'rsi-flow', input: '第二个失败运行', actorId: members.owner })
    expect(secondRun.status).toBe('failed')
    const dismissedCandidate = system.evolution.reviewRun(secondRun.id)
    const dismissed = system.evolution.dismissPrescription(dismissedCandidate.id)
    expect(dismissed.status).toBe('dismissed')
    expect(errorCodeOf(() => system.evolution.applyPrescription(dismissed.id))).toBe('AGENTOS_TEAMAGENT_RUN_STATE_INVALID')
  })

  it('v3.2.3: local installer installs, detects, upgrades with force and uninstalls host delivery flows', () => {
    const project = makeDir()
    expect(listTeamLocalHosts().map(host => host.id)).toEqual(['claude', 'codebuddy', 'codex', 'cursor', 'pi', 'deepseek-harness', 'hermes'])
    expect(resolveTeamLocalHost('claude-code').id).toBe('claude')
    expect(resolveTeamLocalHost('dsh').id).toBe('deepseek-harness')
    expect(errorCodeOf(() => resolveTeamLocalHost('unknown-host'))).toBe('AGENTOS_TEAMAGENT_INVALID')
    const first = installTeamLocalFlow({ host: 'claude', targetDir: project })
    expect(first.installed).toBe(true)
    expect(first.files.map(item => item.action)).toEqual(['create', 'create'])
    const skillPath = join(project, '.claude', 'skills', 'loopforge-delivery', 'SKILL.md')
    const commandPath = join(project, '.claude', 'commands', 'start-devflow.md')
    expect(existsSync(skillPath)).toBe(true)
    expect(existsSync(commandPath)).toBe(true)
    expect(readFileSync(skillPath, 'utf8')).toContain('loopforge-delivery')
    expect(readFileSync(commandPath, 'utf8')).toContain('/start-devflow "需求"')
    expect(buildTeamLocalSkillMarkdown()).toContain('不可逆红线')
    const claude = resolveTeamLocalHost('claude')
    expect(buildTeamLocalCommandMarkdown(claude)).toContain('不合入、不关单')
    expect(installTeamLocalFlow({ host: 'claude-code', targetDir: project }).installed).toBe(false)
    writeFileSync(commandPath, 'customized', 'utf8')
    const conflict = installTeamLocalFlow({ host: 'claude', targetDir: project })
    expect(conflict.installed).toBe(false)
    expect(conflict.files.find(item => item.relativePath.endsWith('start-devflow.md'))?.conflict).toBe(true)
    const forcedDryRun = installTeamLocalFlow({ host: 'claude', targetDir: project, force: true, dryRun: true })
    expect(forcedDryRun.dryRun).toBe(true)
    expect(forcedDryRun.installed).toBe(false)
    expect(forcedDryRun.files.find(item => item.relativePath.endsWith('start-devflow.md'))?.action).toBe('update')
    expect(readFileSync(commandPath, 'utf8')).toBe('customized')
    const forced = installTeamLocalFlow({ host: 'claude', targetDir: project, force: true })
    expect(forced.installed).toBe(true)
    expect(readFileSync(commandPath, 'utf8')).toContain('/start-devflow "需求"')
    for (const host of listTeamLocalHosts()) {
      const result = installTeamLocalFlow({ host: host.id, targetDir: project, dryRun: true })
      expect(result.files).toHaveLength(2)
      expect(result.host).toBe(host.id)
    }
    expect(installTeamLocalFlow({ host: 'hermes', targetDir: project }).installed).toBe(true)
    const { system } = makeEnv()
    const removed = system.local.uninstall({ host: 'hermes-agent', targetDir: project })
    expect(removed.removed).toHaveLength(2)
    expect(removed.missing).toHaveLength(0)
    expect(existsSync(join(project, '.hermes', 'skills', 'loopforge-delivery', 'SKILL.md'))).toBe(false)
    expect(existsSync(join(project, '.hermes', 'commands', 'start-devflow.md'))).toBe(false)
    expect(system.local.detectHosts(project).map(host => host.id)).toEqual(expect.arrayContaining(['claude']))
    expect(system.local.descriptor.trigger).toBe('/start-devflow "需求"')
  })

  it('v3.2.3: notifications, OpenAPI description, MCP tools, workers, sandbox state and system facade integrate', async () => {
    const { system, members, dir, audit } = makeEnv()
    expect(system.sandboxes.driverId()).toBe('local-directory')
    const repo = join(dir, 'repo2')
    mkdirSync(repo, { recursive: true })
    const workspace = await system.sandboxes.provision({ workspaceId: 'ws-int', projectId: 'proj-1', name: 'Integration WS', repoPath: repo })
    expect(workspace.status).toBe('ready')
    const paused = await system.sandboxes.pause('ws-int')
    expect(paused.status).toBe('paused')
    const resumed = await system.sandboxes.resume('ws-int')
    expect(resumed.status).toBe('ready')
    const snapshot = await system.sandboxes.snapshot('ws-int', 'checkpoint-1')
    expect(snapshot.snapshotRef).toBe('local:ws-int:checkpoint-1')
    const exec = await system.sandboxes.exec('ws-int', 'echo teamagent-ok')
    expect(exec.exitCode).toBe(0)
    expect(exec.stdout).toContain('teamagent-ok')
    const archived = await system.sandboxes.archive('ws-int')
    expect(archived.status).toBe('archived')

    const worker = system.workers.register({ id: 'worker-1', kind: 'local', name: 'Local Mac', capabilities: ['node', 'docker'], maxConcurrency: 2 })
    expect(worker.status).toBe('online')
    const selected = system.workers.select({ capabilities: ['node'] })
    expect(selected?.id).toBe('worker-1')
    expect(system.workers.select({ capabilities: ['rust'] })).toBeUndefined()
    const acquired = system.workers.acquire('worker-1')
    expect(acquired.running).toBe(1)
    expect(system.workers.acquire('worker-1').running).toBe(2)
    expect(errorCodeOf(() => system.workers.acquire('worker-1'))).toBe('AGENTOS_TEAMAGENT_RUN_STATE_INVALID')
    expect(system.workers.select({ capabilities: ['node'] })).toBeUndefined()
    expect(system.workers.release('worker-1').running).toBe(1)
    expect(system.workers.release('worker-1').running).toBe(0)

    const channel = new InMemoryTeamNotificationChannel()
    system.notifications.registerChannel(channel)
    expect(system.notifications.listChannels()).toHaveLength(1)
    const run = await system.runs.start({ projectId: 'proj-1', sopId: 'product-proposal', input: '通知测试', actorId: members.owner })
    const notification = await system.notifyRun(run.id)
    expect(notification?.kind).toBe('run.waiting_approval')
    expect(notification?.deliveries[0]).toMatchObject({ channelId: 'memory', ok: true })
    expect(channel.list()).toHaveLength(1)
    const sent = await system.notifications.send({ kind: 'generic', title: 'Hello', body: 'World', projectId: 'proj-1' })
    expect(sent.deliveries.every(delivery => delivery.ok)).toBe(true)
    expect(system.notifications.listNotifications('proj-1')).toHaveLength(2)

    const openApi = system.openApi()
    expect(openApi['openapi']).toBe('3.1.0')
    expect(JSON.stringify(openApi)).toContain('/api/v1/runs/{runId}/takeover')
    expect(buildTeamOpenApiDocument()['openapi']).toBe('3.1.0')
    const tools = system.mcpTools()
    expect(tools.length).toBeGreaterThanOrEqual(15)
    expect(tools.map(tool => tool['name'])).toEqual(expect.arrayContaining(['team_start_sop_run', 'team_decide_approval', 'team_rsi_review', 'team_local_install']))
    expect(listTeamMcpTools().length).toBe(tools.length)
    expect(audit.list({ kindPrefix: 'teamagent.' }).length).toBeGreaterThan(0)
    expect(channel.list()[0]?.id).toBeTruthy()
  })
  it('v3.2.4: denies sandbox traversal and symlink escape, unauthorized chat, approver spoofing and lost state writes', async () => {
    const { system, members, dir } = makeEnv()
    const sandboxRoot = join(dir, 'sandboxes')
    expect(await errorCodeOfAsync(() => system.sandboxes.provision({
      workspaceId: '../escaped-workspace', projectId: 'proj-1', name: 'Escape', repoPath: dir,
    }))).toBe('AGENTOS_TEAMAGENT_INVALID')
    expect(existsSync(join(dir, 'escaped-workspace'))).toBe(false)
    expect(existsSync(join(sandboxRoot, '..', 'escaped-workspace'))).toBe(false)

    const outside = join(dir, 'outside-target')
    mkdirSync(outside, { recursive: true })
    mkdirSync(sandboxRoot, { recursive: true })
    const { symlinkSync } = await import('node:fs')
    symlinkSync(outside, join(sandboxRoot, 'symlinked'))
    const symlinkDriver = new LocalDirectoryTeamSandboxDriver(sandboxRoot)
    expect(await errorCodeOfAsync(() => symlinkDriver.create({
      workspaceId: 'symlinked', projectId: 'proj-1', image: 'local', repoPath: dir, targetPath: '/workspace',
    }))).toBe('AGENTOS_TEAMAGENT_SANDBOX_FAILED')
    expect(existsSync(join(outside, '.teamagent-workspace.json'))).toBe(false)

    const viewerConv = system.chat.createConversation({
      projectId: 'proj-1', title: 'viewer 越权写入', createdBy: members.owner, permissionMode: 'auto-review',
    })
    const viewerMsg = await system.chat.sendMessage({ conversationId: viewerConv.id, authorId: members.viewer, content: 'edit code: src/secret.ts' })
    const viewerReply = system.chat.listMessages(viewerConv.id).find(message => message.replyToMessageId === viewerMsg.id)
    expect(viewerReply?.content).toContain('权限拒绝')
    expect(viewerReply?.content).not.toContain('已按')
    expect(system.approvals.pending('proj-1').filter(item => item.conversationId === viewerConv.id)).toHaveLength(0)

    expect(await errorCodeOfAsync(() => system.runs.start({
      projectId: 'proj-1', sopId: 'backend-delivery', input: 'viewer 试图派发', actorId: members.viewer,
    }))).toBe('AGENTOS_TEAMAGENT_SCOPE_DENIED')

    const outsider = system.directory.registerAccount({ username: 'outsider', password: 'password123', displayName: 'Outsider' }).id
    const openApproval = system.approvals.request({
      projectId: 'proj-1', kind: 'human_gate', title: '空审批人列表', instructions: '仅项目内有 approve 能力成员可审批', approvers: [], requestedBy: members.owner,
    })
    expect(errorCodeOf(() => system.approvals.decide(openApproval.id, { action: 'approve', actorId: outsider, comment: '外部人' }))).toBe('AGENTOS_TEAMAGENT_APPROVAL_DENIED')
    expect(errorCodeOf(() => system.approvals.decide(openApproval.id, { action: 'approve', actorId: members.viewer, comment: '无审批能力' }))).toBe('AGENTOS_TEAMAGENT_APPROVAL_DENIED')
    expect(system.directory.canApprove('proj-1', outsider, [])).toBe(false)
    expect(system.directory.canApprove('proj-1', members.viewer, [])).toBe(false)
    expect(system.directory.canApprove('proj-1', members.techLead, [])).toBe(true)
    system.approvals.decide(openApproval.id, { action: 'approve', actorId: members.techLead, comment: '项目审批人通过' })

    const statePath = join(dir, 'concurrent-state.json')
    const { TeamStateFile } = await import('../src/io.ts')
    const writerA = new TeamStateFile<{ items: { id: string; value: string }[] }>(statePath, 'test.concurrent', () => ({ items: [] }))
    const writerB = new TeamStateFile<{ items: { id: string; value: string }[] }>(statePath, 'test.concurrent', () => ({ items: [] }))
    expect(writerA.load().items).toEqual([])
    expect(writerB.load().items).toEqual([])
    writerA.save({ items: [{ id: 'a', value: 'A' }] })
    writerB.save({ items: [{ id: 'b', value: 'B' }] })
    const reloaded = new TeamStateFile<{ items: { id: string; value: string }[] }>(statePath, 'test.concurrent', () => ({ items: [] }))
    expect(reloaded.load().items.map(item => item.id)).toEqual(['a', 'b'])
    const writerC = new TeamStateFile<{ items: { id: string; value: string }[] }>(statePath, 'test.concurrent', () => ({ items: [] }))
    writerC.load()
    writerC.save({ items: [{ id: 'a', value: 'A' }] })
    expect(reloaded.load().items.map(item => item.id)).toEqual(['a'])
  })

})
