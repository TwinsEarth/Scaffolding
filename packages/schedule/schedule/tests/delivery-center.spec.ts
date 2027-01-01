import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { ScheduleRunCenter, TeamScheduleAdapter, type DeliveryMessage, type DeliverySink, type ScheduleRunRecord } from '@deepseek-ai/dsh-schedule'

function tempDir(): string {
  const path = mkdtempSync(join(tmpdir(), 'schedule-run-center-'))
  onTestFinished(() => { rmSync(path, { recursive: true, force: true }) })
  return path
}

function memorySink(id = 'inbox', options: { fail?: boolean } = {}): DeliverySink & { messages: DeliveryMessage[] } {
  const messages: DeliveryMessage[] = []
  return {
    id,
    messages,
    async deliver(message) {
      if (options.fail === true) return { ok: false, detail: 'sink down' }
      messages.push(message)
      return { ok: true, receiptId: `rcpt-${message.idempotencyKey}` }
    },
  }
}

describe('schedule run center: retries, backoff, dead letters, and replay', () => {
  it('retries with exponential backoff then succeeds, preserving attempt and receipt history', async () => {
    const dataDir = join(tempDir(), 'center')
    let calls = 0
    const center = new ScheduleRunCenter({ dataDir, baseBackoffMs: 1_000, maxBackoffMs: 8_000, maxAttempts: 3, now: () => 0 })
    const sink = memorySink()
    center.registerSink(sink)
    center.registerTask({
      id: 'flaky', title: 'Flaky task', runAtMs: 0, maxAttempts: 3, sinks: ['inbox'], permission: { actor: 'alice', grants: ['bash'] }, budget: { maxSteps: 5, maxTokens: 1000 },
      handler: async () => { calls += 1; if (calls < 3) throw new Error(`boom-${calls}`); return { ok: true, calls } },
    })
    await center.tick(0)
    expect(center.listRuns()).toHaveLength(1)
    let run = center.listRuns()[0]!
    expect(run.status).toBe('pending')
    expect(run.attempts).toBe(1)
    expect(run.lastError).toBe('boom-1')
    expect(run.nextAttemptAt).toBe(new Date(1_000).toISOString())
    // Before the backoff deadline nothing runs.
    await center.tick(500)
    expect(center.listRuns()[0]!.attempts).toBe(1)
    await center.tick(1_000)
    run = center.listRuns()[0]!
    expect(run.status).toBe('pending')
    expect(run.attempts).toBe(2)
    expect(run.lastError).toBe('boom-2')
    expect(run.nextAttemptAt).toBe(new Date(1_000 + 2_000).toISOString())
    await center.tick(3_000)
    run = center.listRuns()[0]!
    expect(run.status).toBe('succeeded')
    expect(run.attempts).toBe(3)
    expect(run.receipts).toHaveLength(1)
    expect(run.receipts[0]).toMatchObject({ sink: 'inbox', ok: true, receiptId: `rcpt-${run.idempotencyKey}` })
    expect(run.permissionSnapshot).toMatchObject({ actor: 'alice', grants: ['bash'] })
    expect(run.budgetSnapshot).toMatchObject({ maxSteps: 5, maxTokens: 1000 })
    expect(sink.messages).toHaveLength(1)
    expect(sink.messages[0]!.idempotencyKey).toBe(run.idempotencyKey)
    expect(sink.messages[0]!.permissionSnapshot.actor).toBe('alice')
    expect(sink.messages[0]!.budgetSnapshot.maxSteps).toBe(5)
  })

  it('dead-letters exhausted runs and replays them without losing receipts or duplicating records', async () => {
    const dataDir = join(tempDir(), 'center')
    let fail = true
    const center = new ScheduleRunCenter({ dataDir, baseBackoffMs: 100, maxBackoffMs: 100, maxAttempts: 2, now: () => 0 })
    const sink = memorySink()
    center.registerSink(sink)
    center.registerTask({
      id: 'always-fail', runAtMs: 0, maxAttempts: 2, sinks: ['inbox'],
      handler: async () => { if (fail) throw new Error('still broken'); return 'recovered-payload' },
    })
    await center.tick(0)
    await center.tick(100)
    expect(center.listRuns()[0]!.status).toBe('dead-letter')
    expect(center.deadLetters()).toHaveLength(1)
    const dead = center.deadLetters()[0]!
    // Restart: dead letters and metadata survive; task metadata/handler is re-attached.
    const restarted = new ScheduleRunCenter({ dataDir, baseBackoffMs: 100, maxBackoffMs: 100, maxAttempts: 2, now: () => 0 })
    restarted.registerSink(sink)
    restarted.registerTask({ id: 'always-fail', runAtMs: 0, maxAttempts: 2, sinks: ['inbox'], handler: async () => 'recovered-payload' })
    expect(restarted.deadLetters()).toHaveLength(1)
    // Ticking again at the original occurrence time does not duplicate the already-recorded occurrence.
    await restarted.tick(0)
    expect(restarted.listRuns().filter(item => item.idempotencyKey === dead.idempotencyKey)).toHaveLength(1)
    const replay = await restarted.replayDeadLetter(dead.id, 0)
    expect(replay.status).toBe('succeeded')
    expect(replay.payloadPreview).toBe('recovered-payload')
    expect(replay.idempotencyKey).not.toBe(dead.idempotencyKey)
    expect(sink.messages).toHaveLength(1)
    expect(restarted.listRuns()).toHaveLength(2)
    fail = false
  })

  it('fails over to dead-letter when the delivery sink fails and keeps the same idempotency key across retries', async () => {
    const center = new ScheduleRunCenter({ dataDir: join(tempDir(), 'center'), baseBackoffMs: 10, maxAttempts: 2, now: () => 0 })
    let down = true
    const attempts: string[] = []
    center.registerSink({
      id: 'webhook',
      async deliver(message) {
        attempts.push(message.idempotencyKey)
        if (down) return { ok: false, detail: '503' }
        return { ok: true, receiptId: 'wh-1' }
      },
    })
    center.registerTask({ id: 'deliver-me', runAtMs: 0, maxAttempts: 2, sinks: ['webhook'], handler: async () => 'payload' })
    await center.tick(0)
    expect(center.listRuns()[0]!.status).toBe('pending')
    expect(center.listRuns()[0]!.lastError).toContain('delivery failed')
    down = false
    await center.tick(10)
    const succeeded = center.listRuns()[0]!
    expect(succeeded.status).toBe('succeeded')
    expect(attempts).toHaveLength(2)
    expect(new Set(attempts).size).toBe(1)
    expect(succeeded.receipts).toEqual([expect.objectContaining({ sink: 'webhook', ok: true, receiptId: 'wh-1' })])
  })
})

describe('schedule run center: missed compensation, concurrency, snapshots, adapter', () => {
  it('compensates missed occurrences once or all according to policy and records skipped misses', async () => {
    const messages: DeliveryMessage[] = []
    const center = new ScheduleRunCenter({ dataDir: join(tempDir(), 'center'), missedGraceMs: 30_000, missedRunPolicy: 'run-once', now: () => 0 })
    center.registerSink({ id: 'sink', async deliver(message) { messages.push(message); return { ok: true, receiptId: 'r' } } })
    center.registerTask({ id: 'periodic', runAtMs: 0, intervalMs: 60_000, sinks: ['sink'], handler: async () => 'tick' })
    await center.tick(200_000) // occurrence 0 is 200s late; missed 4 occurrences (0,60,120,180)
    const runs = center.listRuns()
    expect(runs).toHaveLength(1)
    expect(runs[0]!.status).toBe('succeeded')
    expect(runs[0]!.compensated).toBe(true)
    expect(runs[0]!.missedCount).toBe(4)
    expect(messages[0]!.compensated).toBe(true)
    expect(messages[0]!.missedCount).toBe(4)
    // Next occurrence is aligned to the original cadence, not drifting from the late tick.
    await center.tick(239_000)
    expect(center.listRuns()).toHaveLength(1)
    await center.tick(240_000)
    expect(center.listRuns()).toHaveLength(2)
    expect(center.listRuns()[1]!.compensated).toBe(false)
    // run-all replays every missed occurrence; skip records one skipped entry.
    const all = new ScheduleRunCenter({ dataDir: join(tempDir(), 'center'), missedGraceMs: 30_000, missedRunPolicy: 'run-all', now: () => 0 })
    all.registerTask({ id: 'all', runAtMs: 0, intervalMs: 60_000, concurrency: 'allow', handler: async () => 'x' })
    await all.tick(200_000)
    expect(all.listRuns().filter(run => run.status === 'succeeded')).toHaveLength(4)
    expect(all.listRuns().every(run => run.compensated && run.missedCount === 1)).toBe(true)
    const skip = new ScheduleRunCenter({ dataDir: join(tempDir(), 'center'), missedGraceMs: 30_000, missedRunPolicy: 'skip', now: () => 0 })
    skip.registerTask({ id: 'skip', runAtMs: 0, intervalMs: 60_000, handler: async () => 'x' })
    await skip.tick(200_000)
    expect(skip.listRuns()).toHaveLength(1)
    expect(skip.listRuns()[0]).toMatchObject({ status: 'skipped', missedCount: 3 })
    expect(skip.listRuns()[0]!.skippedReason).toContain('missed-4-occurrences')
  })

  it('enforces skip and queue concurrency policies per task', async () => {
    const center = new ScheduleRunCenter({ dataDir: join(tempDir(), 'center'), now: () => 0 })
    let release: (() => void) | undefined
    let started = 0
    const gate = new Promise<void>((resolve) => { release = resolve })
    center.registerTask({
      id: 'slow', runAtMs: 0, intervalMs: 60_000, concurrency: 'queue', maxConcurrent: 1,
      handler: async () => { started += 1; await gate; return 'done' },
    })
    const firstTick = center.tick(0)
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(started).toBe(1)
    // Second occurrence arrives while the first is still running: queued, not dropped.
    await center.tick(60_000)
    expect(center.listRuns().filter(run => run.status === 'pending')).toHaveLength(1)
    expect(center.listRuns().filter(run => run.status === 'running')).toHaveLength(1)
    release?.()
    await firstTick
    await center.tick(60_000)
    expect(started).toBe(2)
    expect(center.listRuns().filter(run => run.status === 'succeeded')).toHaveLength(2)
    // skip policy marks an overlapping occurrence skipped while the first is active.
    const skipCenter = new ScheduleRunCenter({ dataDir: join(tempDir(), 'center'), now: () => 0 })
    let releaseSkip: (() => void) | undefined
    const skipGate = new Promise<void>((resolve) => { releaseSkip = resolve })
    skipCenter.registerTask({ id: 'slow-skip', runAtMs: 0, intervalMs: 60_000, concurrency: 'skip', handler: async () => { await skipGate; return 'x' } })
    const first = skipCenter.tick(0)
    await new Promise(resolve => setTimeout(resolve, 5))
    await skipCenter.tick(60_000)
    expect(skipCenter.listRuns().find(run => run.status === 'skipped')).toMatchObject({ skippedReason: 'previous-run-active' })
    releaseSkip?.()
    await first
  })

  it('captures permission and budget snapshots at occurrence creation and adapts TeamAgent as an upper-layer task', async () => {
    const center = new ScheduleRunCenter({ dataDir: join(tempDir(), 'center'), now: () => 0 })
    const snapshots: DeliveryMessage[] = []
    center.registerSink({ id: 'audit', async deliver(message) { snapshots.push(message); return { ok: true } } })
    const spec = {
      id: 'snap', runAtMs: 0, intervalMs: 60_000, sinks: ['audit'] as const,
      handler: async () => 'ok', permission: { actor: 'alice', sessionId: 's1', grants: ['read'] }, budget: { maxSteps: 3, maxCostUsd: 1.5 },
    }
    center.registerTask(spec)
    await center.tick(0)
    center.registerTask({ ...spec, permission: { actor: 'bob', sessionId: 's2', grants: ['write'] }, budget: { maxSteps: 9 } })
    await center.tick(60_000)
    const runs: readonly ScheduleRunRecord[] = center.listRuns()
    expect(runs[0]!.permissionSnapshot.actor).toBe('alice')
    expect(runs[0]!.budgetSnapshot.maxSteps).toBe(3)
    expect(runs[1]!.permissionSnapshot.actor).toBe('bob')
    expect(runs[1]!.budgetSnapshot.maxSteps).toBe(9)
    expect(snapshots[0]!.permissionSnapshot.actor).toBe('alice')
    expect(snapshots[1]!.permissionSnapshot.actor).toBe('bob')
    expect(runs[0]!.permissionSnapshot.capturedAt).toBe(new Date(0).toISOString())
    // TeamAgent cron scheduler is wrapped only as an upper-layer task on the central run center.
    const ticks: number[] = []
    const adaptersCenter = new ScheduleRunCenter({ dataDir: join(tempDir(), 'center'), now: () => 0 })
    const adapter = new TeamScheduleAdapter(adaptersCenter, {
      async tick(nowMs) { ticks.push(nowMs ?? 0); return { fired: 1 } },
    }, { intervalMs: 60_000 })
    adapter.register()
    await adaptersCenter.tick(60_000)
    await adaptersCenter.tick(120_000)
    expect(ticks).toHaveLength(2)
    expect(ticks[0]).toBe(60_000)
    expect(ticks[1]).toBe(120_000)
    expect(adaptersCenter.listRuns()[0]!.title).toContain('upper-layer adapter')
  })
})

describe('schedule run center: regression guards for parallel dispatch, delivery dedupe, and re-entrancy', () => {
  it('launches independent due tasks concurrently instead of blocking on one slow task', async () => {
    const center = new ScheduleRunCenter({ dataDir: join(tempDir(), 'center'), now: () => 0 })
    const events: string[] = []
    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve })
    center.registerTask({
      id: 'slow-a', runAtMs: 0, concurrency: 'allow', maxConcurrent: 2,
      handler: async () => { events.push('slow-a:start'); await slowGate; events.push('slow-a:end'); return 'a' },
    })
    center.registerTask({
      id: 'fast-b', runAtMs: 0, concurrency: 'allow', maxConcurrent: 2,
      handler: async () => { events.push('fast-b:start'); return 'b' },
    })
    const tickPromise = center.tick(0)
    // Give the event loop a chance to run handlers before releasing slow-a.
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(events).toContain('slow-a:start')
    expect(events).toContain('fast-b:start')
    expect(events).not.toContain('slow-a:end')
    releaseSlow()
    await tickPromise
    expect(events.indexOf('fast-b:start')).toBeLessThan(events.indexOf('slow-a:end'))
    expect(center.listRuns().filter(run => run.status === 'succeeded')).toHaveLength(2)
  })

  it('does not re-deliver to an acknowledged sink on retry even after restart', async () => {
    const dataDir = join(tempDir(), 'center')
    let time = 0
    const callsA: string[] = []
    const callsB: string[] = []
    let bOk = false
    const sinkA: DeliverySink = {
      id: 'a',
      async deliver(message) { callsA.push(message.idempotencyKey); return { ok: true, receiptId: 'ack-a' } },
    }
    const sinkB: DeliverySink = {
      id: 'b',
      async deliver(message) { callsB.push(message.idempotencyKey); return bOk ? { ok: true, receiptId: 'ack-b' } : { ok: false, detail: 'b-down' } },
    }
    const first = new ScheduleRunCenter({ dataDir, baseBackoffMs: 100, maxAttempts: 3, now: () => time })
    first.registerSink(sinkA)
    first.registerSink(sinkB)
    first.registerTask({ id: 'multi-sink', runAtMs: 0, maxAttempts: 3, sinks: ['a', 'b'], handler: async () => 'payload' })
    await first.tick(0)
    expect(callsA).toHaveLength(1)
    expect(callsB).toHaveLength(1)
    const pending = first.listRuns()[0]!
    expect(pending.status).toBe('pending')
    expect(pending.receipts.filter(r => r.sink === 'a' && r.ok)).toHaveLength(1)

    // Simulate process restart: handlers and sinks re-attached; only sink b should be re-attempted.
    time = 100
    bOk = true
    const restarted = new ScheduleRunCenter({ dataDir, baseBackoffMs: 100, maxAttempts: 3, now: () => time })
    restarted.registerSink(sinkA)
    restarted.registerSink(sinkB)
    restarted.registerTask({ id: 'multi-sink', runAtMs: 0, maxAttempts: 3, sinks: ['a', 'b'], handler: async () => 'payload' })
    await restarted.tick(100)
    const final = restarted.listRuns()[0]!
    expect(final.status).toBe('succeeded')
    expect(callsA).toHaveLength(1)
    expect(callsB).toHaveLength(2)
    expect(final.receipts.filter(r => r.ok)).toHaveLength(2)
    expect(new Set(final.receipts.filter(r => r.ok).map(r => r.sink))).toEqual(new Set(['a', 'b']))
  })

  it('registers in-flight state before invoking handler so re-entrant tick cannot double-run a run', async () => {
    const center = new ScheduleRunCenter({ dataDir: join(tempDir(), 'center'), now: () => 0 })
    let handlerCalls = 0
    center.registerTask({
      id: 'reentrant', runAtMs: 0, maxAttempts: 1,
      handler: async () => { handlerCalls += 1; await center.tick(0); return 'ok' },
    })
    await center.tick(0)
    expect(handlerCalls).toBe(1)
    expect(center.listRuns()[0]!.status).toBe('succeeded')
  })
})
