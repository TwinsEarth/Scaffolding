import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import {
  evaluateObservabilityBudgets,
  evaluateReleasePlan,
  parseCrashReport,
  PerformanceTracker,
  PlatformOpsService,
  readCrashReportsFromDirectory,
  summarizeCrashReports,
  verifyAppImageFile,
  verifyMacOSAppBundle,
  type CommandResult,
  type MacosSignatureVerification,
  type ReleaseAssetInput,
} from '../src/index.ts'

const SHA = 'b'.repeat(64)
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'platform-ops-test-'))
  tempDirs.push(dir)
  return dir
}

function asset(name: string, sha256: string | null = SHA): ReleaseAssetInput {
  return { name, size: 1024, ...(sha256 === null ? {} : { sha256 }) }
}

const goodSig: MacosSignatureVerification = {
  checked: true,
  signatureValid: true,
  gatekeeperAccepted: true,
  notarized: true,
  teamIdentifier: 'TEAM123456',
  detail: 'ok',
}

function linuxBetaPlan(overrides: Partial<Parameters<typeof evaluateReleasePlan>[0]> = {}) {
  return {
    tagName: 'v3.5.0-beta',
    version: '3.5.0-beta',
    prerelease: true,
    channel: 'develop' as const,
    targetPlatform: 'linux' as const,
    arch: 'x64',
    assets: [asset('TwinsEarth-Harness-3.5.0-beta-linux-x86_64-unsigned.AppImage')],
    ...overrides,
  }
}

describe('release gate and channel policy', () => {
  it('passes a Linux Beta develop-channel plan with digest and sets packaging env', () => {
    const decision = evaluateReleasePlan(linuxBetaPlan())
    expect(decision.allowed).toBe(true)
    expect(decision.violations).toEqual([])
    expect(decision.assetName).toBe('TwinsEarth-Harness-3.5.0-beta-linux-x86_64-unsigned.AppImage')
    expect(evaluateReleasePlan(linuxBetaPlan({
      assets: [asset('TwinsEarth-Harness-3.5.0-beta-linux-x86_64.AppImage')],
    })).allowed).toBe(true)
    expect(decision.expectedChannel).toBe('develop')
    expect(decision.packagingEnv).toEqual({ DSH_DESKTOP_UPDATE_CHANNEL: 'develop' })
  })

  it('rejects wrong channel, draft releases, tag mismatch and missing digest', () => {
    expect(evaluateReleasePlan(linuxBetaPlan({ channel: 'stable' })).violations.map(v => v.code))
      .toContain('CHANNEL_RELEASE_MISMATCH')
    expect(evaluateReleasePlan(linuxBetaPlan({ draft: true })).violations.map(v => v.code))
      .toContain('RELEASE_DRAFT_FORBIDDEN')
    expect(evaluateReleasePlan(linuxBetaPlan({ tagName: 'v3.5.0' })).violations.map(v => v.code))
      .toContain('TAG_VERSION_MISMATCH')
    expect(evaluateReleasePlan(linuxBetaPlan({
      assets: [asset('TwinsEarth-Harness-3.5.0-beta-linux-x86_64.AppImage', null)],
    })).violations.map(v => v.code)).toContain('INSTALLER_SHA256_MISSING')
    expect(evaluateReleasePlan(linuxBetaPlan({ prerelease: false })).violations.map(v => v.code))
      .toContain('PRERELEASE_FLAG_MISMATCH')
  })

  it('forbids Windows Beta packages and stray Windows Beta assets while leaving Windows stable intact', () => {
    const winBeta = evaluateReleasePlan(linuxBetaPlan({
      targetPlatform: 'win32',
      assets: [asset('TwinsEarth-Harness-3.5.0-beta-win-x64-unsigned.exe')],
    }))
    expect(winBeta.allowed).toBe(false)
    expect(winBeta.violations.map(v => v.code)).toEqual(
      expect.arrayContaining(['WINDOWS_BETA_FORBIDDEN', 'WINDOWS_BETA_ASSET_ATTACHED']),
    )

    const macBetaWithWin = evaluateReleasePlan({
      tagName: 'v3.5.0-beta',
      version: '3.5.0-beta',
      prerelease: true,
      channel: 'develop',
      targetPlatform: 'darwin',
      arch: 'arm64',
      assets: [
        asset('TwinsEarth-Harness-3.5.0-beta-macOS-arm64-unsigned.dmg'),
        asset('TwinsEarth-Harness-3.5.0-beta-win-x64-unsigned.exe'),
      ],
    })
    expect(macBetaWithWin.violations.map(v => v.code)).toContain('WINDOWS_BETA_ASSET_ATTACHED')

    const winStable = evaluateReleasePlan({
      tagName: 'v3.5.0',
      version: '3.5.0',
      prerelease: false,
      channel: 'stable',
      targetPlatform: 'win32',
      arch: 'x64',
      assets: [asset('TwinsEarth-Harness-3.5.0-win-x64-unsigned.exe')],
    })
    expect(winStable.allowed).toBe(true)
    expect(winStable.packagingEnv).toEqual({})
  })

  it('enforces macOS signature, Gatekeeper and notarization rules on signed and stable DMGs', () => {
    const unsignedBeta = evaluateReleasePlan({
      tagName: 'v3.5.0-beta',
      version: '3.5.0-beta',
      prerelease: true,
      channel: 'develop',
      targetPlatform: 'darwin',
      arch: 'arm64',
      assets: [asset('TwinsEarth-Harness-3.5.0-beta-macOS-arm64-unsigned.dmg')],
    })
    expect(unsignedBeta.allowed).toBe(true)

    const base = {
      tagName: 'v3.5.0-beta',
      version: '3.5.0-beta',
      prerelease: true,
      channel: 'develop' as const,
      targetPlatform: 'darwin' as const,
      arch: 'arm64',
      assets: [asset('TwinsEarth-Harness-3.5.0-beta-macOS-arm64.dmg')],
    }
    expect(evaluateReleasePlan(base).violations.map(v => v.code)).toContain('MACOS_SIGNATURE_REQUIRED')
    expect(evaluateReleasePlan({ ...base, macosSignature: { ...goodSig, checked: false } }).violations.map(v => v.code))
      .toContain('MACOS_SIGNATURE_INVALID')
    expect(evaluateReleasePlan({ ...base, macosSignature: { ...goodSig, gatekeeperAccepted: false } }).violations.map(v => v.code))
      .toContain('MACOS_GATEKEEPER_REJECTED')

    const stableUnsignedNotary = evaluateReleasePlan({
      ...base,
      tagName: 'v3.5.0',
      version: '3.5.0',
      prerelease: false,
      channel: 'stable',
      assets: [asset('TwinsEarth-Harness-3.5.0-mac-arm64.dmg')],
      macosSignature: { ...goodSig, notarized: false },
    })
    expect(stableUnsignedNotary.violations.map(v => v.code)).toContain('MACOS_NOTARIZATION_REQUIRED')

    const stablePass = evaluateReleasePlan({
      ...base,
      tagName: 'v3.5.0',
      version: '3.5.0',
      prerelease: false,
      channel: 'stable',
      assets: [asset('TwinsEarth-Harness-3.5.0-mac-arm64.dmg')],
      macosSignature: goodSig,
    })
    expect(stablePass.allowed).toBe(true)
  })
})

describe('signature and integrity verification', () => {
  it('fails closed without calling Apple tools off macOS and parses Apple tool results on macOS', () => {
    const calls: string[] = []
    const runner = (command: string, _args: readonly string[]): CommandResult => {
      calls.push(command)
      return { status: 0, stdout: '', stderr: 'TeamIdentifier=TEAM123456\nAuthority=Developer ID Application: Example\n' }
    }
    const offMac = verifyMacOSAppBundle('/tmp/Test.app', {}, { platform: 'linux', runner })
    expect(offMac.checked).toBe(false)
    expect(offMac.signatureValid).toBe(false)
    expect(calls).toHaveLength(0)

    const onMac = verifyMacOSAppBundle('/tmp/Test.app', {}, { platform: 'darwin', runner })
    expect(onMac).toMatchObject({
      checked: true,
      signatureValid: true,
      gatekeeperAccepted: true,
      notarized: true,
      teamIdentifier: 'TEAM123456',
      authority: 'Developer ID Application: Example',
    })
    expect(calls).toEqual(['codesign', 'codesign', 'spctl', 'xcrun'])

    const failingRunner = (command: string, _args: readonly string[]): CommandResult => {
      if (command === 'codesign' && _args[0] === '--verify') return { status: 1, stdout: '', stderr: 'invalid' }
      if (command === 'spctl') return { status: 3, stdout: '', stderr: 'rejected' }
      return { status: 0, stdout: '', stderr: '' }
    }
    const broken = verifyMacOSAppBundle('/tmp/Bad.app', {}, { platform: 'darwin', runner: failingRunner })
    expect(broken.signatureValid).toBe(false)
    expect(broken.gatekeeperAccepted).toBe(false)
  })

  it('verifies real Linux AppImage bytes, SHA-256 and executable bit and rejects tampering', async () => {
    const dir = makeTempDir()
    const path = join(dir, 'TwinsEarth-Harness-3.5.0-linux-x86_64.AppImage')
    const header = Buffer.alloc(16)
    header.set([0x7f, 0x45, 0x4c, 0x46], 0)
    header.set([0x41, 0x49, 0x02], 8)
    const payload = Buffer.concat([header, Buffer.from('appimage-synthetic-payload')])
    writeFileSync(path, payload, { mode: 0o644 })
    chmodSync(path, 0o644)
    const expectedSha = createHash('sha256').update(payload).digest('hex')

    const first = await verifyAppImageFile(path, { expectedSha256: expectedSha })
    expect(first.ok).toBe(true)
    expect(first.elfHeader).toBe(true)
    expect(first.appImageMagic).toBe(true)
    expect(first.sha256).toBe(expectedSha)
    expect(first.executable).toBe(false)

    const withExec = await verifyAppImageFile(path, { expectedSha256: `sha256:${expectedSha}`, ensureExecutable: true })
    expect(withExec.ok).toBe(true)
    expect(withExec.executable).toBe(true)
    expect((statSync(path).mode & 0o111) !== 0).toBe(true)

    const wrongSha = await verifyAppImageFile(path, { expectedSha256: SHA })
    expect(wrongSha.ok).toBe(false)
    expect(wrongSha.detail).toContain('SHA-256 mismatch')

    const badMagicPath = join(dir, 'bad.AppImage')
    const badMagic = Buffer.from(payload)
    badMagic[8] = 0x00
    writeFileSync(badMagicPath, badMagic)
    expect((await verifyAppImageFile(badMagicPath)).appImageMagic).toBe(false)

    expect((await verifyAppImageFile(join(dir, 'missing.AppImage'))).ok).toBe(false)
  })
})

function crashLog(source: string, phase: string, version: string, errorLine: string): string {
  return [
    'time: 2026-12-30T10:00:00.000Z',
    `source: ${source}`,
    `phase: ${phase}`,
    `app: TwinsEarth-Harness ${version}`,
    'platform: linux x64',
    'electron: 39.0.0',
    'node: 22.24.0',
    'locale: zh-CN',
    'shell pid: 4242',
    '',
    '--- error ---',
    errorLine,
    '    at handler (app.js:120:10)',
    '',
    '--- renderer console (error level, oldest first) ---',
    '(no error-level renderer console output was captured)',
    '',
  ].join('\n')
}

describe('crash and performance observability', () => {
  it('parses Desktop crash report files, groups normalized signatures and reads crash directories', async () => {
    const texts = [
      crashLog('renderer', 'running', '3.5.0-beta', 'TypeError: boom in module 101'),
      crashLog('renderer', 'running', '3.5.0-beta', 'TypeError: boom in module 202'),
      crashLog('renderer', 'startup', '3.5.0-beta', 'TypeError: boom in module 303'),
      crashLog('host', 'startup', '3.5.0-beta', 'RangeError: heap limit exceeded'),
      'not a valid crash report',
    ]
    const summary = summarizeCrashReports(texts)
    expect(summary.total).toBe(4)
    expect(summary.bySource).toEqual({ renderer: 3, host: 1 })
    expect(summary.byPhase).toEqual({ running: 2, startup: 2 })
    expect(summary.byVersion).toEqual({ '3.5.0-beta': 4 })
    expect(summary.topSignatures[0]?.count).toBe(3)

    const parsed = parseCrashReport(texts[0] ?? '')
    expect(parsed?.source).toBe('renderer')
    expect(parseCrashReport('garbage')).toBeUndefined()

    const dir = makeTempDir()
    writeFileSync(join(dir, 'crash-2026-12-30T10-00-00-000Z-renderer.log'), texts[0] ?? '')
    writeFileSync(join(dir, 'crash-2026-12-30T10-01-00-000Z-host.log'), texts[3] ?? '')
    writeFileSync(join(dir, 'unrelated.log'), 'ignore')
    const fromDir = await readCrashReportsFromDirectory(dir)
    expect(fromDir).toHaveLength(2)
    expect(await readCrashReportsFromDirectory(join(dir, 'absent'))).toEqual([])
  })

  it('computes bounded percentiles and fails closed on missing metrics or budget breaches', () => {
    const tracker = new PerformanceTracker(50)
    for (let i = 1; i <= 100; i++) tracker.record('app.startup', i)
    const stat = tracker.stats('app.startup')
    expect(stat.count).toBe(50)
    expect(stat.maxMs).toBe(100)
    expect(stat.p50Ms).toBe(75)
    expect(stat.p95Ms).toBe(98)
    expect(stat.p99Ms).toBe(100)

    const crashFree = summarizeCrashReports([])
    const missingOp = evaluateObservabilityBudgets(crashFree, tracker.allStats(), {
      maxStartupP95Ms: 120,
      maxOperationP95Ms: 200,
    })
    expect(missingOp.ok).toBe(false)
    expect(missingOp.violations.map(v => v.code)).toContain('OPERATION_METRIC_MISSING')

    tracker.record('turn.duration', 80)
    expect(evaluateObservabilityBudgets(crashFree, tracker.allStats(), {
      maxStartupP95Ms: 120,
      maxOperationP95Ms: 200,
    }).ok).toBe(true)

    const slow = evaluateObservabilityBudgets(crashFree, tracker.allStats(), { maxStartupP95Ms: 60 })
    expect(slow.violations.map(v => v.code)).toContain('STARTUP_P95_BUDGET_EXCEEDED')

    const crashes = summarizeCrashReports([
      crashLog('main', 'running', '3.5.0-beta', 'Error one'),
      crashLog('main', 'running', '3.5.0-beta', 'Error two'),
      crashLog('main', 'running', '3.5.0-beta', 'Error three'),
    ])
    expect(evaluateObservabilityBudgets(crashes, tracker.allStats(), { maxCrashRate: 0.01 }, 100).violations.map(v => v.code))
      .toContain('CRASH_RATE_BUDGET_EXCEEDED')
  })

  it('wires observability budgets into release decisions', () => {
    const crashes = summarizeCrashReports([crashLog('host', 'startup', '3.5.0-beta', 'Error startup')])
    const budget = evaluateObservabilityBudgets(crashes, [], { maxCrashRate: 0 }, 10)
    expect(budget.ok).toBe(false)
    const decision = evaluateReleasePlan(linuxBetaPlan({ crashBudget: budget }))
    expect(decision.allowed).toBe(false)
    expect(decision.violations.map(v => v.code)).toContain('OBSERVABILITY_BUDGET_FAILED')
  })
})

describe('service lifecycle and audit chain', () => {
  it('mounts through ctx.plugin, runs gates and keeps audit chain intact across restart', async () => {
    const dataDir = makeTempDir()
    const ctx = new Context()
    await ctx.plugin(PlatformOpsService, { dataDir, maxPerfSamples: 200, requireNotarizedForStableMac: true })
    const service = ctx.platformOps

    const pass = service.evaluateReleasePlan(linuxBetaPlan())
    const blocked = service.evaluateReleasePlan(linuxBetaPlan({ targetPlatform: 'win32' }))
    expect(pass.allowed).toBe(true)
    expect(blocked.allowed).toBe(false)

    const offMac = service.verifyMacOSBundle('/tmp/Definitely-Missing.app')
    if (process.platform !== 'darwin') expect(offMac.checked).toBe(false)
    expect(offMac.signatureValid).toBe(false)

    const appImagePath = join(dataDir, 'fixture.AppImage')
    const bytes = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0, 0x41, 0x49, 0x02]), Buffer.from('x'.repeat(64))])
    writeFileSync(appImagePath, bytes)
    const sha = createHash('sha256').update(bytes).digest('hex')
    expect((await service.verifyLinuxAppImage(appImagePath, { expectedSha256: sha })).ok).toBe(true)

    service.recordPerformance('app.startup', 300)
    const obs = await service.evaluateObservability({ maxStartupP95Ms: 500, maxCrashRate: 0.05 }, { sessions: 100 })
    expect(obs.ok).toBe(true)
    expect(service.performanceStats('app.startup')[0]?.p95Ms).toBe(300)

    const beforeRestart = service.verifyAuditChain()
    expect(beforeRestart.ok).toBe(true)
    expect(beforeRestart.length).toBeGreaterThanOrEqual(5)
    expect(service.auditEntries()).toHaveLength(beforeRestart.length)
    await ctx.fiber.dispose()

    const ctx2 = new Context()
    await ctx2.plugin(PlatformOpsService, { dataDir, maxPerfSamples: 200, requireNotarizedForStableMac: true })
    expect(ctx2.platformOps.verifyAuditChain().ok).toBe(true)
    expect(ctx2.platformOps.auditEntries()).toHaveLength(beforeRestart.length)
    ctx2.platformOps.evaluateReleasePlan(linuxBetaPlan())
    expect(ctx2.platformOps.auditEntries()).toHaveLength(beforeRestart.length + 1)
    expect(ctx2.platformOps.verifyAuditChain().ok).toBe(true)
    await ctx2.fiber.dispose()
  })
})
