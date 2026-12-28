/**
 * CLI tests for `scripts/rattle/verify.ts`: profile parsing, output path
 * resolution, green/red exit codes, and report/manifest writing through the
 * real gate pipeline backed by the fake subprocess toolchain.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { resolveRattleGatePaths, runRattleGateCli } from './verify.ts'
import type { RattleConfig } from '../../packages/comm/comm/src/library.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCAFFOLD_ROOT = resolve(HERE, '../..')
const FAKE = join(SCAFFOLD_ROOT, 'packages/comm/comm/tests/fixtures/fake-rattle-tool.cjs')
const now = new Date()
const pad = (value: number): string => String(value).padStart(2, '0')
const STAMP = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
const CLOCK = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
const TEST_ROOT = join(SCAFFOLD_ROOT, 'tmp', STAMP, `${CLOCK}-rattle-verify-test-${process.pid}`)

afterAll(() => {
  rmSync(TEST_ROOT, { recursive: true, force: true })
})

function caseDir(name: string): string {
  const dir = join(TEST_ROOT, name)
  mkdirSync(dir, { recursive: true })
  return dir
}

function writeProfile(dir: string, overrides: { failing?: boolean } = {}): string {
  const source = join(dir, 'main.rt')
  writeFileSync(source, overrides.failing === true ? 'FAIL_COMPILE\n' : 'pub fn hello() {}\n')
  const antt = join(dir, 'proof.antt')
  writeFileSync(antt, 'theorem hello: true\n')
  const binary = join(dir, 'hello.bin')
  writeFileSync(binary, 'ok\n')
  const config: RattleConfig = {
    rattle: { bin: process.execPath, prefixArgs: [FAKE, 'rattle'], version: 'rattle-fake@1' },
    antt: { bin: process.execPath, prefixArgs: [FAKE, 'antt'], version: 'antt-fake@1' },
    x86Model: { bin: process.execPath, prefixArgs: [FAKE, 'x86'], version: 'x86-fake@1' },
    environment: {
      arch: 'x86_64',
      abi: 'none',
      kernelVersion: '6.7.0-anolisa-test',
      cpuFeatures: ['avx2', 'sse4_2'],
    },
    cacheDir: join(dir, 'cache'),
  }
  const path = join(dir, 'profile.json')
  writeFileSync(path, JSON.stringify({
    version: 1,
    rattle: config,
    request: {
      contractId: 'cli.hello.v1',
      sourcePath: source,
      obligations: [{ id: 'hello-proved', statement: 'proved build discharges hello' }],
      anttTargetPath: antt,
      binaryPath: binary,
    },
  }, null, 2))
  return path
}

describe('rattle:verify CLI', () => {
  it('resolves paths from --out-dir, --report, profile out, and defaults', () => {
    const clock = new Date(2026, 11, 29, 1, 2, 3)
    expect(resolveRattleGatePaths({}, { 'out-dir': '/tmp/gate-out' })).toEqual({
      reportPath: resolve('/tmp/gate-out/rattle-gate-report.json'),
      manifestPath: resolve('/tmp/gate-out/rattle-gate-manifest.json'),
    })
    expect(resolveRattleGatePaths({}, { report: '/tmp/gate-out/report.json' })).toEqual({
      reportPath: resolve('/tmp/gate-out/report.json'),
      manifestPath: resolve('/tmp/gate-out/report.manifest.json'),
    })
    expect(resolveRattleGatePaths({ out: '/tmp/gate-out/result.json' }, {})).toEqual({
      reportPath: resolve('/tmp/gate-out/result.json'),
      manifestPath: resolve('/tmp/gate-out/result.manifest.json'),
    })
    expect(resolveRattleGatePaths({ out: '/tmp/gate-out/result.json' }, {
      manifest: '/tmp/other/listing.json',
    }).manifestPath).toBe(resolve('/tmp/other/listing.json'))
    const defaults = resolveRattleGatePaths({}, {}, clock)
    expect(defaults.reportPath).toBe(join(SCAFFOLD_ROOT, 'tmp', '2026-12-29', '010203-rattle-gate', 'rattle-gate-report.json'))
    expect(defaults.manifestPath).toBe(join(SCAFFOLD_ROOT, 'tmp', '2026-12-29', '010203-rattle-gate', 'rattle-gate-report.manifest.json'))
  })

  it('writes a green report and manifest and exits 0', async () => {
    const dir = caseDir('green')
    const profile = writeProfile(dir)
    const outDir = join(dir, 'out')
    const code = await runRattleGateCli(['--config', profile, '--out-dir', outDir])
    expect(code).toBe(0)
    const reportPath = join(outDir, 'rattle-gate-report.json')
    const manifestPath = join(outDir, 'rattle-gate-manifest.json')
    expect(existsSync(reportPath)).toBe(true)
    expect(existsSync(manifestPath)).toBe(true)
    const report = JSON.parse(readFileSync(reportPath, 'utf8')) as {
      allowed: boolean
      scaffoldVersion: string
      stages: Array<{ id: string; status: string }>
    }
    expect(report.allowed).toBe(true)
    expect(report.scaffoldVersion).not.toBe('unknown')
    expect(report.stages.map(stage => stage.status)).toEqual(['passed', 'passed', 'passed', 'not-evaluated'])
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      allowed: boolean
      config: { path: string }
    }
    expect(manifest.allowed).toBe(true)
    expect(manifest.config.path).toBe(resolve(profile))
  })

  it('writes a red report and exits 1 when compilation fails', async () => {
    const dir = caseDir('red')
    const profile = writeProfile(dir, { failing: true })
    const outDir = join(dir, 'out')
    const code = await runRattleGateCli(['--config', profile, '--out-dir', outDir])
    expect(code).toBe(1)
    const report = JSON.parse(readFileSync(join(outDir, 'rattle-gate-report.json'), 'utf8')) as { allowed: boolean }
    expect(report.allowed).toBe(false)
    expect(existsSync(join(outDir, 'rattle-gate-manifest.json'))).toBe(true)
  })

  it('exits 2 for missing or malformed profiles and 0 for --help', async () => {
    expect(await runRattleGateCli([])).toBe(2)
    expect(await runRattleGateCli(['--config', join(TEST_ROOT, 'missing.json')])).toBe(2)
    const dir = caseDir('bad-profile')
    const bad = join(dir, 'bad.json')
    writeFileSync(bad, '{ not json')
    expect(await runRattleGateCli(['--config', bad])).toBe(2)
    const incomplete = join(dir, 'incomplete.json')
    writeFileSync(incomplete, JSON.stringify({ rattle: {}, request: {} }))
    expect(await runRattleGateCli(['--config', incomplete])).toBe(2)
    expect(await runRattleGateCli(['--help'])).toBe(0)
  })
})
