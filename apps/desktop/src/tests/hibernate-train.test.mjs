// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.6.5–v2.6.9 tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { parseLauncherInvocation, describeLauncherInvocation, shouldApplyStartupMode } from '../client-mode/launcher-contract.ts'
import { planDarwinPriority, planSigstop, describeDarwinCapabilities, DARWIN_CAPABILITIES } from '../client-mode/darwin-capabilities.ts'
import { createServiceController } from '../client-mode/service-control.ts'
import { runHibernateFaultScenario, evaluateHibernateReplay, renderHibernateFaults } from '../client-mode/hibernate-faults.ts'
import { createHibernateClosure } from '../client-mode/hibernate-closure.ts'

test('launcher mode comes from CLI, then env, and rejects the legacy endpoint', () => {
  assert.equal(parseLauncherInvocation(['--mode=performance'], { JIAOSHOUJIA_MODE: 'hibernate' }).mode, 'performance')
  assert.equal(parseLauncherInvocation([], { JIAOSHOUJIA_MODE: 'hibernate' }).source, 'env')
  assert.equal(parseLauncherInvocation([], {}).mode, 'standard')
  assert.equal(parseLauncherInvocation(['--mode=turbo']).code, 'unknown-mode')
  assert.equal(parseLauncherInvocation(['--mode=standard', '--mode=performance']).code, 'conflicting-mode-arguments')
  assert.equal(parseLauncherInvocation(['--instance', 'main', '--mode', 'hibernate', '--mode=performance']).code, 'conflicting-mode-arguments')
  assert.equal(parseLauncherInvocation(['--instance', 'main', '--mode', 'hibernate']).mode, 'hibernate')
  assert.equal(parseLauncherInvocation(['--instance', 'main', '--mode', 'hibernate']).source, 'cli')
  assert.equal(parseLauncherInvocation(['http://127.0.0.1/fang/api/dsh-mode']).code, 'legacy-endpoint-removed')
  assert.match(describeLauncherInvocation(parseLauncherInvocation(['--mode=standard'])), /Windows 与 macOS 使用同一契约/)
})

test('startup never re-applies a mode over the watchdog degraded marker', () => {
  const recovered = { supported: true, mode: 'standard', phase: 'degraded', lastError: 'watchdog-recovered-after-crash' }
  assert.equal(shouldApplyStartupMode(recovered, 'standard'), false)
  assert.equal(shouldApplyStartupMode({ ...recovered, lastError: 'recovery-incomplete' }, 'standard'), true)
  assert.equal(shouldApplyStartupMode({ ...recovered, phase: 'idle' }, 'standard'), false)
  assert.equal(shouldApplyStartupMode({ ...recovered, mode: 'hibernate' }, 'performance'), true)
  assert.equal(shouldApplyStartupMode({ supported: false }, 'standard'), false)
  assert.equal(shouldApplyStartupMode(recovered, ''), false)
})

test('macOS reports EcoQoS and CPU Sets as unsupported', () => {
  assert.equal(DARWIN_CAPABILITIES.ecoQos.supported, false)
  assert.equal(DARWIN_CAPABILITIES.cpuSet.supported, false)
  assert.match(describeDarwinCapabilities(), /不宣称 EcoQoS \/ CPU Set 等价能力/)
  assert.equal(planDarwinPriority('performance').nice, -5)
  assert.equal(planDarwinPriority('turbo').code, 'unknown-mode')
})

test('SIGSTOP only applies to allowlisted targets that declare SIGCONT', () => {
  const allowlist = [{ path: '/Applications/Game.app', resumeCommand: 'SIGCONT' }]
  assert.equal(planSigstop({ pid: 10, path: '/Applications/Game.app' }, allowlist).signal, 'SIGSTOP')
  assert.equal(planSigstop({ pid: 10, path: '/Applications/Other.app' }, allowlist).code, 'not-allowlisted')
  assert.equal(planSigstop({ pid: 0, path: '/Applications/Game.app' }, allowlist).code, 'invalid-pid')
  assert.equal(planSigstop({ pid: 10, path: '/x' }, [{ path: '/x', resumeCommand: 'none' }]).code, 'resume-not-declared')
})

test('service control refuses system and undeclared services', () => {
  const controller = createServiceController([
    { name: 'FangWorker', own: true, supportsPause: true },
    { name: 'ForeignSvc', own: false, supportsPause: true },
    { name: 'NoPauseSvc', own: true, supportsPause: false },
  ])
  assert.equal(controller.planPause('svchost').code, 'system-service-refused')
  assert.equal(controller.planPause('lsass').code, 'system-service-refused')
  assert.equal(controller.planPause('ForeignSvc').code, 'not-own-service')
  assert.equal(controller.planPause('NoPauseSvc').code, 'pause-unsupported')
  assert.equal(controller.planPause('NeverSeen').code, 'unknown-service')
  assert.equal(controller.applyPause('FangWorker', 'running').code, 'readback-mismatch')
  assert.equal(controller.applyPause('FangWorker', 'paused').state, 'paused')
})

test('hibernate faults never replay unknown tasks', () => {
  assert.equal(runHibernateFaultScenario('nope').code, 'unknown-scenario')
  assert.equal(runHibernateFaultScenario('worker-crash').expected.autoReplay, false)
  assert.equal(evaluateHibernateReplay({ unknownTasks: ['t1'], wouldReplay: ['t1'] }).code, 'unknown-task-replayed')
  assert.equal(evaluateHibernateReplay({ unknownTasks: ['t1'], wouldReplay: ['t2'] }).ok, true)
  assert.match(renderHibernateFaults(), /client-restart/)
})

test('the hibernate closure stays open until every platform cell passes', () => {
  const closure = createHibernateClosure(['win32', 'darwin'])
  assert.equal(closure.closure().closed, false)
  for (const platform of ['win32', 'darwin']) {
    for (const step of ['进入休眠', '退出休眠', '睡眠唤醒', '长任务续跑', 'UI 通信']) {
      closure.record(platform, step, 'pass', 'manual-run')
    }
  }
  const result = closure.closure()
  assert.equal(result.closed, true)
  assert.equal(result.gaps.length, 0)
  closure.record('win32', '睡眠唤醒', 'fail')
  assert.equal(closure.closure().closed, false)
})
