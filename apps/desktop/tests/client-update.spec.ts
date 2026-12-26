import { afterEach, expect, it, vi } from 'vitest'

const electronMock = vi.hoisted(() => ({
  app: { getVersion: () => '3.2.5', getPath: () => '/tmp/scaffolding-client-update-test' },
  dialog: { showMessageBox: vi.fn() },
  net: { fetch: vi.fn() },
  shell: { openPath: vi.fn(), showItemInFolder: vi.fn() },
}))
vi.mock('electron', () => electronMock)

const { downloadClientUpdate, parseReleases } = await import('../src/client-update.ts')

afterEach(() => { vi.resetAllMocks() })

function macAsset(version: string, platformName = 'mac-arm64') {
  const name = `TwinsEarth-Harness-${version}-${platformName}-unsigned.dmg`
  return {
    name,
    size: 123,
    digest: `sha256:${'a'.repeat(64)}`,
    browser_download_url: `https://github.com/TwinsEarth/Scaffolding/releases/download/v${version}/${name}`,
  }
}

function release(tag: string, assets: readonly unknown[], extra: Record<string, unknown> = {}) {
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    published_at: '2026-12-26T00:00:00Z',
    assets,
    ...extra,
  }
}

it('never exposes prerelease builds in the macOS client update list', () => {
  const parsed = parseReleases([
    release('v3.2.5', [macAsset('3.2.5')]),
    release('v3.3.0-beta', [macAsset('3.3.0-beta')], { prerelease: true }),
    release('v3.3.0-beta', [macAsset('3.3.0-beta')]),
    release('v3.4.0-rc.1', [macAsset('3.4.0-rc.1')]),
    release('v3.5.0', [macAsset('3.5.0')], { draft: true }),
    release('nightly-20261226', [macAsset('nightly-20261226')]),
  ], 'darwin', 'arm64')
  expect(parsed.map(item => item.version)).toEqual(['3.2.5'])
  expect(parsed[0]?.prerelease).toBe(false)
})

it('ignores beta-named assets that are not the stable update artifact naming', () => {
  const betaOnlyAsset = {
    ...macAsset('3.3.0-beta', 'beta-macOS-arm64'),
    name: 'TwinsEarth-Harness-3.3.0-beta-macOS-arm64-unsigned.dmg',
    browser_download_url: 'https://github.com/TwinsEarth/Scaffolding/releases/download/v3.3.0-beta/TwinsEarth-Harness-3.3.0-beta-macOS-arm64-unsigned.dmg',
  }
  const parsed = parseReleases([release('v3.3.0', [betaOnlyAsset])], 'darwin', 'arm64')
  expect(parsed).toEqual([])
})

it('rejects a prerelease download request even if a stale version reaches the main process', async () => {
  electronMock.net.fetch.mockResolvedValueOnce({ ok: true, json: async () => [release('v3.3.0-beta', [macAsset('3.3.0-beta')], { prerelease: true })] })
  await expect(downloadClientUpdate('3.3.0-beta', () => {})).rejects.toThrow(/no longer listed|prerelease/u)
})
