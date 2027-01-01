import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { readInstallerLocales } from '../scripts/installer-locales.mjs'
import { tmpdir } from 'node:os'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Arch, Platform } from 'electron-builder'
import { AppInfo, Packager } from 'app-builder-lib'
import { expandMacro } from 'app-builder-lib/out/util/macroExpander.js'
import { describe, expect, it, vi } from 'vitest'

const { execute, write } = vi.hoisted(() => ({ execute: vi.fn(async () => undefined), write: vi.fn(async () => undefined) }))
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  return { ...original, execFile: Object.assign(vi.fn(), { [promisify.custom]: execute }) }
})

vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(), writeFile: write,
}))

/** Run a synchronous config assertion with self-contained fake LayerFS release binaries. */
function withLayerFsBins<T>(run: (binDir: string) => T): T {
  const binDir = mkdtempSync(join(tmpdir(), 'dsh-layerfs-bins-'))
  try {
    writeFileSync(join(binDir, 'layerfs'), 'layerfs')
    writeFileSync(join(binDir, 'layerfs-daemon'), 'layerfs-daemon')
    writeFileSync(join(binDir, 'layerfs-sandbox-helper'), 'layerfs-sandbox-helper')
    writeFileSync(join(binDir, 'sandbox-image.tar'), 'sandbox-image.tar')
    return run(binDir)
  } finally {
    rmSync(binDir, { recursive: true, force: true })
  }
}

describe('installer preparation preserves application dependencies', () => {
  it('stages a local Linux AppImage with a named executable, LayerFS and no publish provider', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    withLayerFsBins((binDir) => {
      const config = createElectronBuilderConfig({ DSH_DESKTOP_APP_ID: 'com.deepseek.harness', DSH_DESKTOP_UNSIGNED: '1', SCAFFOLD_LAYERFS_BIN_DIR: binDir }, 'linux', 'x64')
      expect(config).toMatchObject({ toolsets: { appimage: '1.0.3' }, linux: { syncDesktopName: true, target: ['AppImage'], executableName: 'deepseek-harness', executableArgs: [] }, publish: null })
      expect(config.files).toContainEqual(expect.objectContaining({ to: 'dsh' }))
      expect(config.files).toContainEqual(expect.objectContaining({ to: 'dsh/node_modules' }))
      expect(config.extraResources).not.toContainEqual(expect.objectContaining({ to: 'dsh' }))
      expect(config.extraResources).toContainEqual(expect.objectContaining({ to: 'layerfs/layerfs', from: join(binDir, 'layerfs') }))
      expect(config.extraResources).toContainEqual(expect.objectContaining({ to: 'layerfs/layerfs-daemon', from: join(binDir, 'layerfs-daemon') }))
      for (const name of ['layerfs', 'layerfs-daemon', 'layerfs-sandbox-helper', 'sandbox-image.tar']) {
        expect(config.extraResources).toContainEqual(expect.objectContaining({ to: `bundle/linux-x86_64/${name}` }))
      }
      expect(config.extraResources).toContainEqual(expect.objectContaining({ to: 'bundle/linux-x86_64/layerfs-sandbox-helper', from: join(binDir, 'layerfs-sandbox-helper') }))
      expect(config.directories.output).toContain('linux-x64')
      expect(config.extraMetadata).not.toHaveProperty('dshMandatoryUpdatePolicy')
    })
  })

  it('honors SCAFFOLD_LAYERFS_BUNDLE_DIR for Linux sandbox sidecars and fails closed when sidecars are missing', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const { mkdtempSync: mkd, writeFileSync: wf, rmSync: rm } = await import('node:fs')
    const bundleDir = mkd(join(tmpdir(), 'dsh-layerfs-bundle-'))
    try {
      wf(join(bundleDir, 'layerfs-sandbox-helper'), 'helper')
      wf(join(bundleDir, 'sandbox-image.tar'), 'image')
      withLayerFsBins((binDir) => {
        const config = createElectronBuilderConfig({
          DSH_DESKTOP_APP_ID: 'com.deepseek.harness',
          DSH_DESKTOP_UNSIGNED: '1',
          SCAFFOLD_LAYERFS_BIN_DIR: binDir,
          SCAFFOLD_LAYERFS_BUNDLE_DIR: bundleDir,
        }, 'linux', 'x64')
        expect(config.extraResources).toContainEqual(expect.objectContaining({ to: 'bundle/linux-x86_64/layerfs', from: join(binDir, 'layerfs') }))
        expect(config.extraResources).toContainEqual(expect.objectContaining({ to: 'bundle/linux-x86_64/layerfs-sandbox-helper', from: join(bundleDir, 'layerfs-sandbox-helper') }))
        expect(config.extraResources).toContainEqual(expect.objectContaining({ to: 'bundle/linux-x86_64/sandbox-image.tar', from: join(bundleDir, 'sandbox-image.tar') }))

        rm(join(bundleDir, 'sandbox-image.tar'))
        expect(() => createElectronBuilderConfig({
          DSH_DESKTOP_APP_ID: 'com.deepseek.harness',
          DSH_DESKTOP_UNSIGNED: '1',
          SCAFFOLD_LAYERFS_BIN_DIR: binDir,
          SCAFFOLD_LAYERFS_BUNDLE_DIR: bundleDir,
        }, 'linux', 'x64')).toThrow(/sandbox-image\.tar/u)
      })
    } finally {
      rm(bundleDir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32').each([0, 1])('passes Linux sandbox fallback flags only for a failed namespace probe (%i)', async (status) => {
    const { generateAppRunScript } = await import('app-builder-lib/out/targets/appimage/appImageUtil.js')
    const appDir = mkdtempSync(join(tmpdir(), 'dsh-apprun-'))
    try {
      const launcher = generateAppRunScript({ ExecutableName: 'deepseek-harness', DesktopFileName: 'deepseek-harness.desktop', ProductFilename: 'DeepSeek Harness', ProductName: 'DeepSeek Harness', ResourceName: 'deepseek-harness' })
      writeFileSync(join(appDir, 'AppRun'), launcher)
      writeFileSync(join(appDir, 'unshare'), `#!/bin/sh\nexit ${status}\n`, { mode: 0o755 })
      writeFileSync(join(appDir, 'deepseek-harness'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 })
      const output = execFileSync('bash', [join(appDir, 'AppRun'), 'dsh://open'], {
        env: { ...process.env, APPDIR: appDir, APPIMAGE_EXIT_AFTER_INSTALL: '' }, encoding: 'utf8',
      })
      expect(output.trim().split('\n')).toEqual(status === 0 ? ['dsh://open'] : ['--no-sandbox', 'dsh://open'])
    } finally {
      rmSync(appDir, { recursive: true, force: true })
    }
  })

  it.each(['stable', 'develop', 'nightly'])('embeds the production %s feed in the Linux AppImage', async (channel) => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    withLayerFsBins((binDir) => {
      const config = createElectronBuilderConfig({ DSH_DESKTOP_APP_ID: 'com.deepseek.dsh', SCAFFOLD_LAYERFS_BIN_DIR: binDir,
        DSH_DESKTOP_AUTO_UPDATE_ENV: 'production', DSH_DESKTOP_UPDATE_CHANNEL: channel,
        DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN: 'https://policy.example.com' }, 'linux', 'x64')
      expect(config).toMatchObject({ toolsets: { appimage: '1.0.3' }, appId: 'com.deepseek.dsh', extraMetadata: { dshDesktopUpdateChannel: channel },
        publish: [{ provider: 'generic', url: 'https://download.deepseek.com/dsh-desk/feeds/linux-x64/', channel }] })
    })
  })

  it.each(['win32', 'darwin'] as const)('rejects a missing production policy before signing on %s', async (platform) => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    expect(() => createElectronBuilderConfig({ DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_AUTO_UPDATE_ENV: 'production',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://test.example.com',
    }, platform, 'x64')).toThrow('DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN')
  })
  it.each(['win32', 'darwin'] as const)('preserves installer metadata and dependency ownership on %s', async (platform) => {
    execute.mockClear()
    write.mockClear()
    const binDir = mkdtempSync(join(tmpdir(), 'dsh-layerfs-bins-'))
    writeFileSync(join(binDir, 'layerfs'), 'layerfs')
    writeFileSync(join(binDir, 'layerfs-daemon'), 'layerfs-daemon')
    const env = {
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      ...(platform === 'darwin' ? { SCAFFOLD_LAYERFS_BIN_DIR: binDir } : {}),
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_TARGET_PLATFORM: platform,
      DSH_DESKTOP_TARGET_ARCH: 'x64',
      DSH_DESKTOP_UNSIGNED: platform === 'win32' ? '1' : '0',
      DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'Example Company (TEAMID1234)',
      DSH_DESKTOP_MACOS_TEAM_ID: 'TEAMID1234',
      APPLE_KEYCHAIN_PROFILE: 'installer-test',
      DOWNLOAD_TEST_ORIGIN: 'https://desktop-updates.example.com', DOWNLOAD_TEST_RELEASE_ID: '0123456789abcdef0123456789abcdef',
    }
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    try {
      const { createElectronBuilderConfig } = await import('../electron-builder.config.mjs')
      const config = createElectronBuilderConfig(env, platform, 'x64')
      expect(config).not.toHaveProperty('toolsets')
      const metadataPackager = new Packager({ projectDir: tmpdir() })
      const metadata: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
      Object.defineProperties(metadataPackager, {
        config: { value: config },
        metadata: { value: metadata },
      })
      const appInfo = new AppInfo(metadataPackager, undefined)
      expect(appInfo.companyName).toBe('Hangzhou DeepSeek Artificial Intelligence Co., Ltd.')
      expect(config.productName).toBe(platform === 'darwin' ? 'TwinsEarth Harness' : 'DeepSeek Harness')
      expect(appInfo.copyright).toBe(`Copyright © ${new Date().getFullYear()} ${platform === 'darwin' ? 'TwinsEarth Harness' : 'DeepSeek Harness'}`)
      if (platform === 'win32') {
        expect(expandMacro(config.nsis.uninstallDisplayName, null, appInfo, {}, false)).toBe('TwinsEarth Harness')
        expect(config.nsis.installerLanguages).toEqual(readInstallerLocales().map(locale => locale.id))
      }
      const aboutIcon = config.extraResources.find(resource => resource.to === 'icon.png')
      expect(aboutIcon).toBeDefined()
      expect(readFileSync(aboutIcon!.from)).toEqual(readFileSync(new URL('../resources/icon-windows.png', import.meta.url)))
      // Only the Windows package carries the tray bitmaps; macOS keeps the Dock.
      const trayIcon = config.extraResources.find(resource => resource.to === 'tray.ico')
      if (platform === 'win32') {
        expect(readFileSync(trayIcon!.from)).toEqual(readFileSync(new URL('../resources/tray-windows.ico', import.meta.url)))
      } else {
        expect(trayIcon).toBeUndefined()
      }
      const packager = new Packager({ projectDir: tmpdir() })
      // A foreign source-build target avoids rebuilding modules; the real dependency ownership decision still runs.
      Object.defineProperties(packager, {
        config: { value: { beforeBuild: config.beforeBuild, buildDependenciesFromSource: true } },
        framework: { value: { isNpmRebuildRequired: true, version: '42.0.0' } },
        appInfo: { value: { type: 'module' } },
      })
      vi.spyOn(packager, 'getWorkspaceRoot').mockResolvedValue(tmpdir())
      await packager.installAppDependencies(process.platform === 'win32' ? Platform.LINUX : Platform.WINDOWS, Arch.x64)
      expect(packager.areNodeModulesHandledExternally).toBe(false)
      expect(execute).toHaveBeenCalledTimes(platform === 'win32' ? 2 : 0)
      expect(write).toHaveBeenCalledTimes(platform === 'win32' ? 1 : 0)
      if (platform === 'win32') {
        expect(JSON.stringify(execute.mock.calls)).toContain('build-launcher.ps1')
        expect(JSON.stringify(execute.mock.calls)).toContain('prepare-windows-installer.ps1')
        expect(write).toHaveBeenCalledWith(expect.stringMatching(/installer-ui[\\/]strings\.nsh$/u),
          expect.stringContaining('LangString INSTALLER_INSTALL ${LANG_JAPANESE}'), 'utf8')
      }
    } finally {
      rmSync(binDir, { recursive: true, force: true })
      vi.unstubAllEnvs()
      vi.restoreAllMocks()
    }
  })

  it('names unsigned Windows artifacts so they cannot pass for release builds', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_TARGET_PLATFORM: 'win32',
      DSH_DESKTOP_TARGET_ARCH: 'x64',
      DSH_DESKTOP_UNSIGNED: '1',
    }, 'win32', 'x64')
    expect(config.artifactName).toBe('TwinsEarth-Harness-${version}-${os}-${arch}-unsigned.${ext}')
  })

  it('packages every preload entry point the shell loads', async () => {
    const { readdirSync, readFileSync } = await import('node:fs')
    const sourceDirectory = new URL('../src/', import.meta.url)
    const referenced = new Set<string>()
    for (const entry of readdirSync(sourceDirectory, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      for (const match of readFileSync(new URL(entry.name, sourceDirectory), 'utf8').matchAll(/preload-[a-z-]+\.cjs/gu)) referenced.add(match[0])
    }
    expect(referenced.size).toBeGreaterThan(0)
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = withLayerFsBins(binDir => createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      SCAFFOLD_LAYERFS_BIN_DIR: binDir,
      DSH_DESKTOP_AUTO_UPDATE_ENV: 'production',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://harness-test.deepseek.com',
      DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'Example Company (TEAMID1234)',
      DSH_DESKTOP_MACOS_TEAM_ID: 'TEAMID1234',
      APPLE_KEYCHAIN_PROFILE: 'installer-test',
    }, 'darwin', 'arm64'))
    const packaged = new Set(config.files.filter((entry): entry is string => typeof entry === 'string'))
    for (const name of referenced) expect(packaged.has(`lib/${name}`)).toBe(true)
  })
})
