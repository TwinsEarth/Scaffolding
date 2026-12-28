import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuditLedger, AgentOsError } from '@deepseek-ai/dsh-agentos-core'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  CapabilitySeam,
  MESH_GENESIS_DIGEST,
  MeshApprovalInbox,
  MeshEventLog,
  MeshRegistry,
  MeshScheduler,
  PersonalAgentMesh,
  ProactiveEngine,
  type MeshDagStep,
  type MeshEvent,
  type ProactiveRule,
} from '../src/index.ts'

function makeTempDir(): string {
  const base = process.env['DSH_MESH_TEST_TMP'] ?? tmpdir()
  mkdirSync(base, { recursive: true })
  const dir = mkdtempSync(join(base, 'mesh-'))
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

function captureError(fn: () => unknown): AgentOsError | undefined {
  try {
    fn()
    return undefined
  } catch (error) {
    if (error instanceof AgentOsError) return error
    throw error
  }
}

describe('MeshRegistry leader leases and node cards', () => {
  it('enforces reserved node ids, ownership, trust and monotonic epoch fencing', () => {
    const dir = makeTempDir()
    const nowRef = { value: Date.parse('2026-12-24T04:00:00.000Z') }
    const registry = new MeshRegistry({
      filePath: join(dir, 'registry.json'),
      commanderId: 'cmdr-1',
      displayName: '队长',
      leaseTtlMs: 60_000,
      now: () => nowRef.value,
      audit: new AuditLedger({ directory: join(dir, 'audit') }),
    })
    expect(registry.getIdentity().commanderId).toBe('cmdr-1')
    expect(registry.getIdentity().displayName).toBe('队长')

    expect(captureError(() => registry.registerNode({ nodeId: 'ag_1', role: 'desktop' }))?.code).toBe('AGENTOS_MESH_INVALID_NODE')
    expect(captureError(() => registry.registerNode({ nodeId: 'main-1', role: 'desktop' }))?.code).toBe('AGENTOS_MESH_INVALID_NODE')
    expect(captureError(() => registry.registerNode({ nodeId: 'child-1', role: 'desktop' }))?.code).toBe('AGENTOS_MESH_INVALID_NODE')
    expect(captureError(() => registry.registerNode({ nodeId: 'session-1', role: 'desktop' }))?.code).toBe('AGENTOS_MESH_INVALID_NODE')
    expect(captureError(() => registry.registerNode({ nodeId: 'bad node', role: 'desktop' }))?.code).toBe('AGENTOS_MESH_INVALID_NODE')

    const foreign = registry.registerNode({ nodeId: 'unknown-phone', role: 'mobile', owned: false, trust: 'trusted' })
    expect(foreign.owned).toBe(false)
    expect(captureError(() => registry.claimLeadership('unknown-phone'))?.code).toBe('AGENTOS_MESH_NODE_NOT_OWNED')

    const mothership = registry.registerNode({
      nodeId: 'win-mothership',
      role: 'mothership',
      platform: 'windows',
      owned: true,
      trust: 'trusted',
      capabilities: ['build', 'shell', 'filesystem'],
      isolationTiers: ['directory', 'process', 'wengcheng'],
      maxConcurrent: 2,
      isLocal: true,
    })
    expect(mothership.owned).toBe(true)
    expect(mothership.status).toBe('online')

    const leader = registry.claimLeadership('win-mothership')
    expect(leader.epoch).toBe(1)
    expect(leader.commanderId).toBe('cmdr-1')
    expect(() => {
      registry.assertLeader('win-mothership', 1)
    }).not.toThrow()
    expect(captureError(() => { registry.assertLeader('win-mothership', 0) })?.code).toBe('AGENTOS_MESH_LEADER_EPOCH_STALE')
    expect(captureError(() => registry.claimLeadership('win-mothership', { epoch: 1 }))?.code).toBe('AGENTOS_MESH_LEADER_EPOCH_STALE')

    const compute = registry.registerNode({
      nodeId: 'pve-compute',
      role: 'compute',
      platform: 'linux',
      owned: true,
      trust: 'trusted',
      capabilities: ['build', 'shell', 'pve'],
      isolationTiers: ['wengcheng', 'container'],
      maxConcurrent: 4,
    })
    expect(compute.role).toBe('compute')
    expect(captureError(() => registry.claimLeadership('pve-compute'))?.code).toBe('AGENTOS_MESH_LEADER_EPOCH_STALE')

    nowRef.value += 61_000
    expect(registry.activeLeader()).toBeNull()
    expect(registry.getNode('win-mothership')?.status).toBe('offline')
    expect(captureError(() => { registry.assertLeader('win-mothership', 1) })?.code).toBe('AGENTOS_MESH_LEADER_EPOCH_STALE')

    registry.heartbeat('pve-compute', { activeTasks: 1, latencyMs: 25 })
    const nextLeader = registry.claimLeadership('pve-compute')
    expect(nextLeader.epoch).toBe(2)
    expect(nextLeader.nodeId).toBe('pve-compute')
    const renewed = registry.renewLeadership('pve-compute', 2, 120_000)
    expect(renewed.leaseExpiresAtMs).toBe(nowRef.value + 120_000)

    const reopened = new MeshRegistry({ filePath: join(dir, 'registry.json'), now: () => nowRef.value })
    expect(reopened.activeLeader()?.nodeId).toBe('pve-compute')
    expect(reopened.activeLeader()?.epoch).toBe(2)
    expect(reopened.listNodes().map(node => node.nodeId)).toEqual(['pve-compute', 'unknown-phone', 'win-mothership'])
  })

  it('never allows quarantined nodes to self-clear through heartbeat and revokes leader on trust downgrade', () => {
    const dir = makeTempDir()
    const registry = new MeshRegistry({ filePath: join(dir, 'registry.json'), now: () => Date.parse('2026-12-24T04:00:00.000Z') })
    registry.registerNode({ nodeId: 'edge-1', role: 'edge', owned: true, trust: 'trusted' })
    registry.setStatus('edge-1', 'quarantined')
    expect(captureError(() => registry.heartbeat('edge-1', { status: 'online' }))?.code).toBe('AGENTOS_POLICY_DENIED')
    registry.setStatus('edge-1', 'online')
    expect(registry.claimLeadership('edge-1').epoch).toBe(1)
    registry.setTrust('edge-1', 'restricted')
    expect(registry.activeLeader()).toBeNull()
    expect(captureError(() => registry.claimLeadership('edge-1'))?.code).toBe('AGENTOS_POLICY_DENIED')
  })
})

describe('MeshEventLog hash chain, idempotent import and forking', () => {
  it('redacts payloads, chains digests, exports cursors, imports idempotently and rejects forks', () => {
    const log = new MeshEventLog({ now: () => Date.parse('2026-12-24T04:00:00.000Z') })
    const first = log.append({
      eventId: 'evt-1',
      streamId: 'session:alpha',
      nodeId: 'win-mothership',
      epoch: 1,
      type: 'session.note',
      payload: { message: 'hello', password: 'super-secret-value' },
    })
    expect(first.seq).toBe(1)
    expect(first.prevDigest).toBe(MESH_GENESIS_DIGEST)
    expect(JSON.stringify(first.payload)).not.toContain('super-secret-value')
    expect(captureError(() => log.append({
      streamId: 'session:alpha',
      nodeId: 'pve-compute',
      epoch: 1,
      type: 'session.note',
    }))?.code).toBe('AGENTOS_MESH_LOG_FORK')

    const second = log.append({
      streamId: 'session:alpha',
      nodeId: 'win-mothership',
      epoch: 1,
      type: 'session.note',
      payload: { message: 'second' },
    })
    expect(second.seq).toBe(2)
    expect(second.prevDigest).toBe(first.digest)
    expect(log.verify()).toEqual({ ok: true, count: 2, streams: 1 })

    const duplicate = log.append({
      eventId: 'evt-1',
      streamId: 'session:alpha',
      nodeId: 'win-mothership',
      epoch: 1,
      type: 'session.note',
      payload: { message: 'hello', password: 'super-secret-value' },
    })
    expect(duplicate.digest).toBe(first.digest)
    expect(captureError(() => log.append({
      eventId: 'evt-1',
      streamId: 'session:alpha',
      nodeId: 'win-mothership',
      epoch: 1,
      type: 'different',
    }))?.code).toBe('AGENTOS_MESH_LOG_INVALID')

    const delta = log.exportSince({ 'session:alpha': { seq: 1, digest: first.digest } })
    expect(delta.protocolVersion).toBe('1')
    expect(delta.events.map(event => event.seq)).toEqual([2])

    const replica = new MeshEventLog()
    expect(replica.importBatch(log.exportSince())).toEqual({ imported: 2, skipped: 0 })
    expect(replica.importBatch(log.exportSince())).toEqual({ imported: 0, skipped: 2 })
    expect(replica.verify().ok).toBe(true)

    const branch = log.forkStream('session:alpha', 1, 'session:alpha:branch', 'win-mothership', 2)
    expect(branch).toHaveLength(2)
    expect(branch[0]?.type).toBe('mesh/stream.forked')
    expect(branch[0]?.payload['sourceStreamId']).toBe('session:alpha')
    expect(branch[0]?.payload['sourceDigest']).toBe(first.digest)
    expect(branch[1]?.type).toBe('session.note')
    expect(log.replay('session:alpha').length).toBe(2)
    expect(log.verify()).toEqual({ ok: true, count: 4, streams: 2 })

    const divergent = new MeshEventLog()
    divergent.append({
      streamId: 'session:alpha',
      nodeId: 'win-mothership',
      epoch: 1,
      type: 'session.divergent',
    })
    expect(captureError(() => log.importBatch(divergent.exportSince()))?.code).toBe('AGENTOS_MESH_LOG_FORK')
    expect(log.verify().ok).toBe(true)
  })

  it('persists JSONL, reloads and rejects tampered payload digests', () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'log.jsonl')
    const log = new MeshEventLog({ filePath, now: () => Date.parse('2026-12-24T04:00:00.000Z') })
    const event = log.append({ streamId: 'session:persist', nodeId: 'win-mothership', epoch: 1, type: 'note', payload: { text: 'ok' } })
    const reopened = new MeshEventLog({ filePath })
    expect(reopened.verify()).toEqual({ ok: true, count: 1, streams: 1 })
    expect(reopened.replay('session:persist')[0]?.digest).toBe(event.digest)
    const tampered = readFileSync(filePath, 'utf8').replace('"ok"', '"tampered"')
    writeFileSync(filePath, tampered, 'utf8')
    expect(captureError(() => new MeshEventLog({ filePath }))?.code).toBe('AGENTOS_MESH_LOG_INVALID')
  })
})

describe('MeshScheduler deterministic placement', () => {
  function makeScheduler(): MeshScheduler {
    const dir = makeTempDir()
    const nowMs = Date.parse('2026-12-24T04:00:00.000Z')
    const registry = new MeshRegistry({ filePath: join(dir, 'registry.json'), now: () => nowMs, leaseTtlMs: 600_000 })
    registry.registerNode({
      nodeId: 'win-mothership',
      role: 'mothership',
      owned: true,
      trust: 'trusted',
      capabilities: ['build', 'shell', 'filesystem'],
      isolationTiers: ['directory', 'process', 'wengcheng'],
      maxConcurrent: 2,
      isLocal: true,
    })
    registry.heartbeat('win-mothership', { activeTasks: 1, latencyMs: 15 })
    registry.registerNode({
      nodeId: 'pve-compute',
      role: 'compute',
      owned: true,
      trust: 'trusted',
      capabilities: ['build', 'shell', 'pve'],
      isolationTiers: ['wengcheng', 'container'],
      maxConcurrent: 4,
    })
    registry.heartbeat('pve-compute', { latencyMs: 40 })
    registry.registerNode({
      nodeId: 'phone-light',
      role: 'mobile',
      owned: true,
      trust: 'trusted',
      capabilities: ['notify'],
      isolationTiers: ['process'],
      maxConcurrent: 1,
    })
    registry.heartbeat('phone-light', { batteryPct: 80 })
    registry.registerNode({
      nodeId: 'restricted-desktop',
      role: 'desktop',
      owned: true,
      trust: 'restricted',
      capabilities: ['build'],
      isLocal: true,
    })
    return new MeshScheduler({ registry, now: () => nowMs })
  }

  it('filters by trust, privacy, isolation, capabilities and latency, then ranks deterministically', () => {
    const scheduler = makeScheduler()
    const preferred = scheduler.plan({
      taskId: 'task-build',
      requiredCapabilities: ['build'],
      minIsolation: 'wengcheng',
      privacy: 'owned',
      preferredNodeId: 'pve-compute',
    })
    expect(preferred.selectedNodeId).toBe('pve-compute')
    expect(preferred.isolation).toBe('wengcheng')
    expect(preferred.candidates.map(candidate => candidate.nodeId)).toEqual(['pve-compute', 'win-mothership'])

    const local = scheduler.plan({
      taskId: 'task-local',
      requiredCapabilities: ['shell'],
      privacy: 'local-only',
      minIsolation: 'process',
    })
    expect(local.selectedNodeId).toBe('win-mothership')
    expect(local.candidates.some(candidate => candidate.nodeId === 'restricted-desktop')).toBe(false)
    expect(local.candidates.some(candidate => candidate.nodeId === 'phone-light')).toBe(false)

    expect(captureError(() => scheduler.plan({
      taskId: 'task-pve-local',
      requiredCapabilities: ['pve'],
      privacy: 'local-only',
    }))?.code).toBe('AGENTOS_MESH_PLACEMENT_UNAVAILABLE')
    expect(captureError(() => scheduler.plan({
      taskId: 'task-latency',
      requiredCapabilities: ['shell'],
      minIsolation: 'process',
      maxLatencyMs: 10,
    }))?.code).toBe('AGENTOS_MESH_PLACEMENT_UNAVAILABLE')
    expect(captureError(() => scheduler.plan({
      taskId: 'task-notify-hidden',
      requiredCapabilities: ['notify'],
    }))?.code).toBe('AGENTOS_MESH_PLACEMENT_UNAVAILABLE')

    const mobile = scheduler.plan({
      taskId: 'task-notify',
      requiredCapabilities: ['notify'],
      allowMobile: true,
      minIsolation: 'process',
    })
    expect(mobile.selectedNodeId).toBe('phone-light')
    expect(mobile.candidates.map(candidate => candidate.nodeId)).toEqual(['phone-light'])
  })

  it('plans DAG steps in topological order and inherits the dependency node', () => {
    const scheduler = makeScheduler()
    const steps: MeshDagStep[] = [
      {
        stepId: 'deploy',
        dependsOn: ['test'],
        requirement: { requiredCapabilities: ['notify'], allowMobile: true, minIsolation: 'process' },
      },
      {
        stepId: 'compile',
        requirement: { requiredCapabilities: ['build'], minIsolation: 'wengcheng', preferredNodeId: 'pve-compute' },
      },
      {
        stepId: 'test',
        dependsOn: ['compile'],
        requirement: { requiredCapabilities: ['shell'], minIsolation: 'wengcheng' },
      },
    ]
    const plan = scheduler.planDag('release-dag', steps)
    expect(plan.steps.map(step => step.stepId)).toEqual(['compile', 'test', 'deploy'])
    expect(plan.steps[0]?.placement.selectedNodeId).toBe('pve-compute')
    expect(plan.steps[1]?.placement.selectedNodeId).toBe('pve-compute')
    expect(plan.steps[2]?.placement.selectedNodeId).toBe('phone-light')

    expect(captureError(() => scheduler.planDag('cycle', [
      { stepId: 'a', dependsOn: ['b'], requirement: { requiredCapabilities: ['shell'] } },
      { stepId: 'b', dependsOn: ['a'], requirement: { requiredCapabilities: ['shell'] } },
    ]))?.code).toBe('AGENTOS_TASK_VALIDATION_FAILED')
    expect(captureError(() => scheduler.planDag('missing-dep', [
      { stepId: 'a', dependsOn: ['nope'], requirement: { requiredCapabilities: ['shell'] } },
    ]))?.code).toBe('AGENTOS_TASK_VALIDATION_FAILED')
  })
})

describe('ProactiveEngine intent generation and suppression', () => {
  it('deduplicates events, enforces cooldown and daily token budget without executing actions', () => {
    const nowRef = { value: Date.parse('2026-12-24T04:00:00.000Z') }
    const rules: ProactiveRule[] = [{
      ruleId: 'build-failure',
      eventTypes: ['build.failed'],
      sources: ['desktop'],
      predicate: event => event.payload?.['exitCode'] === 1,
      action: 'diagnose-build',
      cooldownMs: 60_000,
      tokenBudgetPerTrigger: 100,
      requiresApproval: true,
    }]
    const engine = new ProactiveEngine({
      rules,
      utcOffsetMinutes: 480,
      dailyTokenBudget: 150,
      now: () => nowRef.value,
      stateFilePath: join(makeTempDir(), 'proactive-state.json'),
    })
    const event = (eventId: string, exitCode: number): MeshEvent => ({
      eventId,
      source: 'desktop',
      type: 'build.failed',
      nodeId: 'win-mothership',
      payload: { exitCode },
    })
    const first = engine.ingest(event('evt-1', 1))
    expect(first.status).toBe('triggered')
    expect(first.intents).toHaveLength(1)
    expect(first.intents[0]?.ruleId).toBe('build-failure')
    expect(first.intents[0]?.requiresApproval).toBe(true)
    expect(first.intents[0]?.tokenBudget).toBe(100)

    expect(engine.ingest(event('evt-1', 1)).status).toBe('duplicate')
    expect(engine.ingest(event('evt-2', 0)).status).toBe('suppressed')
    expect(engine.ingest(event('evt-3', 1))).toMatchObject({ status: 'suppressed', reasons: ['build-failure:cooldown'] })

    nowRef.value += 61_000
    const overBudget = engine.ingest(event('evt-4', 1))
    expect(overBudget.status).toBe('suppressed')
    expect(overBudget.reasons).toContain('build-failure:token-budget')
    expect(overBudget.intents).toHaveLength(0)
  })

  it('enforces quiet hours, per-day trigger caps and allowDuringQuietHours overrides', () => {
    const nowRef = { value: Date.parse('2026-12-24T04:00:00.000Z') }
    const rules: ProactiveRule[] = [
      {
        ruleId: 'file-watch',
        eventTypes: ['file.*'],
        predicate: event => event.type.startsWith('file.'),
        action: 'inspect-file',
        maxTriggersPerDay: 2,
      },
      {
        ruleId: 'urgent-error',
        eventTypes: ['error.critical'],
        action: 'raise-alert',
        allowDuringQuietHours: true,
        requiresApproval: true,
      },
    ]
    const engine = new ProactiveEngine({
      rules,
      quietHours: { startHour: 22, endHour: 6 },
      utcOffsetMinutes: 480,
      now: () => nowRef.value,
    })
    const fileEvent = (eventId: string): MeshEvent => ({ eventId, source: 'desktop', type: 'file.changed', nodeId: 'win-mothership' })
    expect(engine.ingest(fileEvent('f1')).status).toBe('triggered')
    expect(engine.ingest(fileEvent('f2')).status).toBe('triggered')
    const capped = engine.ingest(fileEvent('f3'))
    expect(capped.status).toBe('suppressed')
    expect(capped.reasons).toContain('file-watch:daily-limit')

    nowRef.value = Date.parse('2026-12-24T15:00:00.000Z')
    const quiet = engine.ingest(fileEvent('f4'))
    expect(quiet.status).toBe('suppressed')
    expect(quiet.reasons).toContain('file-watch:quiet-hours')
    const urgent = engine.ingest({ eventId: 'e1', source: 'desktop', type: 'error.critical', nodeId: 'win-mothership' })
    expect(urgent.status).toBe('triggered')
    expect(urgent.intents[0]?.requiresApproval).toBe(true)
    expect(engine.stateSnapshot().rules['file-watch']?.triggersToday).toBe(2)
  })
})

describe('CapabilitySeam fail-closed binding resolution', () => {
  it('routes by kind, node, sandbox, isolation and normalized path roots', () => {
    const dir = makeTempDir()
    const nowRef = { value: Date.parse('2026-12-24T04:00:00.000Z') }
    const seam = new CapabilitySeam({ dataFilePath: join(dir, 'capabilities.json'), now: () => nowRef.value })
    expect(captureError(() => seam.bind({
      providerId: 'bad-fs',
      kind: 'filesystem',
      nodeId: 'win-mothership',
      isolation: 'directory',
      allowedRoots: ['relative/root'],
    }))?.code).toBe('AGENTOS_MESH_STATE_INVALID')

    const bound = seam.bind({
      providerId: 'fs-mothership',
      kind: 'filesystem',
      nodeId: 'win-mothership',
      isolation: 'wengcheng',
      allowedRoots: ['/srv/scaffold', 'C:\\Work\\Scaffold'],
    })
    expect(bound.allowedRoots).toEqual(['/srv/scaffold', 'C:/Work/Scaffold'])
    expect(seam.resolve({
      kind: 'filesystem',
      targetNodeId: 'win-mothership',
      path: '/srv/scaffold/v3.2.0/packages/index.ts',
    }).providerId).toBe('fs-mothership')
    expect(seam.resolve({
      kind: 'filesystem',
      targetNodeId: 'win-mothership',
      path: 'C:\\Work\\Scaffold\\src\\main.ts',
    }).providerId).toBe('fs-mothership')

    expect(captureError(() => seam.resolve({
      kind: 'filesystem',
      targetNodeId: 'win-mothership',
      path: '/srv/scaffold2/evil.ts',
    }))?.code).toBe('AGENTOS_MESH_CAPABILITY_UNAVAILABLE')
    expect(captureError(() => seam.resolve({
      kind: 'filesystem',
      targetNodeId: 'win-mothership',
      path: '/srv/scaffold/../outside.ts',
    }))?.code).toBe('AGENTOS_MESH_CAPABILITY_UNAVAILABLE')
    expect(captureError(() => seam.resolve({
      kind: 'filesystem',
      targetNodeId: 'win-mothership',
      path: 'C:\\Work\\ScaffoldEvil\\a.ts',
    }))?.code).toBe('AGENTOS_MESH_CAPABILITY_UNAVAILABLE')
    expect(captureError(() => seam.resolve({
      kind: 'filesystem',
      targetNodeId: 'win-mothership',
      path: 'relative.ts',
    }))?.code).toBe('AGENTOS_MESH_CAPABILITY_UNAVAILABLE')
    expect(captureError(() => seam.resolve({
      kind: 'filesystem',
      targetNodeId: 'win-mothership',
    }))?.code).toBe('AGENTOS_MESH_CAPABILITY_UNAVAILABLE')

    seam.bind({
      providerId: 'sbx-pve',
      kind: 'filesystem',
      nodeId: 'pve-compute',
      sandboxId: 'sbx-1',
      isolation: 'container',
      allowedRoots: ['/sandbox'],
    })
    expect(seam.resolve({
      kind: 'filesystem',
      targetNodeId: 'pve-compute',
      sandboxId: 'sbx-1',
      path: '/sandbox/work/patch.diff',
      minIsolation: 'container',
    }).providerId).toBe('sbx-pve')
    expect(captureError(() => seam.resolve({
      kind: 'filesystem',
      targetNodeId: 'pve-compute',
      sandboxId: 'sbx-2',
      path: '/sandbox/work/patch.diff',
      minIsolation: 'container',
    }))?.code).toBe('AGENTOS_MESH_CAPABILITY_UNAVAILABLE')

    seam.bind({
      providerId: 'shell-empty',
      kind: 'shell',
      nodeId: 'pve-compute',
      isolation: 'container',
    })
    expect(captureError(() => seam.resolve({
      kind: 'shell',
      targetNodeId: 'pve-compute',
    }))?.code).toBe('AGENTOS_MESH_CAPABILITY_UNAVAILABLE')

    const reopened = new CapabilitySeam({ dataFilePath: join(dir, 'capabilities.json'), now: () => nowRef.value })
    expect(reopened.listBindings().map(binding => binding.providerId)).toEqual(['fs-mothership', 'sbx-pve', 'shell-empty'])
  })

  it('rejects expired bindings and supports unbinding', () => {
    const nowRef = { value: Date.parse('2026-12-24T04:00:00.000Z') }
    const seam = new CapabilitySeam({ now: () => nowRef.value })
    seam.bind({
      providerId: 'fs-temp',
      kind: 'filesystem',
      nodeId: 'pve-compute',
      sandboxId: 'sbx-1',
      isolation: 'container',
      allowedRoots: ['/sandbox'],
      expiresAtMs: nowRef.value + 1_000,
    })
    nowRef.value += 2_000
    expect(captureError(() => seam.resolve({
      kind: 'filesystem',
      targetNodeId: 'pve-compute',
      sandboxId: 'sbx-1',
      path: '/sandbox/a.txt',
    }))?.code).toBe('AGENTOS_MESH_CAPABILITY_UNAVAILABLE')

    seam.bind({
      providerId: 'fs-live',
      kind: 'filesystem',
      nodeId: 'pve-compute',
      isolation: 'container',
      allowedRoots: ['/sandbox'],
    })
    expect(seam.unbind('fs-live')).toBe(true)
    expect(seam.unbind('fs-live')).toBe(false)
    expect(captureError(() => seam.resolve({
      kind: 'filesystem',
      targetNodeId: 'pve-compute',
      path: '/sandbox/a.txt',
    }))?.code).toBe('AGENTOS_MESH_CAPABILITY_UNAVAILABLE')
  })
})

describe('MeshApprovalInbox digest-bound single-use approvals', () => {
  it('queues G2, rejects G3, enforces digest binding and single consumption', () => {
    const dir = makeTempDir()
    const nowRef = { value: Date.parse('2026-12-24T04:00:00.000Z') }
    const inbox = new MeshApprovalInbox({
      dataFilePath: join(dir, 'approvals.json'),
      now: () => nowRef.value,
      audit: new AuditLedger({ directory: join(dir, 'audit') }),
    })
    expect(captureError(() => inbox.submit({
      actionKind: 'shell.exec',
      actionDigest: 'digest-g3',
      riskClass: 'G3',
      originNodeId: 'pve-compute',
    }))?.code).toBe('AGENTOS_POLICY_DENIED')
    expect(inbox.pendingCount()).toBe(0)

    const request = inbox.submit({
      actionKind: 'filesystem.write',
      actionDigest: 'digest-1',
      riskClass: 'G2',
      originNodeId: 'pve-compute',
      sessionId: 'session:alpha',
      summary: '写入补丁文件',
      ttlMs: 60_000,
    })
    expect(request.status).toBe('pending')
    expect(inbox.pendingCount()).toBe(1)
    expect(captureError(() => inbox.consume(request.requestId, 'filesystem.write', 'digest-1'))?.code).toBe('AGENTOS_APPROVAL_INVALID')

    const approved = inbox.approve(request.requestId, 'fang')
    expect(approved.status).toBe('approved')
    expect(approved.decidedBy).toBe('fang')
    expect(captureError(() => inbox.approve(request.requestId, 'fang'))?.code).toBe('AGENTOS_APPROVAL_INVALID')
    expect(captureError(() => inbox.consume(request.requestId, 'filesystem.write', 'digest-other'))?.code).toBe('AGENTOS_APPROVAL_PARAMS_MISMATCH')
    expect(inbox.get(request.requestId).status).toBe('approved')
    const consumed = inbox.consume(request.requestId, 'filesystem.write', 'digest-1')
    expect(consumed.status).toBe('consumed')
    expect(consumed.consumedAt).not.toBeNull()
    expect(captureError(() => inbox.consume(request.requestId, 'filesystem.write', 'digest-1'))?.code).toBe('AGENTOS_APPROVAL_ALREADY_USED')

    const reopened = new MeshApprovalInbox({ dataFilePath: join(dir, 'approvals.json'), now: () => nowRef.value })
    expect(reopened.get(request.requestId).status).toBe('consumed')
    expect(captureError(() => reopened.get('missing-request'))?.code).toBe('AGENTOS_APPROVAL_INVALID')
  })

  it('expires pending requests fail-closed and supports explicit deny/cancel', () => {
    const nowRef = { value: Date.parse('2026-12-24T04:00:00.000Z') }
    const inbox = new MeshApprovalInbox({ now: () => nowRef.value, defaultTtlMs: 1_000 })
    const expiring = inbox.submit({
      actionKind: 'filesystem.delete',
      actionDigest: 'digest-expire',
      riskClass: 'G2',
      originNodeId: 'win-mothership',
    })
    nowRef.value += 2_000
    expect(inbox.get(expiring.requestId).status).toBe('expired')
    expect(captureError(() => inbox.approve(expiring.requestId, 'fang'))?.code).toBe('AGENTOS_APPROVAL_EXPIRED')
    expect(inbox.pendingCount()).toBe(0)

    const denied = inbox.submit({
      actionKind: 'shell.exec',
      actionDigest: 'digest-deny',
      riskClass: 'G2',
      originNodeId: 'pve-compute',
    })
    expect(inbox.deny(denied.requestId, 'fang').status).toBe('denied')
    expect(captureError(() => inbox.consume(denied.requestId, 'shell.exec', 'digest-deny'))?.code).toBe('AGENTOS_APPROVAL_INVALID')

    const cancelled = inbox.submit({
      actionKind: 'cua.click',
      actionDigest: 'digest-cancel',
      riskClass: 'G2',
      originNodeId: 'phone-light',
    })
    expect(inbox.cancel(cancelled.requestId).status).toBe('cancelled')
  })
})

describe('PersonalAgentMesh facade integration', () => {
  it('wires registry, fenced log, scheduler, proactive, capability seam and approvals under personal-mesh data', () => {
    const dir = makeTempDir()
    const nowRef = { value: Date.parse('2026-12-24T04:00:00.000Z') }
    const audit = new AuditLedger({ directory: join(dir, 'audit') })
    const mesh = new PersonalAgentMesh({
      dataDir: join(dir, 'personal-mesh'),
      commanderId: 'cmdr-1',
      displayName: '队长',
      now: () => nowRef.value,
      audit,
    })
    expect(mesh.snapshot().identity.commanderId).toBe('cmdr-1')
    expect(captureError(() => mesh.appendAsLeader({ streamId: 'session:main', type: 'mesh.note' }))?.code).toBe('AGENTOS_MESH_STATE_INVALID')

    mesh.registry.registerNode({
      nodeId: 'win-mothership',
      role: 'mothership',
      owned: true,
      trust: 'trusted',
      capabilities: ['shell'],
      isolationTiers: ['directory', 'process'],
      leaseTtlMs: 60_000,
    })
    const leader = mesh.registry.claimLeadership('win-mothership')
    expect(leader.epoch).toBe(1)
    const event = mesh.appendAsLeader({
      streamId: 'session:main',
      type: 'session.note',
      payload: { text: 'hello', apiKey: 'secret-api-key' },
    })
    expect(event.nodeId).toBe('win-mothership')
    expect(event.epoch).toBe(1)
    expect(JSON.stringify(event.payload)).not.toContain('secret-api-key')

    const plan = mesh.scheduler.plan({ taskId: 'task-1', requiredCapabilities: ['shell'], minIsolation: 'process' })
    expect(plan.selectedNodeId).toBe('win-mothership')
    mesh.capabilities.bind({
      providerId: 'shell-win',
      kind: 'shell',
      nodeId: 'win-mothership',
      isolation: 'process',
      allowedRoots: ['C:/Work'],
    })
    expect(mesh.capabilities.resolve({ kind: 'shell', targetNodeId: 'win-mothership' }).providerId).toBe('shell-win')
    const approval = mesh.approvals.submit({
      actionKind: 'shell.exec',
      actionDigest: 'digest-1',
      riskClass: 'G2',
      originNodeId: 'win-mothership',
    })
    expect(mesh.snapshot().pendingApprovals).toBe(1)
    expect(mesh.snapshot().streams).toHaveLength(1)
    expect(mesh.log.verify().ok).toBe(true)

    nowRef.value += 61_000
    expect(captureError(() => mesh.appendAsLeader({ streamId: 'session:main', type: 'late' }))?.code).toBe('AGENTOS_MESH_STATE_INVALID')
    expect(captureError(() => mesh.log.append({
      streamId: 'session:main',
      nodeId: 'win-mothership',
      epoch: 1,
      type: 'late',
    }))?.code).toBe('AGENTOS_MESH_LEADER_EPOCH_STALE')

    const reopened = new PersonalAgentMesh({
      dataDir: join(dir, 'personal-mesh'),
      commanderId: 'cmdr-1',
      displayName: '队长',
      now: () => nowRef.value,
    })
    expect(reopened.registry.getIdentity().commanderId).toBe('cmdr-1')
    expect(reopened.log.verify()).toEqual({ ok: true, count: 1, streams: 1 })
    expect(reopened.approvals.get(approval.requestId).status).toBe('pending')
    expect(reopened.snapshot().pendingApprovals).toBe(1)
  })
})
