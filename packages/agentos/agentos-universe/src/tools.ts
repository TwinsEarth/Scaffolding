import { AgentOsError, isRecord } from '@deepseek-ai/dsh-agentos-core'
import { computeResultDigest } from '@deepseek-ai/dsh-agentos-task-mesh'
import type { CreateTaskInput, TaskScope } from '@deepseek-ai/dsh-agentos-task-mesh'
import type { UniverseController } from './universe.ts'
import type { MissionState } from './types.ts'
import type { W2mDispatchMode } from './w2m.ts'
import { jsonObject } from './json.ts'
import type { AgentOsToolSpec, ToolCallerContext } from './types.ts'

/**
 * Exact ordered list of the 27 main-Agent-only tool names (design section 8).
 */
export const MAIN_AGENT_TOOL_NAMES = [
  'universe_adopt',
  'universe_release',
  'universe_pause',
  'universe_resume',
  'universe_spawn_session',
  'mission_plan',
  'mission_update',
  'mission_review',
  'sandbox_spawn',
  'sandbox_exec',
  'sandbox_snapshot',
  'sandbox_promote',
  'sandbox_archive',
  'task_publish',
  'task_claim',
  'task_submit',
  'task_verify',
  'task_vote',
  'task_split',
  'task_merge',
  'task_settle',
  'token_intelligence_plan',
  'token_intelligence_status',
  'fleet_dispatch',
  'fleet_status',
  'network_publish',
  'network_claim',
] as const

/**
 * MainAgentToolName type contract.
 */
export type MainAgentToolName = (typeof MAIN_AGENT_TOOL_NAMES)[number]

function isRecordArgs(args: unknown): Record<string, unknown> {
  return isRecord(args) ? args : {}
}

function refText(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

function reqStr(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', `工具参数 ${key} 必须是非空字符串`)
  }
  return value
}

function optStr(args: Record<string, unknown>, key: string, fallback?: string): string | undefined {
  const value = args[key]
  if (typeof value === 'string' && value.trim() !== '') return value
  return fallback
}

function numArg(args: Record<string, unknown>, key: string, fallback: number): number {
  const value = args[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function strArray(args: Record<string, unknown>, key: string): string[] {
  const value = args[key]
  if (!Array.isArray(value)) return []
  return value.filter((x): x is string => typeof x === 'string')
}

function objArray(args: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const value = args[key]
  if (!Array.isArray(value)) return []
  return value.filter(isRecord)
}

function hasFiatFields(args: Record<string, unknown>): boolean {
  for (const key of ['fiatAmount', 'amountFiat', 'currencyFiat', 'rmb', 'cny', 'usd', 'fiat', 'cashAmount']) {
    if (args[key] !== undefined) return true
  }
  const currency = args['currency']
  return typeof currency === 'string' && currency.toLowerCase() !== 'credit'
}

function assertNoFiat(args: Record<string, unknown>): void {
  if (hasFiatFields(args)) {
    throw new AgentOsError('AGENTOS_FIAT_PAYMENT_FORBIDDEN', '外部悬赏与结算只允许 credits/quota 积分，禁止法币支付或提现（Decision 3）')
  }
}

function taskInputFromRaw(raw: Record<string, unknown>, fallbackCreatedBy: string): CreateTaskInput {
  assertNoFiat(raw)
  const rewardAmount = raw['rewardCredits'] !== undefined ? numArg(raw, 'rewardCredits', 0) : numArg(raw, 'reward', 0)
  const reward = rewardAmount > 0 ? { unit: 'credit' as const, amount: Math.floor(rewardAmount) } : undefined
  const scopeRaw = raw['scope']
  const scope: TaskScope = scopeRaw === 'fleet' || scopeRaw === 'network' ? scopeRaw : 'local'
  const riskRaw = raw['riskClass']
  const riskClass: 'low' | 'medium' | 'high' = riskRaw === 'medium' || riskRaw === 'high' ? riskRaw : 'low'
  const deadline = optStr(raw, 'deadline')
  const taskId = optStr(raw, 'taskId')
  const rootTaskId = optStr(raw, 'rootTaskId')
  const parentTaskId = optStr(raw, 'parentTaskId')
  return {
    ...(taskId !== undefined ? { taskId } : {}),
    ...(rootTaskId !== undefined ? { rootTaskId } : {}),
    ...(parentTaskId !== undefined ? { parentTaskId } : {}),
    scope,
    title: reqStr(raw, 'title'),
    goal: optStr(raw, 'goal', optStr(raw, 'title', 'untitled') ?? 'untitled') ?? optStr(raw, 'title', 'untitled') ?? 'untitled',
    constraints: strArray(raw, 'constraints'),
    acceptanceCriteria: strArray(raw, 'acceptanceCriteria'),
    deterministicChecks: strArray(raw, 'deterministicChecks'),
    inputRefs: objArray(raw, 'inputRefs').map(item => ({
      ref: refText(item['ref']),
      ...(typeof item['digest'] === 'string' ? { digest: item['digest'] } : {}),
      ...(typeof item['kind'] === 'string' ? { kind: item['kind'] } : {}),
    })),
    requiredCapabilities: strArray(raw, 'requiredCapabilities'),
    budget: {
      tokens: numArg(raw, 'tokens', numArg(raw, 'budgetTokens', 100_000)),
      wallClockMs: numArg(raw, 'wallClockMs', 600_000),
      maxAttempts: numArg(raw, 'maxAttempts', 2),
      ...(reward !== undefined ? { reward } : {}),
    },
    ...(deadline !== undefined ? { deadline } : {}),
    riskClass,
    createdBy: optStr(raw, 'createdBy', fallbackCreatedBy) ?? fallbackCreatedBy,
    ...(raw['visibility'] === 'private' || raw['visibility'] === 'fleet' || raw['visibility'] === 'network'
      ? { visibility: raw['visibility'] }
      : {}),
  }
}

const EMPTY_OBJ_SCHEMA: Record<string, unknown> = { type: 'object', properties: {}, additionalProperties: false }

function objSchema(properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return { type: 'object', properties, additionalProperties: false, ...(required.length > 0 ? { required } : {}) }
}

/**
  * Build the exact 27 main-Agent tool specifications in canonical order. Every tool's `execute` first enforces `assertMainToolCaller`
  * (caller session must equal SQLite `mainSessionId`), then emergency-stop policy (except pure reads of `token_intelligence_status`),
  * then its cumulative feature-flag stage gate. None of the 27 tools can mutate preset, PolicyGate, Token ceiling, audit, or E-stop.
 * @param controller - live Universe domain controller.
 * @returns tool specifications in exact order.
 */
export function createMainAgentToolSpecs(controller: UniverseController): AgentOsToolSpec[] {
  const wrap = (
    name: MainAgentToolName,
    description: string,
    parameters: Record<string, unknown>,
    requiredStage: 'G0' | 'G1' | 'G2' | 'G3',
    body: (args: Record<string, unknown>, caller: ToolCallerContext) => Promise<Record<string, unknown>> | Record<string, unknown>,
    allowDuringEmergency = false,
  ): AgentOsToolSpec => ({
    name,
    description,
    parameters,
    requiredStage,
    execute: async (args, caller) => {
      controller.assertMainToolCaller(caller.callerSessionId)
      controller.requireStage(requiredStage)
      if (controller.isEmergencyStop() && !allowDuringEmergency) {
        throw new AgentOsError('AGENTOS_EMERGENCY_STOP_ACTIVE', '急停已激活，主 Agent 工具全部阻断（仅用户 `/universe` 命令可解除）')
      }
      const result = await body(isRecordArgs(args), caller)
      return jsonObject(result)
    },
  })

  const specs: AgentOsToolSpec[] = [
    wrap('universe_adopt', '接管指定会话进入智能体宇宙（active 子会话，带新 adoptionId）', objSchema({ sessionId: { type: 'string' } }, ['sessionId']), 'G2', async (args) => {
      const record = await controller.enter(reqStr(args, 'sessionId'), { role: 'child' })
      return { status: controller.statusOf(record.sessionId), adoption: record }
    }),

    wrap('universe_release', '退出智能体宇宙（保留日志），将目标会话恢复为普通非宇宙状态', objSchema({
      sessionId: { type: 'string' },
      reason: { type: 'string' },
    }, ['sessionId']), 'G0', args => ({
      status: controller.leave(reqStr(args, 'sessionId'), optStr(args, 'reason', 'main-agent-release') ?? 'main-agent-release', false).status,
    }), true),

    wrap('universe_pause', '暂停 active 的宇宙会话（进入非活跃阻断态 paused）', objSchema({ sessionId: { type: 'string' } }, ['sessionId']), 'G2', args => ({
      status: controller.pause(reqStr(args, 'sessionId')).status,
    })),

    wrap('universe_resume', '恢复 paused 的宇宙会话（重新过准入与 whenIdle）', objSchema({ sessionId: { type: 'string' } }, ['sessionId']), 'G2', async args => ({
      status: (await controller.resume(reqStr(args, 'sessionId'))).status,
    })),

    wrap('universe_spawn_session', '创建新的子会话并显式接管进入智能体宇宙（三重身份主 Agent 的子会话）', objSchema({
      title: { type: 'string' },
      cwd: { type: 'string' },
      directive: { type: 'string' },
    }, ['title']), 'G2', async (args) => {
      const child = await controller.createChildSessionForMain(optStr(args, 'title', 'Universe 子会话') ?? 'Universe 子会话', optStr(args, 'cwd', controller.cwd) ?? controller.cwd)
      const mainSessionId = controller.registry.getMainSessionId()
      const active = await controller.enter(child.sessionId, { role: 'child', ...(mainSessionId !== undefined ? { parentSessionId: mainSessionId } : {}) })
      const directive = optStr(args, 'directive')
      if (directive !== undefined) {
        controller.deliverDirectiveToChild(child.sessionId, directive)
      }
      return { sessionId: child.sessionId, status: active.status, adoptionId: active.adoptionId }
    }),

    wrap('mission_plan', '创建 Mission 并生成确定性 Token 预算计划（Token 未确认时停在 blocked_user）', objSchema({
      title: { type: 'string' },
      goal: { type: 'string' },
      tasks: { type: 'array', items: { type: 'object', additionalProperties: true } },
      perTaskLimit: { type: 'number' },
    }, ['title', 'goal']), 'G2', (args, caller) => {
      const tasks = objArray(args, 'tasks').map((t, i) => ({
        taskId: typeof t['taskId'] === 'string' ? t['taskId'] : `mission-task-${String(i + 1)}`,
        estimatedInputTokens: typeof t['estimatedInputTokens'] === 'number' ? t['estimatedInputTokens'] : 10_000,
        ...(typeof t['expectedOutputTokens'] === 'number' ? { expectedOutputTokens: t['expectedOutputTokens'] } : {}),
        ...(typeof t['steps'] === 'number' ? { steps: t['steps'] } : {}),
      }))
      const mission = controller.mission.create({
        sessionId: caller.callerSessionId,
        title: reqStr(args, 'title'),
        goal: reqStr(args, 'goal'),
        tasks,
        ...(typeof args['perTaskLimit'] === 'number' ? { perTaskLimit: args['perTaskLimit'] } : {}),
      })
      return { missionId: mission.missionId, state: mission.state, tokenPlan: mission.tokenPlan }
    }),

    wrap('mission_update', '推进 Mission 状态机（合法状态转移，终态不可变）', objSchema({
      missionId: { type: 'string' },
      state: { type: 'string' },
      reason: { type: 'string' },
    }, ['missionId', 'state']), 'G2', (args) => {
      const valid: MissionState[] = ['draft', 'planning', 'running', 'waiting', 'reviewing', 'completed', 'blocked_user', 'failed', 'cancelled']
      const raw = reqStr(args, 'state')
      const nextState = valid.find(s => s === raw)
      if (nextState === undefined) throw new AgentOsError('AGENTOS_MISSION_STATE_INVALID', `未知 Mission 状态 ${raw}`)
      const mission = controller.mission.transition(reqStr(args, 'missionId'), nextState, optStr(args, 'reason', '') ?? '')
      return { missionId: mission.missionId, state: mission.state, retrospective: mission.retrospective }
    }),

    wrap('mission_review', '读取 Mission 步骤九字段审计与终态确定性复盘', objSchema({ missionId: { type: 'string' } }, ['missionId']), 'G2', (args) => {
      const mission = controller.mission.get(reqStr(args, 'missionId'))
      return {
        missionId: mission.missionId,
        state: mission.state,
        stepCount: mission.steps.length,
        steps: mission.steps.map(s => ({ ...s })),
        retrospective: mission.retrospective,
      }
    }),

    wrap('sandbox_spawn', '开通隔离沙箱（外部不可信任务无容器时 fail-closed；激进任务可下沉瓮城）', objSchema({
      cwd: { type: 'string' },
      taskId: { type: 'string' },
      externalUntrusted: { type: 'boolean' },
      aggressive: { type: 'boolean' },
      preference: { type: 'string', enum: ['auto', 'wengcheng', 'process', 'directory'] },
    }), 'G2', async (args, caller) => {
      const preferenceRaw = optStr(args, 'preference', 'auto')
      const preference = preferenceRaw === 'wengcheng' || preferenceRaw === 'process' || preferenceRaw === 'directory' ? preferenceRaw : 'auto'
      return controller.spawnSandbox({
        taskId: optStr(args, 'taskId', caller.toolCallId ?? `task_${Date.now()}`) ?? 'sandbox-task',
        externalUntrusted: args['externalUntrusted'] === true,
        aggressive: args['aggressive'] === true,
        preference,
      })
    }),

    wrap('sandbox_exec', '在指定沙箱内执行命令并经过 PolicyGate（需要用户确认时发起确认）', objSchema({
      sandboxId: { type: 'string' },
      command: { type: 'string' },
      timeoutMs: { type: 'number' },
    }, ['sandboxId', 'command']), 'G2', async (args, caller) => controller.execSandbox(
      reqStr(args, 'sandboxId'),
      reqStr(args, 'command'),
      numArg(args, 'timeoutMs', 60_000),
      caller.callerSessionId,
    )),

    wrap('sandbox_snapshot', '为沙箱当前工作区生成脱敏快照（非破坏性）', objSchema({
      sandboxId: { type: 'string' },
      label: { type: 'string' },
    }, ['sandboxId']), 'G2', async args => controller.snapshotSandbox(reqStr(args, 'sandboxId'), optStr(args, 'label', 'checkpoint') ?? 'checkpoint')),

    wrap('sandbox_promote', '申请将沙箱快照合并回工作区（强制真人确认+一次性 G2 token+测试证据；忽略 LLM 声称的批准布尔值）', objSchema({
      sandboxId: { type: 'string' },
      snapshotRef: { type: 'string' },
      testPassed: { type: 'boolean' },
      testSummary: { type: 'string' },
    }, ['sandboxId', 'snapshotRef', 'testPassed', 'testSummary']), 'G2', async (args, caller) => controller.promoteSandbox({
      sandboxId: reqStr(args, 'sandboxId'),
      snapshotRef: reqStr(args, 'snapshotRef'),
      testPassed: args['testPassed'] === true,
      testSummary: typeof args['testSummary'] === 'string' ? args['testSummary'] : '',
    }, caller.callerSessionId)),

    wrap('sandbox_archive', '归档沙箱租约并清理运行资源', objSchema({
      sandboxId: { type: 'string' },
      reason: { type: 'string' },
    }, ['sandboxId']), 'G2', async args => controller.archiveSandbox(reqStr(args, 'sandboxId'), optStr(args, 'reason', 'completed') ?? 'completed')),

    wrap('task_publish', '创建并发布 TaskMesh 任务（悬赏仅限 credits/quota 积分，严禁法币）', objSchema({
      title: { type: 'string' },
      goal: { type: 'string' },
      scope: { type: 'string', enum: ['local', 'fleet', 'network'] },
      tokens: { type: 'number' },
      rewardCredits: { type: 'number' },
      acceptanceCriteria: { type: 'array', items: { type: 'string' } },
      deterministicChecks: { type: 'array', items: { type: 'string' } },
    }, ['title']), 'G2', (args, caller) => {
      assertNoFiat(args)
      const input = taskInputFromRaw(args, caller.callerSessionId)
      const created = controller.mesh.createTask(input)
      const published = controller.mesh.publishTask(created.taskId, caller.invocationId)
      return { task: published }
    }),

    wrap('task_claim', '领取 open 任务获得 lease 与单调递增 fencing token', objSchema({
      taskId: { type: 'string' },
      workerId: { type: 'string' },
      leaseMs: { type: 'number' },
    }, ['taskId', 'workerId']), 'G2', (args, caller) => ({
      task: controller.mesh.claim(reqStr(args, 'taskId'), reqStr(args, 'workerId'), caller.invocationId, numArg(args, 'leaseMs', 60_000)),
    })),

    wrap('task_submit', '提交任务结果与证据（自动计算并校验确定性结果摘要，携带 fencing token）', objSchema({
      taskId: { type: 'string' },
      workerId: { type: 'string' },
      fencingToken: { type: 'number' },
      evidence: { type: 'array', items: { type: 'string' } },
      artifacts: { type: 'array', items: { type: 'object', additionalProperties: true } },
    }, ['taskId', 'workerId', 'fencingToken', 'evidence']), 'G2', (args) => {
      const evidence = strArray(args, 'evidence')
      const artifacts = objArray(args, 'artifacts').map(item => ({
        ref: typeof item['ref'] === 'string' ? item['ref'] : 'artifact://inline',
        ...(typeof item['digest'] === 'string' ? { digest: item['digest'] } : {}),
        ...(typeof item['kind'] === 'string' ? { kind: item['kind'] } : {}),
      }))
      const result = { artifacts, evidence, digest: computeResultDigest({ artifacts, evidence }) }
      const task = controller.mesh.submit(
        reqStr(args, 'taskId'),
        reqStr(args, 'workerId'),
        numArg(args, 'fencingToken', 0),
        result,
        optStr(args, 'operationId') ?? `sub-${numArg(args, 'fencingToken', 0)}-${reqStr(args, 'taskId')}`,
      )
      return { task }
    }),

    wrap('task_verify', '执行确定性任务验证（builtin 校验+预注册检查器，绝不把 LLM 字符串当 shell 执行）', objSchema({
      taskId: { type: 'string' },
    }, ['taskId']), 'G2', async (args, caller) => {
      const task = await controller.mesh.verify(reqStr(args, 'taskId'), controller.runTaskCheck.bind(controller), caller.invocationId)
      return { taskId: task.taskId, state: task.state, task }
    }),

    wrap('task_vote', '对争议任务投出一票（payee 或 payer；遵守回避、一人一票、信誉规则）', objSchema({
      taskId: { type: 'string' },
      jurorId: { type: 'string' },
      vote: { type: 'string', enum: ['payee', 'payer'] },
    }, ['taskId', 'jurorId', 'vote']), 'G2', (args) => {
      const vote = reqStr(args, 'vote')
      if (vote !== 'payee' && vote !== 'payer') throw new AgentOsError('AGENTOS_TASK_VALIDATION_FAILED', 'vote 只能是 payee 或 payer')
      return jsonObject(controller.mesh.castVote(reqStr(args, 'taskId'), reqStr(args, 'jurorId'), vote))
    }),

    wrap('task_split', '将父任务拆分为子任务（受最大深度与总量上限约束）', objSchema({
      parentTaskId: { type: 'string' },
      children: { type: 'array', items: { type: 'object', additionalProperties: true } },
    }, ['parentTaskId', 'children']), 'G2', (args, caller) => {
      const children = objArray(args, 'children').map(c => taskInputFromRaw(c, caller.callerSessionId))
      return { tasks: controller.mesh.split(reqStr(args, 'parentTaskId'), children, caller.invocationId) }
    }),

    wrap('task_merge', '合并父任务下所有已结算/已接受子任务结果并提交父任务', objSchema({
      parentTaskId: { type: 'string' },
    }, ['parentTaskId']), 'G2', args => jsonObject(controller.mesh.merge(reqStr(args, 'parentTaskId')))),

    wrap('task_settle', '结算已 accepted 任务（仅 credits 积分账本，绝不触发法币支付）', objSchema({
      taskId: { type: 'string' },
    }, ['taskId']), 'G2', (args, caller) => jsonObject(controller.mesh.settle(reqStr(args, 'taskId'), caller.invocationId))),

    wrap('token_intelligence_plan', '计算 Mission 确定性 Token 预算计划（只读规划，不发起模型请求）', objSchema({
      tasks: { type: 'array', items: { type: 'object', additionalProperties: true } },
      perTaskLimit: { type: 'number' },
    }), 'G0', (args) => {
      const tasks = objArray(args, 'tasks').map((t, i) => ({
        taskId: typeof t['taskId'] === 'string' ? t['taskId'] : `plan-${String(i + 1)}`,
        estimatedInputTokens: typeof t['estimatedInputTokens'] === 'number' ? t['estimatedInputTokens'] : 10_000,
        ...(typeof t['expectedOutputTokens'] === 'number' ? { expectedOutputTokens: t['expectedOutputTokens'] } : {}),
      }))
      return {
        plan: controller.tokens.plan({
          missionId: optStr(args, 'missionId', 'plan-only') ?? 'plan-only',
          tasks,
          ...(typeof args['perTaskLimit'] === 'number' ? { perTaskLimit: args['perTaskLimit'] } : {}),
        }),
      }
    }, true),

    wrap('token_intelligence_status', '查询当前 Token 预算与策略确认状态（只读）', EMPTY_OBJ_SCHEMA, 'G0', () => ({
      confirmed: controller.tokens.isConfirmed(),
      policy: controller.tokens.policyStore.snapshot.config,
      status: controller.tokens.status(),
    }), true),

    wrap('fleet_dispatch', '通过 W2M 联合舰队向用户自有设备白名单下发任务（支持 split/replicate/pipeline/broadcast）', objSchema({
      mode: { type: 'string', enum: ['split', 'replicate', 'pipeline', 'broadcast'] },
      deviceIds: { type: 'array', items: { type: 'string' } },
      prompt: { type: 'string' },
      cwd: { type: 'string' },
    }, ['mode', 'deviceIds', 'prompt']), 'G3', async (args) => {
      const modeRaw = reqStr(args, 'mode')
      const mode: W2mDispatchMode = modeRaw === 'replicate' || modeRaw === 'pipeline' || modeRaw === 'broadcast' ? modeRaw : 'split'
      const cwd = optStr(args, 'cwd')
      return controller.w2m.dispatch({
        mode,
        deviceIds: strArray(args, 'deviceIds'),
        prompt: reqStr(args, 'prompt'),
        ...(cwd !== undefined ? { cwd } : {}),
      })
    }),

    wrap('fleet_status', '查询 W2M 联合舰队设备、任务与本地只读镜像记录（只读，状态归属 W2M）', EMPTY_OBJ_SCHEMA, 'G3', async () => controller.w2m.status(), true),

    wrap('network_publish', '向跨用户 AgentNet 发布悬赏任务（NetworkConsent 显式开启+额度/白名单校验+G2 确认；仅积分）', objSchema({
      toAgentId: { type: 'string' },
      title: { type: 'string' },
      goal: { type: 'string' },
      credits: { type: 'number' },
      capability: { type: 'string' },
    }, ['title', 'credits']), 'G3', async (args, caller) => {
      assertNoFiat(args)
      const credits = numArg(args, 'credits', 0)
      if (!Number.isSafeInteger(credits) || credits <= 0) {
        throw new AgentOsError('AGENTOS_CREDITS_INVALID', '外部悬赏积分 credits 必须是正整数')
      }
      const capability = optStr(args, 'capability', 'general') ?? 'general'
      if (!controller.network.consent.getState().active) {
        throw new AgentOsError('AGENTOS_NETWORK_CONSENT_REQUIRED', '跨用户网络未开启，需用户在首次设置中显式开启 NetworkConsent 并设置额度（Decision 4）')
      }
      const consentState = controller.network.consent.getState()
      const remaining = consentState.dailyCreditLimit - consentState.dailyCreditsUsed
      controller.network.consent.assertAllowed('publish-task', credits, { capability })
      if (credits > remaining) {
        throw new AgentOsError('AGENTOS_NETWORK_QUOTA_EXCEEDED', `积分 ${String(credits)} 超过当日剩余额度 ${String(remaining)}`)
      }
      await controller.authorizeWithUserConfirm({
        sessionId: caller.callerSessionId,
        cwd: controller.cwd,
        toolName: 'network_publish',
        params: { credits, capability, networkConsentEnabled: true, withinConsentQuota: true },
        invocationId: `npub-${shaToken(caller.invocationId)}`,
      }, 'network-publish')
      const body = {
        title: reqStr(args, 'title'),
        goal: optStr(args, 'goal', optStr(args, 'title', 'untitled') ?? 'untitled') ?? reqStr(args, 'title'),
        credits,
        capability,
        reward: { unit: 'credit', amount: credits },
      }
      const toAgentId = optStr(args, 'toAgentId')
      const envelope = await controller.network.send('task.publish', body, {
        ...(toAgentId !== undefined ? { toAgentId } : {}),
        consentAction: 'publish-task',
        credits,
        capability,
      })
      return { envelopeId: envelope.messageId, sent: true, creditsChargedToQuota: credits }
    }),

    wrap('network_claim', '通过跨用户 AgentNet 申领外部任务（NetworkConsent 显式开启+白名单/额度+G2 确认）', objSchema({
      taskId: { type: 'string' },
      toAgentId: { type: 'string' },
      credits: { type: 'number' },
      capability: { type: 'string' },
    }, ['taskId']), 'G3', async (args, caller) => {
      assertNoFiat(args)
      const credits = Math.max(0, numArg(args, 'credits', 0))
      const capability = optStr(args, 'capability', 'general') ?? 'general'
      if (!controller.network.consent.getState().active) {
        throw new AgentOsError('AGENTOS_NETWORK_CONSENT_REQUIRED', '跨用户网络未开启，拒绝申领外部任务（Decision 4）')
      }
      controller.network.consent.assertAllowed('claim-task', credits, { capability })
      await controller.authorizeWithUserConfirm({
        sessionId: caller.callerSessionId,
        cwd: controller.cwd,
        toolName: 'network_claim',
        params: { credits, capability, networkConsentEnabled: true, withinConsentQuota: true },
        invocationId: `nclm-${shaToken(caller.invocationId)}`,
      }, 'network-claim')
      const toAgentIdClaim = optStr(args, 'toAgentId')
      const envelope = await controller.network.send('task.claim', {
        taskId: reqStr(args, 'taskId'),
        credits,
        capability,
      }, {
        ...(toAgentIdClaim !== undefined ? { toAgentId: toAgentIdClaim } : {}),
        consentAction: 'claim-task',
        credits,
        capability,
      })
      return { envelopeId: envelope.messageId, sent: true }
    }),
  ]

  return specs
}

function shaToken(input: string): string {
  return input.replace(/[^a-zA-Z0-9]/gu, '').slice(0, 32) || String(Date.now())
}
