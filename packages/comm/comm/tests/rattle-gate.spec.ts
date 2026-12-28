/**
 * Rattle gate orchestration tests: green real-toolchain pipeline (fake
 * subprocess fixture), fail-closed red outcomes, independent proof-gate
 * re-evaluation, and report/manifest artifact pinning.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import {
  COMM_ERROR_CODES,
  CommError,
  formatRattleGateSummary,
  parseRattleGateConfig,
  RATTLE_GATE_MANIFEST_PROTOCOL,
  RATTLE_GATE_REPORT_PROTOCOL,
  rattleGateDecisionDigest,
  runRattleGate,
  writeRattleGateArtifacts,
  type RattleConfig,
  type RattleProveRequest,
} from '../src/library.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCAFFOLD_ROOT = resolve(HERE, '../../../../..')
const now = new Date()
const pad = (value: number): string => String(value).padStart(2, '0')
const STAMP = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
const CLOCK = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
const TEST_ROOT = join(SCAFFOLD_ROOT, 'tmp', STAMP, `${CLOCK}-rattle-gate-test-${process.pid}`)
const SCRIPT = join(HERE, 'fixtures', 'fake-rattle-tool.cjs')

afterAll(() => {
  rmSync(TEST_ROOT, { recursive: true, force: true })
})

const ENV = {
  arch: 'x86_64',
  abi: 'none',
  kernelVersion: '6.7.0-anolisa-test',
  cpuFeatures: ['avx2', 'sse4_2'],
} as const

function caseDir(name: string): string {
  const dir = join(TEST_ROOT, name)
  mkdirSync(dir, { recursive: true })
  return dir
}

function fakeConfig(dir: string, overrides: Partial<RattleConfig> = {}): RattleConfig {
  return {
    rattle: { bin: process.execPath, prefixArgs: [SCRIPT, 'rattle'], version: 'rattle-fake@1' },
    antt: { bin: process.execPath, prefixArgs: [SCRIPT, 'antt'], version: 'antt-fake@1' },
    x86Model: { bin: process.execPath, prefixArgs: [SCRIPT, 'x86'], version: 'x86-fake@1' },
    environment: { ...ENV, cpuFeatures: [...ENV.cpuFeatures] },
    cacheDir: join(dir, 'cache'),
    env: { FAKE_RATTLE_LOG: join(dir, 'invocations.log') },
    ...overrides,
  }
}

function greenRequest(dir: string): RattleProveRequest {
  const source = join(dir, 'main.rt')
  writeFileSync(source, 'pub fn hello() {}\n')
  const antt = join(dir, 'proof.antt')
  writeFileSync(antt, 'theorem hello: true\n')
  const binary = join(dir, 'hello.bin')
  writeFileSync(binary, 'ok\n')
  return {
    contractId: 'gate.hello.v1',
    sourcePath: source,
    obligations: [{ id: 'hello-proved', statement: 'proved build discharges hello' }],
    anttTargetPath: antt,
    binaryPath: binary,
    x86RunArgs: [],
  }
}

describe('runRattleGate', () => {
  it('reports a green G0–G2 gate and never fabricates G3', async () => {
    const dir = caseDir('green')
    const report = await runRattleGate(
      { config: fakeConfig(dir), request: greenRequest(dir) },
      { scaffoldVersion: '3.4.0', now: () => new Date('2026-12-29T00:00:00.000Z') },
    )
    expect(report.protocol).toBe(RATTLE_GATE_REPORT_PROTOCOL)
    expect(report.generatedAt).toBe('2026-12-29T00:00:00.000Z')
    expect(report.scaffoldVersion).toBe('3.4.0')
    expect(report.allowed).toBe(true)
    expect(report.error).toBeUndefined()
    expect(report.violations).toEqual([])
    expect(report.bundleHash).toBe(report.gate?.bundleHash)
    expect(report.bundleHash).toBe(report.independentGate?.bundleHash)
    expect(report.bundleHash).toMatch(/^[0-9a-f]{64}$/)
    expect(report.sourceHash).toBe(report.bundle?.sourceHash)
    expect(report.toolchain).toMatchObject({
      rattle: { available: true, version: 'rattle-fake@1' },
      antt: { available: true, version: 'antt-fake@1' },
      x86Model: { available: true, version: 'x86-fake@1' },
    })
    expect(report.stages.map(stage => [stage.id, stage.status])).toEqual([
      ['G0_TOOLCHAIN', 'passed'],
      ['G1_COMPILE', 'passed'],
      ['G2_PROOF', 'passed'],
      ['G3_CONTRACT_PERFORMANCE', 'not-evaluated'],
    ])
    expect(rattleGateDecisionDigest(report)).toMatch(/^[0-9a-f]{64}$/)
    const summary = formatRattleGateSummary(report)
    expect(summary).toContain('Rattle gate: GREEN (gate.hello.v1)')
    expect(summary).toContain('G3_CONTRACT_PERFORMANCE: not-evaluated')
  })

  it('reports red when AnTT or x86-model proof stages fail', async () => {
    const dir = caseDir('red-stage')
    const request = greenRequest(dir)
    const badAntt = join(dir, 'bad.antt')
    writeFileSync(badAntt, 'FAIL_ANTT\n')
    const { binaryPath: _binaryPath, ...withoutBinary } = request
    const report = await runRattleGate({
      config: fakeConfig(dir),
      request: { ...withoutBinary, anttTargetPath: badAntt },
    })
    expect(report.allowed).toBe(false)
    expect(report.stages.find(stage => stage.id === 'G1_COMPILE')?.status).toBe('passed')
    expect(report.stages.find(stage => stage.id === 'G2_PROOF')?.status).toBe('failed')
    expect(report.violations.map(item => item.code)).toEqual(
      expect.arrayContaining(['PROOF_ANTT_NOT_PROVED', 'PROOF_X86_MODEL_NOT_VERIFIED']),
    )
    expect(report.bundle?.antt).toBe('failed')
    expect(report.bundle?.x86Model).toBe('skipped')
  })

  it('fails closed with a red report when the environment is not configured', async () => {
    const dir = caseDir('no-env')
    const request = greenRequest(dir)
    const config = fakeConfig(dir)
    delete config.environment
    const report = await runRattleGate({ config, request })
    expect(report.allowed).toBe(false)
    expect(report.error?.code).toBe(COMM_ERROR_CODES.RATTLE_ENVIRONMENT_UNCONFIGURED)
    expect(report.stages.map(stage => [stage.id, stage.status])).toEqual([
      ['G0_TOOLCHAIN', 'failed'],
      ['G1_COMPILE', 'not-evaluated'],
      ['G2_PROOF', 'not-evaluated'],
      ['G3_CONTRACT_PERFORMANCE', 'not-evaluated'],
    ])
    expect(report.bundle).toBeUndefined()
  })

  it('fails closed at G0 when the toolchain binary is missing', async () => {
    const dir = caseDir('missing-bin')
    const request = greenRequest(dir)
    const report = await runRattleGate({
      config: {
        rattle: { bin: 'definitely-missing-rattle-binary-xyz' },
        antt: { bin: 'definitely-missing-antt-binary-xyz' },
        x86Model: { bin: 'definitely-missing-x86-binary-xyz' },
        environment: { ...ENV, cpuFeatures: [...ENV.cpuFeatures] },
      },
      request,
    })
    expect(report.allowed).toBe(false)
    expect(report.error?.code).toBe(COMM_ERROR_CODES.RATTLE_TOOLCHAIN_UNAVAILABLE)
    expect(report.stages[0]).toMatchObject({ id: 'G0_TOOLCHAIN', status: 'failed' })
    expect(report.toolchain.rattle.available).toBe(false)
    expect(report.toolchain.antt.available).toBe(false)
    expect(report.toolchain.x86Model.available).toBe(false)
  })

  it('reports red when compile itself fails', async () => {
    const dir = caseDir('compile-fail')
    const request = greenRequest(dir)
    writeFileSync(request.sourcePath, 'FAIL_COMPILE\n')
    const report = await runRattleGate({ config: fakeConfig(dir), request })
    expect(report.allowed).toBe(false)
    expect(report.stages.find(stage => stage.id === 'G0_TOOLCHAIN')?.status).toBe('passed')
    expect(report.stages.find(stage => stage.id === 'G1_COMPILE')?.status).toBe('failed')
    expect(report.stages.find(stage => stage.id === 'G2_PROOF')?.status).toBe('failed')
    expect(report.error).toBeUndefined()
  })
})

describe('writeRattleGateArtifacts', () => {
  it('writes a report and manifest pinning report, config, and extra evidence', async () => {
    const dir = caseDir('artifacts')
    const config = fakeConfig(dir)
    const request = greenRequest(dir)
    const report = await runRattleGate({ config, request }, { scaffoldVersion: '3.4.0' })
    const configPath = join(dir, 'profile.json')
    writeFileSync(configPath, JSON.stringify({
      version: 1,
      rattle: config,
      request,
    }, null, 2))
    const evidencePath = join(dir, 'extra.txt')
    writeFileSync(evidencePath, 'evidence\n')
    const reportPath = join(dir, 'out', 'report.json')
    const manifestPath = join(dir, 'out', 'manifest.json')
    const written = writeRattleGateArtifacts(report, {
      reportPath,
      manifestPath,
      configPath,
      files: [evidencePath],
    })
    expect(written.reportPath).toBe(resolve(reportPath))
    expect(written.manifestPath).toBe(resolve(manifestPath))
    expect(written.manifest.protocol).toBe(RATTLE_GATE_MANIFEST_PROTOCOL)
    expect(written.manifest.allowed).toBe(true)
    expect(written.manifest.bundleHash).toBe(report.bundleHash)
    expect(written.manifest.sourceHash).toBe(report.sourceHash)
    const reportBytes = readFileSync(reportPath)
    expect(written.manifest.report).toEqual({
      path: resolve(reportPath),
      bytes: reportBytes.length,
      sha256: createHash('sha256').update(reportBytes).digest('hex'),
    })
    expect(written.manifest.config?.path).toBe(resolve(configPath))
    expect(written.manifest.files).toHaveLength(3)
    expect(JSON.parse(readFileSync(reportPath, 'utf8'))).toMatchObject({
      protocol: RATTLE_GATE_REPORT_PROTOCOL,
      allowed: true,
      contractId: 'gate.hello.v1',
    })
    expect(JSON.parse(readFileSync(manifestPath, 'utf8'))).toEqual(written.manifest)
  })

  it('rejects unsafe destination paths and missing extra evidence files', async () => {
    const dir = caseDir('artifacts-invalid')
    const report = await runRattleGate({ config: fakeConfig(dir), request: greenRequest(dir) })
    expect(() => writeRattleGateArtifacts(report, {
      reportPath: join(dir, 'same.json'),
      manifestPath: join(dir, 'same.json'),
    })).toThrow(CommError)
    const configPath = join(dir, 'profile.json')
    writeFileSync(configPath, '{}\n')
    expect(() => writeRattleGateArtifacts(report, {
      reportPath: configPath,
      manifestPath: join(dir, 'manifest.json'),
      configPath,
    })).toThrow(/must not overwrite/u)
    expect(() => writeRattleGateArtifacts(report, {
      reportPath: join(dir, 'report.json'),
      manifestPath: join(dir, 'manifest.json'),
      files: [join(dir, 'missing.txt')],
    })).toThrow(/does not exist/u)
  })
})

describe('parseRattleGateConfig', () => {
  it('parses the PVE profile shape and strips runtime signals', () => {
    const parsed = parseRattleGateConfig({
      version: 1,
      rattle: fakeConfig('/tmp/rattle-gate-profile'),
      request: {
        contractId: 'c',
        sourcePath: '/srv/work/main.rt',
        signal: new AbortController().signal,
      },
      out: '/tmp/out/report.json',
      outDir: '/tmp/out',
    }, 'profile')
    expect(parsed.version).toBe(1)
    expect(parsed.request).toEqual({ contractId: 'c', sourcePath: '/srv/work/main.rt' })
    expect(parsed.out).toBe('/tmp/out/report.json')
    expect(parsed.outDir).toBe('/tmp/out')
  })

  it('rejects malformed profiles with CommError codes', () => {
    expect(() => parseRattleGateConfig(null)).toThrow(CommError)
    expect(() => parseRattleGateConfig({ version: 2, rattle: {}, request: {} })).toThrow(/version must be 1/u)
    expect(() => parseRattleGateConfig({ rattle: {}, request: {} })).toThrow(/contractId/u)
    expect(() => parseRattleGateConfig({ rattle: {}, request: { contractId: 'c', sourcePath: '' } })).toThrow(/sourcePath/u)
    expect(() => parseRattleGateConfig({ rattle: {}, request: { contractId: 'c', sourcePath: '/x' }, out: 3 })).toThrow(/out/u)
  })
})
