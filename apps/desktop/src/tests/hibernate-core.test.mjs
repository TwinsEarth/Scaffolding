// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.6.0–v2.6.4 tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import { parseWorkerCommand, createWorkerLedger, normalizeWorkerReply } from '../client-mode/worker-contract.ts'
import { createDispatchQueue } from '../client-mode/queue-control.ts'
import { planWorkerPause, verifyWorkerPause } from '../client-mode/worker-pause.ts'
import { createResumeSequence } from '../client-mode/resume-sequence.ts'
import { createHibernateSession } from '../client-mode/hibernate-session.ts'

const KEY = 'key_0123456789'

test('worker contract rejects unknown commands, tasks and extra fields', () => {
  assert.equal(parseWorkerCommand({ command: 'sleep', idempotencyKey: KEY }).code, 'unsupported-command')
  assert.equal(parseWorkerCommand({ command: 'pause', idempotencyKey: KEY, taskId: 'task-x' }, ['task-a']).code, 'unknown-task-id')
  assert.equal(parseWorkerCommand({ command: 'pause', idempotencyKey: KEY, pid: 1 }).code, 'schema-extra-field')
  assert.equal(parseWorkerCommand({ command: 'pause' }).code, 'missing-idempotency-key')
  const parsed = parseWorkerCommand({ command: 'checkpoint', idempotencyKey: KEY, taskId: 'task-a', timeoutMs: 5 }, ['task-a'])
  assert.equal(parsed.ok, true)
  assert.equal(parsed.timeoutMs, 5)
})

test('worker replies keep partial success and unknown states visible', () => {
  assert.equal(normalizeWorkerReply({ ok: true, state: 'paused', partial: true }).code, 'partial-success')
  assert.equal(normalizeWorkerReply({ ok: true, state: 'weird' }).state, 'unknown')
  assert.equal(normalizeWorkerReply(null).code, 'no-reply')
  const ledger = createWorkerLedger()
  assert.equal(ledger.get(KEY), null)
  ledger.remember(KEY, { state: 'paused' })
  assert.equal(ledger.get(KEY).state, 'paused')
})

test('the queue never dispatches while paused and survives a checkpoint', () => {
  const queue = createDispatchQueue({ maxPending: 2 })
  queue.pauseDispatch()
  assert.equal(queue.enqueue({ id: 'a', idempotencyKey: 'k-a' }).ok, true)
  assert.equal(queue.enqueue({ id: 'b', idempotencyKey: 'k-a' }).code, 'duplicate-idempotency-key')
  queue.enqueue({ id: 'b', idempotencyKey: 'k-b' })
  assert.equal(queue.enqueue({ id: 'c', idempotencyKey: 'k-c' }).code, 'queue-full')
  assert.deepEqual(queue.drain(5).dispatched, [])
  assert.equal(queue.blockingTask().id, 'a')
  const saved = queue.checkpoint()
  const restored = createDispatchQueue({ maxPending: 2 })
  assert.equal(restored.restore(saved).pending, 2)
  restored.resumeDispatch()
  assert.equal(restored.drain(5).dispatched.length, 2)
})

test('worker pause never targets the UI and trusts Fang readback only', () => {
  assert.equal(planWorkerPause('renderer').code, 'would-freeze-ui')
  assert.equal(planWorkerPause('client-ui').code, 'would-freeze-ui')
  assert.equal(planWorkerPause('worker').ok, true)
  assert.equal(verifyWorkerPause({ reported: 'paused', readback: null }).code, 'worker-state-unknown')
  assert.equal(verifyWorkerPause({ reported: 'running', readback: { state: 'paused' } }).code, 'self-report-mismatch')
  assert.equal(verifyWorkerPause({ readback: { state: 'paused' } }).ok, true)
})

test('resume order blocks dispatch until the worker is ready', () => {
  const sequence = createResumeSequence()
  assert.equal(sequence.dispatch([{ id: 'a', idempotencyKey: 'k-a' }]).code, 'worker-not-ready')
  sequence.beginResume()
  assert.equal(sequence.dispatch([{ id: 'a', idempotencyKey: 'k-a' }]).code, 'worker-not-ready')
  sequence.workerReady()
  const first = sequence.dispatch([{ id: 'a', idempotencyKey: 'k-a' }])
  assert.equal(first.accepted.length, 1)
  const again = sequence.dispatch([{ id: 'a', idempotencyKey: 'k-a' }])
  assert.equal(again.accepted.length, 0)
  assert.equal(again.skipped[0].reason, 'already-dispatched')
  sequence.finish()
  assert.equal(sequence.phase, 'done')
})

test('a heartbeat is not business activity and cancel stays reachable', () => {
  let clock = 1000
  const session = createHibernateSession({ now: () => clock, heartbeatMs: 2000 })
  assert.equal(session.enter('running').code, 'worker-not-paused')
  assert.equal(session.enter('paused').ok, true)
  clock += 2000
  session.heartbeat()
  clock += 2000
  session.heartbeat()
  const status = session.status()
  assert.equal(status.businessActivity, 0)
  assert.equal(status.heartbeatCount, 2)
  assert.equal(status.cancellable, true)
  assert.equal(session.requestCancel('user').state, 'resuming')
  assert.equal(session.status().cancellable, false)
  assert.equal(session.completeResume().state, 'running')
})
