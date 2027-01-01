import { afterEach, expect, it, vi } from 'vitest'

const electronMock = vi.hoisted(() => ({
  app: { getVersion: () => '3.2.5', getPath: () => '/tmp/scaffolding-client-update-test' },
  dialog: { showMessageBox: vi.fn() },
  net: { fetch: vi.fn() },
  shell: { openPath: vi.fn(), showItemInFolder: vi.fn() },
}))
vi.mock('electron', () => electronMock)

async function loadModule() {
  vi.resetModules()
  return await import('../src/client-update.ts')
}

afterEach(() => {
  vi.useRealTimers()
  vi.resetAllMocks()
})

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

function response(body: unknown) {
  return { ok: true, json: async () => body }
}

const feed = [
  release('v3.2.5', [macAsset('3.2.5')]),
  release('v3.2.7', [macAsset('3.2.7')]),
  release('v3.3.2-beta', [macAsset('3.3.2', 'beta-macOS-arm64')], { prerelease: true }),
  release('v3.3.3-beta', [macAsset('3.3.3', 'beta-macOS-arm64')], { prerelease: true }),
  release('v3.9.0', [macAsset('3.9.0')], { draft: true }),
  release('nightly-20261226', [macAsset('nightly-20261226')]),
]

it('parses stable and Beta releases, skipping drafts and non-semver tags', async () => {
  const { parseReleases } = await loadModule()
  const parsed = parseReleases(feed, 'darwin', 'arm64')
  expect(parsed.map(item => item.version)).toEqual(['3.3.3-beta', '3.3.2-beta', '3.2.7', '3.2.5'])
  expect(parsed.map(item => item.prerelease)).toEqual([true, true, false, false])
})

it('accepts the Beta macOS asset naming used by prerelease installers', async () => {
  const { parseReleases } = await loadModule()
  const parsed = parseReleases([
    release('v3.3.3-beta', [macAsset('3.3.3', 'beta-macOS-arm64')], { prerelease: true }),
  ], 'darwin', 'arm64')
  expect(parsed).toHaveLength(1)
  expect(parsed[0]?.asset.name).toBe('TwinsEarth-Harness-3.3.3-beta-macOS-arm64-unsigned.dmg')
  expect(parsed[0]?.prerelease).toBe(true)
})

it('splits releases by update channel: 正式版 lists stable, 开发版 lists Beta, nightly lists both', async () => {
  const { channelReleases, parseReleases } = await loadModule()
  const all = parseReleases(feed, 'darwin', 'arm64')
  expect(channelReleases(all, 'stable').map(item => item.version)).toEqual(['3.2.7', '3.2.5'])
  expect(channelReleases(all, 'develop').map(item => item.version)).toEqual(['3.3.3-beta', '3.3.2-beta'])
  expect(channelReleases(all, 'nightly').map(item => item.version)).toEqual(['3.3.3-beta', '3.3.2-beta', '3.2.7', '3.2.5'])
})

function namedAsset(version: string, name: string) {
  return {
    name,
    size: 123,
    digest: `sha256:${'a'.repeat(64)}`,
    browser_download_url: `https://github.com/TwinsEarth/Scaffolding/releases/download/v${version}/${name}`,
  }
}

function hostAsset(version: string, beta = false) {
  if (process.platform === 'linux') return namedAsset(version, `TwinsEarth-Harness-${version}-linux-x86_64.AppImage`)
  if (process.platform === 'win32') return namedAsset(version, `TwinsEarth-Harness-${version}-win-x64-unsigned.exe`)
  return macAsset(version, beta ? 'beta-macOS-arm64' : 'mac-arm64')
}

const hostFeed = [
  release('v3.2.5', [hostAsset('3.2.5')]),
  release('v3.2.7', [hostAsset('3.2.7')]),
  release('v3.3.2-beta', [hostAsset('3.3.2', true)], { prerelease: true }),
  release('v3.3.3-beta', [hostAsset('3.3.3', true)], { prerelease: true }),
]

it('returns channel-scoped snapshots with the selected channel recorded', async () => {
  electronMock.net.fetch.mockResolvedValue(response(hostFeed))
  const { listClientUpdates } = await loadModule()
  const develop = await listClientUpdates('develop')
  expect(develop.channel).toBe('develop')
  expect(develop.releases.map(item => item.version)).toEqual(process.platform === 'win32' ? [] : ['3.3.3-beta', '3.3.2-beta'])
  const stable = await listClientUpdates('stable')
  expect(stable.channel).toBe('stable')
  expect(stable.latest?.version).toBe('3.2.7')
  expect(stable.releases.map(item => item.version)).toEqual(['3.2.7', '3.2.5'])
})

it('retries transient GitHub API failures before reporting an error', async () => {
  vi.useFakeTimers()
  const failing = vi.fn().mockRejectedValue(new Error('TLS reset'))
  electronMock.net.fetch.mockImplementationOnce(failing).mockImplementationOnce(failing).mockResolvedValueOnce(response(hostFeed))
  const { listClientUpdates } = await loadModule()
  const pending = listClientUpdates('stable')
  await vi.advanceTimersByTimeAsync(2_000)
  const snapshot = await pending
  expect(electronMock.net.fetch).toHaveBeenCalledTimes(3)
  expect(snapshot.latest?.version).toBe('3.2.7')
})

it('falls back to the last cached list when GitHub stays unreachable', async () => {
  vi.useFakeTimers()
  electronMock.net.fetch.mockResolvedValueOnce(response(hostFeed))
  const { listClientUpdates } = await loadModule()
  const first = await listClientUpdates('stable')
  await vi.advanceTimersByTimeAsync(6 * 60 * 1000)
  electronMock.net.fetch.mockRejectedValue(new Error('TLS reset'))
  const pending = listClientUpdates('stable')
  await vi.advanceTimersByTimeAsync(2_000)
  const second = await pending
  expect(second).toEqual(first)
  expect(electronMock.net.fetch).toHaveBeenCalledTimes(4)
})

it('rejects a Beta download request on the 正式版 channel and keeps Beta downloads on 开发版', async () => {
  electronMock.net.fetch.mockResolvedValue(response(hostFeed))
  const { downloadClientUpdate, listClientUpdates } = await loadModule()
  await expect(downloadClientUpdate('3.3.3-beta', () => {}, 'stable')).rejects.toThrow(/no longer listed|prerelease/u)
  const develop = await listClientUpdates('develop')
  if (process.platform === 'win32') {
    expect(develop.releases.some(item => item.prerelease)).toBe(false)
  } else {
    expect(develop.releases.some(item => item.version === '3.3.3-beta')).toBe(true)
    expect(develop.releases.some(item => item.prerelease)).toBe(true)
  }
})

it('selects Linux AppImage and signed or unsigned macOS DMG assets and maps Linux platform key', async () => {
  const { parseReleases, resolveUpdatePlatformKey } = await loadModule()
  const assets = [
    namedAsset('3.5.0', 'TwinsEarth-Harness-3.5.0-linux-x86_64-unsigned.AppImage'),
    namedAsset('3.5.0', 'TwinsEarth-Harness-3.5.0-linux-x86_64.AppImage'),
    namedAsset('3.5.0', 'TwinsEarth-Harness-3.5.0-macOS-arm64.dmg'),
    namedAsset('3.5.0', 'TwinsEarth-Harness-3.5.0-mac-arm64.dmg'),
    namedAsset('3.5.0', 'TwinsEarth-Harness-3.5.0-mac-arm64-unsigned.dmg'),
  ]
  const linux = parseReleases([release('v3.5.0', assets)], 'linux', 'x64')
  expect(linux[0]?.asset.name).toBe('TwinsEarth-Harness-3.5.0-linux-x86_64-unsigned.AppImage')
  expect(parseReleases([release('v3.5.0', [namedAsset('3.5.0', 'TwinsEarth-Harness-3.5.0-linux-x86_64.AppImage')])], 'linux', 'x64'))
    .toHaveLength(1)
  expect(parseReleases([release('v3.5.0', [namedAsset('3.5.0', 'TwinsEarth-Harness-3.5.0-linux-x86_64.AppImage')])], 'linux', 'arm64')).toHaveLength(0)
  const mac = parseReleases([release('v3.5.0', assets)], 'darwin', 'arm64')
  expect(mac[0]?.asset.name).toMatch(/\.dmg$/u)
  expect(resolveUpdatePlatformKey('linux', 'x64')).toBe('linux-x64')
  expect(resolveUpdatePlatformKey('darwin', 'arm64')).toBe('mac-arm64')
  expect(() => resolveUpdatePlatformKey('linux', 'arm64')).toThrow(/unsupported platform/u)
})

it('never exposes Windows Beta prereleases in any Windows update channel while keeping Windows stable', async () => {
  const { channelReleases, parseReleases } = await loadModule()
  const winFeed = [
    release('v3.2.7', [namedAsset('3.2.7', 'TwinsEarth-Harness-3.2.7-win-x64-unsigned.exe')]),
    release('v3.5.0-beta', [namedAsset('3.5.0-beta', 'TwinsEarth-Harness-3.5.0-beta-win-x64-unsigned.exe')], { prerelease: true }),
  ]
  const parsed = parseReleases(winFeed, 'win32', 'x64')
  expect(parsed.map(item => item.version)).toEqual(['3.2.7'])
  for (const channel of ['stable', 'develop', 'nightly'] as const) {
    expect(channelReleases(parsed, channel).every(item => !item.prerelease)).toBe(true)
  }
})
