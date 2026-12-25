import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { load as yamlLoad } from 'js-yaml'
import { AgentOsError } from '@deepseek-ai/dsh-agentos-core'
import {
  AGENTOS_BUNDLE_PACKAGE_NAME,
  FANG_PLUGIN_EXACT_VERSION,
  FANG_PLUGIN_PACKAGE_NAME,
  FORBIDDEN_SCAFFOLD_DEFAULT_BUNDLES,
  W2M_PLUGIN_EXACT_VERSION,
  W2M_PLUGIN_PACKAGE_NAME,
} from '@deepseek-ai/dsh-agentos-core'
import { describe, expect, it } from 'vitest'
import { AgentOsInstaller, type InstallerStep, type StagedPackageInfo } from '../src/installer.ts'

const USER_PATCH_CONTENT = '# user-owned cordis patch; must never change\n- insert:\n    - id: user-custom\n      name: user-custom\n'

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AgentOsError('AGENTOS_BUNDLE_INSTALL_FAILED', 'expected plain object in installer test')
  }
  return value as Record<string, unknown>
}

function makeProfileDir(name: string, initialBundles: readonly string[] = []): string {
  const parent = mkdtempSync(join(tmpdir(), 'agentos-inst-test-'))
  const dir = join(parent, name)
  mkdirSync(dir, { recursive: true })
  const manifest = {
    name: `test-profile-${name}`,
    private: true,
    dependencies: { 'existing-dep': '1.2.3' },
    dsh: { profile: { bundles: [...initialBundles] } },
  }
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  writeFileSync(join(dir, 'pnpm-lock.yaml'), [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '  .:',
    '    dependencies:',
    "      'existing-dep':",
    '        version: 1.2.3',
    '',
  ].join('\n'), 'utf8')
  writeFileSync(join(dir, 'cordis.patch.yml'), USER_PATCH_CONTENT, 'utf8')
  return dir
}

function snapshotFour(dir: string): Record<string, Buffer | null> {
  const files = [
    join(dir, 'package.json'),
    join(dir, 'pnpm-lock.yaml'),
    join(dir, 'bundle-integrity.json'),
    join(dir, 'agentos', 'defaults.json'),
  ]
  const out: Record<string, Buffer | null> = {}
  for (const file of files) out[file] = existsSync(file) ? readFileSync(file) : null
  return out
}

function expectSnapshotsEqual(dir: string, before: Record<string, Buffer | null>): void {
  for (const [file, snap] of Object.entries(before)) {
    if (snap === null) {
      expect(existsSync(file)).toBe(false)
    } else {
      expect(existsSync(file)).toBe(true)
      expect(readFileSync(file).equals(snap)).toBe(true)
    }
  }
  expect(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')).toBe(USER_PATCH_CONTENT)
}

function goodStageProvider(packageName: string, version: string): StagedPackageInfo {
  void packageName
  return {
    version,
    engines: { dsh: '>=0.3.0', node: '>=20.0.0' },
  }
}

function makeInstaller(overrides: Partial<ConstructorParameters<typeof AgentOsInstaller>[0]> = {}): AgentOsInstaller {
  return new AgentOsInstaller({
    hostVersion: '3.2.1',
    dshEngineVersion: '0.3.0',
    nodeVersion: '24.0.0',
    stageProvider: goodStageProvider,
    ...overrides,
  })
}

describe('AgentOsInstaller transactional defaults (Decision 8)', () => {
  it('writes desktop defaults in exact order with pinned versions, parses lockfile YAML and never touches user patch', async () => {
    const dir = makeProfileDir('desktop', [
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-web-app',
      '@deepseek-ai/dsh-desktop-host',
    ])

    const installer = makeInstaller()
    const report = await installer.applyDefaults(dir)
    expect(report.profileName).toBe('desktop')
    expect(report.appliedVersion).toBe('3.2.1')
    expect(report.health.ok).toBe(true)
    expect(report.dependencies[FANG_PLUGIN_PACKAGE_NAME]).toBe('3.13.5')
    expect(report.dependencies[W2M_PLUGIN_PACKAGE_NAME]).toBe('3.10.1')
    expect(report.dependencies[AGENTOS_BUNDLE_PACKAGE_NAME]).toBe('3.2.1')
    expect(report.dependencies['existing-dep']).toBe('1.2.3')

    const manifest = asRecord(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')))
    const dsh = asRecord(manifest['dsh'])
    const profile = asRecord(dsh['profile'])
    const bundles = profile['bundles'] as string[]
    expect(bundles).toEqual([
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-web-app',
      '@deepseek-ai/dsh-desktop-host',
      FANG_PLUGIN_PACKAGE_NAME,
      W2M_PLUGIN_PACKAGE_NAME,
      AGENTOS_BUNDLE_PACKAGE_NAME,
    ])
    for (const forbidden of FORBIDDEN_SCAFFOLD_DEFAULT_BUNDLES) {
      expect(bundles).not.toContain(forbidden)
    }
    expect(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')).toBe(USER_PATCH_CONTENT)

    const lockDoc = asRecord(yamlLoad(readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8')))
    const importers = asRecord(lockDoc['importers'])
    const dotImporter = asRecord(importers['.'])
    const deps = asRecord(dotImporter['dependencies'])
    expect(asRecord(deps[FANG_PLUGIN_PACKAGE_NAME])['version']).toBe(FANG_PLUGIN_EXACT_VERSION)
    expect(asRecord(deps[FANG_PLUGIN_PACKAGE_NAME])['specifier']).toBe(FANG_PLUGIN_EXACT_VERSION)
    expect(asRecord(deps[W2M_PLUGIN_PACKAGE_NAME])['version']).toBe(W2M_PLUGIN_EXACT_VERSION)
    expect(asRecord(deps[AGENTOS_BUNDLE_PACKAGE_NAME])['version']).toBe('3.2.1')
    expect(asRecord(deps['existing-dep'])['version']).toBe('1.2.3')

    await installer.applyDefaults(dir)
    const manifestAfter = asRecord(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')))
    const bundlesAfter = asRecord(asRecord(manifestAfter['dsh'])['profile'])['bundles'] as string[]
    expect(bundlesAfter).toEqual(bundles)
  })

  it('writes scaffold default profile and rejects upstream template or arbitrary profile names with zero writes', async () => {
    const scaffoldDir = makeProfileDir('scaffold')
    const report = await makeInstaller().applyDefaults(scaffoldDir)
    expect(report.bundles).toEqual(expect.arrayContaining([
      '@deepseek-ai/dsh-base', FANG_PLUGIN_PACKAGE_NAME, W2M_PLUGIN_PACKAGE_NAME, AGENTOS_BUNDLE_PACKAGE_NAME,
    ]))

    for (const forbiddenName of ['web', 'headless', 'acp', 'sdk', 'sdk-preset', 'sdk-minimal', 'cua-mcp', 'custom-profile']) {
      const dir = makeProfileDir(forbiddenName, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
      const before = snapshotFour(dir)
      await expect(makeInstaller().applyDefaults(dir)).rejects.toMatchObject({
        code: 'AGENTOS_BUNDLE_INSTALL_FAILED',
      })
      expectSnapshotsEqual(dir, before)
    }
  })

  it('preflight rejects staged version drift, engine mismatch and peerDependencies mismatch before touching any file', async () => {
    const dir = makeProfileDir('desktop')
    const before = snapshotFour(dir)
    const installer = makeInstaller({
      stageProvider: (packageName, version) => {
        if (packageName === FANG_PLUGIN_PACKAGE_NAME) return { version: '9.9.9' }
        return goodStageProvider(packageName, version)
      },
    })
    await expect(installer.applyDefaults(dir)).rejects.toMatchObject({ code: 'AGENTOS_BUNDLE_INSTALL_FAILED' })
    expectSnapshotsEqual(dir, before)

    const badEngine = makeInstaller({
      stageProvider: (_packageName, version) => ({
        version,
        engines: { dsh: '>=99.0.0' },
      }),
    })
    await expect(badEngine.applyDefaults(dir)).rejects.toMatchObject({ code: 'AGENTOS_BUNDLE_INSTALL_FAILED' })
    expectSnapshotsEqual(dir, before)

    const badPeer = makeInstaller({
      stageProvider: (_packageName, version) => ({
        version,
        peerDependencies: { '@nonexistent/peer-lib': '>=1.0.0' },
      }),
    })
    await expect(badPeer.applyDefaults(dir)).rejects.toMatchObject({ code: 'AGENTOS_BUNDLE_INSTALL_FAILED' })
    expectSnapshotsEqual(dir, before)
  })

  it('rolls back all four managed files byte-for-byte on every failpoint step and preserves user cordis.patch.yml', async () => {
    const dir = makeProfileDir('desktop', ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-desktop-host'])
    await makeInstaller().applyDefaults(dir)
    const before = snapshotFour(dir)

    const steps: readonly InstallerStep[] = [
      'preflight',
      'after-package-json',
      'after-lockfile',
      'before-bundle-integrity',
      'before-defaults',
      'after-all-writes',
    ]
    for (const targetStep of steps) {
      const failing = makeInstaller({
        failpoint: (step: InstallerStep) => {
          if (step === targetStep) throw new AgentOsError('AGENTOS_BUNDLE_INSTALL_FAILED', `injected at ${targetStep}`)
        },
      })
      await expect(failing.applyDefaults(dir, 'desktop')).rejects.toBeInstanceOf(AgentOsError)
      expectSnapshotsEqual(dir, before)
    }
  })

  it('respects persisted USER_DISABLED override across repeated applyDefaults and removes dependency pin', async () => {
    const dir = makeProfileDir('desktop', ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-desktop-host'])
    const installer = makeInstaller()
    installer.recordUserOverride(dir, FANG_PLUGIN_PACKAGE_NAME, false, 'user opted out')

    const first = await installer.applyDefaults(dir, 'desktop')
    expect(first.preservedUserOverrides).toBe(true)
    expect(first.dependencies).not.toHaveProperty(FANG_PLUGIN_PACKAGE_NAME)
    expect(first.bundles).not.toContain(FANG_PLUGIN_PACKAGE_NAME)
    expect(first.bundles).toContain(W2M_PLUGIN_PACKAGE_NAME)

    const integrity1 = asRecord(JSON.parse(readFileSync(join(dir, 'bundle-integrity.json'), 'utf8')))
    const pkgs1 = asRecord(integrity1['packages'])
    expect(asRecord(pkgs1[FANG_PLUGIN_PACKAGE_NAME])['integrityState']).toBe('USER_DISABLED')
    expect(asRecord(pkgs1[FANG_PLUGIN_PACKAGE_NAME])['sha512']).toBeNull()

    const second = await installer.applyDefaults(dir, 'desktop')
    expect(second.preservedUserOverrides).toBe(true)
    expect(second.bundles).not.toContain(FANG_PLUGIN_PACKAGE_NAME)
  })

  it('records sha512 VERIFIED only when real tarball bytes exist and NOT_RUN otherwise; health probe drives fail-closed health', async () => {
    const dir = makeProfileDir('desktop')
    const tarballDir = mkdtempSync(join(tmpdir(), 'agentos-tarball-'))
    const tarballPath = join(tarballDir, 'fang.tgz')
    const tarballBytes = Buffer.from('scaffold-fang-tarball-bytes-for-integrity')
    writeFileSync(tarballPath, tarballBytes)
    const expectedSha = createHash('sha512').update(tarballBytes).digest('hex')

    let healthy = true
    const installer = makeInstaller({
      stageProvider: (packageName, version) => ({
        ...goodStageProvider(packageName, version),
        ...(packageName === FANG_PLUGIN_PACKAGE_NAME ? { tarballPath } : {}),
      }),
      healthProbe: () => (healthy ? { ok: true } : { ok: false, detail: 'simulated health probe failure' }),
    })
    const report = await installer.applyDefaults(dir, 'desktop')
    expect(report.health.ok).toBe(true)
    const integrityDoc = asRecord(JSON.parse(readFileSync(join(dir, 'bundle-integrity.json'), 'utf8')))
    const pkgs = asRecord(integrityDoc['packages'])
    expect(asRecord(pkgs[FANG_PLUGIN_PACKAGE_NAME])['sha512']).toBe(expectedSha)
    expect(asRecord(pkgs[FANG_PLUGIN_PACKAGE_NAME])['integrityState']).toBe('VERIFIED')
    expect(asRecord(pkgs[W2M_PLUGIN_PACKAGE_NAME])['sha512']).toBeNull()
    expect(asRecord(pkgs[W2M_PLUGIN_PACKAGE_NAME])['integrityState']).toBe('NOT_RUN')
    expect(asRecord(pkgs[AGENTOS_BUNDLE_PACKAGE_NAME])['integrityState']).toBe('NOT_RUN')

    healthy = false
    const health = await installer.checkStartupHealth()
    expect(health.ok).toBe(false)
    expect(installer.universeHealth().ok).toBe(false)
  })
})
