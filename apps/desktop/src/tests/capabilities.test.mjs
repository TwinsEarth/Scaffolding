// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.2.0 capability probe tests.
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CAPABILITY_NAMES,
  createCapabilityCache,
  probeCapabilities,
  describeCapability,
} from '../client-mode/capabilities.ts'

const CPUS = [{ model: 'CPU A' }, { model: 'CPU A' }]

test('a full helper answer is normalized per capability', async () => {
  const snapshot = await probeCapabilities({
    platform: 'win32',
    cpuInfo: CPUS,
    ttlMs: 1000,
    runHelper: async (action) => {
      assert.equal(action, 'capabilities')
      return {
        ok: true,
        capabilities: {
          priority: true,
          ecoQos: { supported: true },
          cpuSets: { supported: false, reason: 'no-hybrid-topology' },
          powerScheme: false,
        },
      }
    },
  })
  assert.equal(snapshot.capabilities.priority.state, 'yes')
  assert.equal(snapshot.capabilities.ecoQos.state, 'yes')
  assert.equal(snapshot.capabilities.cpuSets.state, 'no')
  assert.equal(snapshot.capabilities.cpuSets.reason, 'no-hybrid-topology')
  assert.equal(snapshot.capabilities.powerScheme.state, 'no')
  assert.equal(snapshot.cpu.homogeneous, true)
})

test('a failed probe is unknown everywhere, never "supported"', async () => {
  const snapshot = await probeCapabilities({
    platform: 'win32',
    cpuInfo: CPUS,
    runHelper: async () => { throw Object.assign(/* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error('helper gone'), { code: 'helper-exit' }) },
  })
  for (const name of CAPABILITY_NAMES) {
    assert.equal(snapshot.capabilities[name].state, 'unknown')
    assert.match(snapshot.capabilities[name].reason, /^probe-failed:/)
  }
})

test('a helper that answers with a missing field yields unknown for that field', async () => {
  const snapshot = await probeCapabilities({
    platform: 'win32',
    cpuInfo: CPUS,
    runHelper: async () => ({ ok: true, capabilities: { priority: true } }),
  })
  assert.equal(snapshot.capabilities.priority.state, 'yes')
  assert.equal(snapshot.capabilities.ecoQos.state, 'unknown')
  assert.equal(snapshot.capabilities.ecoQos.reason, 'no-answer')
})

test('non-Windows is platform-unsupported, not a probe failure', async () => {
  const snapshot = await probeCapabilities({ platform: 'darwin', cpuInfo: CPUS, runHelper: async () => { throw /* plain-error: plain Node test harness simulates failures by message; these tests have no typed error carrier. */ new Error('must not be called') } })
  assert.equal(snapshot.capabilities.priority.state, 'no')
  assert.equal(snapshot.capabilities.priority.reason, 'platform-unsupported')
})

test('heterogeneous and homogeneous topologies are distinguished', async () => {
  const homo = await probeCapabilities({ platform: 'darwin', cpuInfo: [{ model: 'A' }, { model: 'A' }] })
  const hetero = await probeCapabilities({ platform: 'darwin', cpuInfo: [{ model: 'P-core' }, { model: 'E-core' }] })
  assert.equal(homo.cpu.homogeneous, true)
  assert.equal(hetero.cpu.homogeneous, false)
  assert.equal(hetero.cpu.modelCount, 2)
})

test('the cache serves the snapshot until its TTL expires', async () => {
  let clock = 1000
  let probes = 0
  const cache = createCapabilityCache({
    now: () => clock,
    probe: async () => { probes += 1; return probeCapabilities({ platform: 'darwin', cpuInfo: CPUS, ttlMs: 500, now: () => clock }) },
  })
  await cache.get()
  await cache.get()
  assert.equal(probes, 1)
  clock += 600
  await cache.get()
  assert.equal(probes, 2)
  cache.invalidate()
  await cache.get()
  assert.equal(probes, 3)
})

test('describeCapability keeps the reason visible', async () => {
  const snapshot = await probeCapabilities({
    platform: 'win32', cpuInfo: CPUS,
    runHelper: async () => ({ ok: true, capabilities: { cpuSets: { supported: false, reason: 'no-hybrid-topology' } } }),
  })
  assert.equal(describeCapability(snapshot, 'cpuSets'), '不支持（no-hybrid-topology）')
  assert.equal(describeCapability(snapshot, 'priority'), '未知（no-answer）')
})
