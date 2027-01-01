/** Signed-out client installer discovery and one-click download from public GitHub Releases. */

import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { app, dialog, net, shell } from 'electron'
import { compareClientVersions, parseClientVersion } from './client-version.ts'
import { installerProcessName, WINDOWS_HANDOFF_SCRIPT, windowsHandoffArgs } from './install-handoff.ts'

const RELEASES_URL = 'https://api.github.com/repos/TwinsEarth/Scaffolding/releases?per_page=30'
const RELEASE_HOST = 'github.com'
const RELEASE_PATH = '/TwinsEarth/Scaffolding/releases/download/'
const RELAY_BASE_URL = 'https://fleet.geefish.cn/Scaffolding-relay'
const RELAY_PATH = '/Scaffolding-relay/'
const CACHE_TTL_MS = 5 * 60 * 1000
const BLOCKED_AFTER_MS = 60 * 1000
const SLOW_AFTER_MS = 10 * 60 * 1000
const FAILURE_WINDOW_MS = 10 * 60 * 1000
const MAX_ATTEMPTS = 3
const RELAY_POLL_MS = 2000
const DAILY_LIMIT = 3

/** Update channel the release list follows: stable builds in `stable`, Beta builds in `develop`. */
export type ClientUpdateChannel = 'stable' | 'develop' | 'nightly'

/** One installer attached to a public release and usable on this host. */
export interface ClientReleaseAsset {
  readonly name: string
  readonly url: string
  readonly size: number
  readonly digest?: string
}

/** One public release with the installer selected for this platform and architecture. */
export interface ClientReleaseView {
  readonly version: string
  readonly publishedAt: string
  readonly prerelease: boolean
  readonly asset: ClientReleaseAsset
}

/** Everything the settings row needs for one render without further IPC. */
export interface ClientUpdateSnapshot {
  readonly currentVersion: string
  readonly platform: NodeJS.Platform
  readonly arch: string
  readonly channel: ClientUpdateChannel
  readonly latest?: ClientReleaseView
  readonly releases: readonly ClientReleaseView[]
}

/** Download progress emitted to every product window. */
export interface ClientUpdateProgress {
  readonly phase: 'downloading' | 'queued' | 'opening' | 'error'
  readonly version: string
  readonly percent?: number
  readonly message?: string
  readonly source?: 'github' | 'relay'
  readonly queuePosition?: number
  readonly queueTotal?: number
}

interface GithubAsset {
  readonly name?: unknown
  readonly size?: unknown
  readonly digest?: unknown
  readonly browser_download_url?: unknown
}

interface GithubRelease {
  readonly tag_name?: unknown
  readonly draft?: unknown
  readonly prerelease?: unknown
  readonly published_at?: unknown
  readonly created_at?: unknown
  readonly assets?: unknown
}

type RelayPayload = Record<string, unknown>

interface DownloadJob {
  readonly github: AbortController
  cancelled: boolean
  relay?: AbortController
  relayTicket?: string
  relayPromise?: Promise<void>
  relayStarted: boolean
}

const cache = new Map<ClientUpdateChannel, { readonly at: number; readonly value: ClientUpdateSnapshot }>()
let activeJob: DownloadJob | undefined

/** @returns Positive when `left` is newer than `right`, zero when equal, negative when older. */
export function compareVersions(left: string, right: string): number {
  return compareClientVersions(left, right)
}

function isAllowedAssetUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname === RELEASE_HOST && url.pathname.startsWith(RELEASE_PATH)
  } catch {
    return false
  }
}

function isAllowedRelayUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname === 'fleet.geefish.cn' && url.pathname.startsWith(RELAY_PATH)
  } catch {
    return false
  }
}

function isSha256Digest(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/iu.test(value)
}

function integer(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(file), hash)
  return `sha256:${hash.digest('hex')}`
}

function selectAsset(release: GithubRelease, platform: NodeJS.Platform, arch: string): ClientReleaseAsset | undefined {
  let pattern: RegExp | undefined
  if (platform === 'win32') pattern = /-win-x64-unsigned\.exe$/iu
  // Artifact suffix follows electron-builder output.suffix: '', '-unsigned' or '-unnotarized'.
  else if (platform === 'darwin' && arch === 'arm64') pattern = /-mac(?:OS)?-arm64(?:-unsigned|-unnotarized)?\.dmg$/iu
  else if (platform === 'linux' && arch === 'x64') pattern = /-linux-x86_64(?:-unsigned|-unnotarized)?\.AppImage$/iu
  if (pattern === undefined || !Array.isArray(release.assets)) return undefined
  for (const candidate of release.assets as GithubAsset[]) {
    if (typeof candidate.name !== 'string' || !pattern.test(candidate.name)) continue
    if (typeof candidate.browser_download_url !== 'string' || !isAllowedAssetUrl(candidate.browser_download_url)) continue
    const size = typeof candidate.size === 'number' && Number.isSafeInteger(candidate.size) ? candidate.size : 0
    const digest = isSha256Digest(candidate.digest) ? candidate.digest : undefined
    return { name: candidate.name, url: candidate.browser_download_url, size, ...(digest === undefined ? {} : { digest }) }
  }
  return undefined
}

/** Parse the public release feed: stable and prerelease (Beta) releases are classified, drafts and non-version tags skipped. */
export function parseReleases(payload: unknown, platform: NodeJS.Platform, arch: string): ClientReleaseView[] {
  if (!Array.isArray(payload)) throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error('client update: release list is not an array')
  const releases: ClientReleaseView[] = []
  for (const raw of payload as GithubRelease[]) {
    if (raw.draft === true || typeof raw.tag_name !== 'string') continue
    const version = raw.tag_name.replace(/^v/u, '')
    const parsed = parseClientVersion(version)
    if (parsed === undefined) continue
    const prerelease = raw.prerelease === true || parsed.prerelease.length > 0
    // Current release policy ships Beta builds only for macOS and Linux; Windows sees formal releases only.
    if (platform === 'win32' && prerelease) continue
    const asset = selectAsset(raw, platform, arch)
    if (asset === undefined) continue
    const published = typeof raw.published_at === 'string' ? raw.published_at : raw.created_at
    releases.push({
      version,
      publishedAt: typeof published === 'string' ? published : new Date(0).toISOString(),
      prerelease,
      asset,
    })
  }
  return releases.sort((left, right) => compareClientVersions(right.version, left.version))
}

/**
 * Releases belonging to one update channel: `stable` lists only formal releases,
 * `develop` lists Beta prereleases, and the unlocked `nightly` channel lists both.
 */
export function channelReleases(releases: readonly ClientReleaseView[], channel: ClientUpdateChannel): ClientReleaseView[] {
  if (channel === 'stable') return releases.filter(release => !release.prerelease)
  if (channel === 'develop') return releases.filter(release => release.prerelease)
  return [...releases]
}

/**
 * Read public releases without credentials; the result is cached briefly per channel so opening
 * Settings repeatedly does not exhaust the unauthenticated GitHub quota.
 */
export async function listClientUpdates(channel: ClientUpdateChannel = 'stable'): Promise<ClientUpdateSnapshot> {
  const now = Date.now()
  const cached = cache.get(channel)
  if (cached !== undefined && now - cached.at < CACHE_TTL_MS) return cached.value
  let payload: unknown
  let failure: unknown
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await net.fetch(RELEASES_URL, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'scaffolding-client-update' },
      })
      if (!response.ok) throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error(`client update: release request failed with HTTP ${String(response.status)}`)
      payload = await response.json()
      failure = undefined
      break
    } catch (error) {
      failure = error
      if (attempt < 3) await new Promise((resolve) => { setTimeout(resolve, 400 * attempt) })
    }
  }
  if (failure !== undefined) {
    // The GitHub API occasionally drops TLS from mainland networks: an expired but verified list is better than an error row.
    if (cached !== undefined) return cached.value
    if (failure instanceof Error) throw failure
    throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error('client update: release request failed')
  }
  const releases = channelReleases(parseReleases(payload, process.platform, process.arch), channel)
  const value: ClientUpdateSnapshot = {
    currentVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    channel,
    ...(releases.length === 0 ? {} : { latest: releases[0] }),
    releases,
  }
  cache.set(channel, { at: now, value })
  return value
}

function abortError(): Error {
  const error = /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error('client update: aborted')
  error.name = 'AbortError'
  return error
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError())
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function readRelayPayload(response: Response): Promise<RelayPayload> {
  try {
    const value: unknown = await response.json()
    return value !== null && typeof value === 'object' ? value as RelayPayload : {}
  } catch {
    return {}
  }
}

async function getClientId(): Promise<string> {
  const file = join(app.getPath('userData'), 'scaffolding-client-id')
  let existing
  try { existing = (await readFile(file, 'utf8')).trim() } catch (_missingClientId) { /* First run, or the file was removed. */ }
  if (existing !== undefined && /^[A-Za-z0-9-]{8,64}$/u.test(existing)) return existing
  const value = randomUUID()
  await writeFile(file, value, { mode: 0o600 })
  return value
}

/**
 * Update-feed platform key matching publisher and relay target identifiers.
 * @param platform - Node platform identifier.
 * @param arch - Node architecture identifier.
 * @returns The canonical update target key (`win-x64`, `mac-arm64` or `linux-x64`).
 */
export function resolveUpdatePlatformKey(platform: NodeJS.Platform, arch: string): 'win-x64' | 'mac-arm64' | 'linux-x64' {
  if (platform === 'win32') return 'win-x64'
  if (platform === 'darwin' && arch === 'arm64') return 'mac-arm64'
  if (platform === 'linux' && arch === 'x64') return 'linux-x64'
  throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error('client update: unsupported platform')
}

function platformKey(): 'win-x64' | 'mac-arm64' | 'linux-x64' {
  return resolveUpdatePlatformKey(process.platform, process.arch)
}

async function showFallbackDialog(reason: 'blocked' | 'slow' | 'failures'): Promise<boolean> {
  const message = reason === 'blocked'
    ? '目前网络被墙，是否切换腾讯云备用服务器下载更新。'
    : '目前网络不佳，是否切换腾讯云备用服务器下载更新。'
  const result = await dialog.showMessageBox({
    type: 'warning',
    title: '脚手架+ 自动更新',
    message,
    buttons: ['确认', '取消'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  })
  return result.response === 0
}

/** Persistent installer directory; unlike %TEMP%, it survives until the user installs. */
function updateDirectory(): string {
  return join(app.getPath('userData'), 'scaffolding-client-updates')
}

/** A previously verified download can be reused after the user chooses "稍后". */
async function installerReady(target: string, size: number, digest: string | undefined): Promise<boolean> {
  if (digest === undefined) return false
  try {
    const info = await stat(target)
    if (!info.isFile() || info.size <= 0 || (size > 0 && info.size !== size)) return false
    return (await sha256File(target)).toLowerCase() === digest.toLowerCase()
  } catch {
    return false
  }
}

/** Cached installer names owned by this updater (AppImage, unsigned/signed DMG, formal Windows exe). */
const CACHED_INSTALLER_NAME = new RegExp(
  String.raw`^TwinsEarth-Harness-.+-(?:mac(?:OS)?-arm64(?:-unsigned|-unnotarized)?|win-x64-unsigned|linux-x86_64(?:-unsigned|-unnotarized)?)\.(?:dmg|exe|AppImage)$`,
  'iu',
)

/** Remove interrupted downloads and cached installers that no longer match a listed release. */
async function pruneUpdateCache(directory: string, listedNames: ReadonlySet<string>): Promise<void> {
  let names: string[]
  try {
    names = await readdir(directory)
  } catch {
    return
  }
  for (const name of names) {
    const interrupted = name.endsWith('.part')
    const installer = CACHED_INSTALLER_NAME.test(name)
    if (!interrupted && !(installer && !listedNames.has(name))) continue
    await rm(join(directory, name), { force: true }).catch(() => {})
  }
}

/** Wait until the detached helper confirms it has started. */
async function waitForFile(target: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let info
    try { info = await stat(target) } catch (_markerMissing) { /* The helper has not written the marker yet. */ }
    if (info?.isFile()) return
    await new Promise((resolve) => { setTimeout(resolve, 100) })
  }
  throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error('安装交接脚本未能在超时前启动')
}

/**
 * Download the exact installer attached to a listed version and hand it to the OS.
 * The caller cannot supply a URL; every byte comes from the validated release cache.
 * GitHub is tried first; a small relay is offered if the connection is blocked,
 * slow, or fails three times within ten minutes.
 * @param version - Version the user saw in the settings row.
 * @param report - Progress sink for the renderer.
 * @param channel - Update channel the settings row listed `version` from.
 */
export async function downloadClientUpdate(
  version: string,
  report: (progress: ClientUpdateProgress) => void,
  channel: ClientUpdateChannel = 'stable',
): Promise<void> {
  if (activeJob !== undefined) throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error('client update: another download is already running')
  const snapshot = await listClientUpdates(channel)
  const release = snapshot.releases.find(candidate => candidate.version === version)
  if (release === undefined) throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error('client update: the requested version is no longer listed')
  // The stable channel never installs a prerelease, even if a stale renderer asks for one.
  if ((release.prerelease || parseClientVersion(version) === undefined) && channel === 'stable') throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error('client update: prerelease versions cannot be installed in the client')
  if (parseClientVersion(version) === undefined) throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error('client update: the requested version is not a release version')
  if (compareVersions(version, snapshot.currentVersion) <= 0) throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error('client update: the requested version is not newer')
  const directory = updateDirectory()
  await mkdir(directory, { recursive: true })
  await pruneUpdateCache(directory, new Set(snapshot.releases.map(item => item.asset.name)))
  const target = join(directory, release.asset.name)
  if (await installerReady(target, release.asset.size, release.asset.digest)) {
    await promptInstaller(target, version, report)
    return
  }
  await rm(target, { force: true })
  const job: DownloadJob = { github: new AbortController(), cancelled: false, relayStarted: false }
  activeJob = job
  const progress = { received: 0, total: release.asset.size }
  let blockedAsked = false
  let slowAsked = false
  let promptOpen = false
  let firstFailureAt = 0
  let keepTarget = false

  const startRelay = (): Promise<void> => {
    if (job.relayPromise !== undefined) return job.relayPromise
    if (job.cancelled) return Promise.reject(abortError())
    job.relayStarted = true
    job.github.abort()
    report({ phase: 'queued', version, source: 'relay', message: '正在连接腾讯云备用服务器…' })
    const promise = downloadFromRelay(release, version, job, report)
    job.relayPromise = promise
    return promise
  }

  const settleRelay = async (): Promise<boolean> => {
    const relay = job.relayPromise
    if (relay === undefined) return false
    await relay
    keepTarget = true
    return true
  }

  const askFallback = async (reason: 'blocked' | 'slow' | 'failures'): Promise<void> => {
    if (promptOpen || job.relayStarted || job.cancelled) return
    promptOpen = true
    try {
      const accepted = await showFallbackDialog(reason)
      if (accepted) await startRelay()
    } finally {
      promptOpen = false
    }
  }

  const blockedTimer = setTimeout(() => {
    if (progress.received === 0 && !blockedAsked && !job.cancelled) {
      blockedAsked = true
      void askFallback('blocked').catch(() => {})
    }
  }, BLOCKED_AFTER_MS)
  const slowTimer = setTimeout(() => {
    let ratio = 1
    if (progress.total > 0) ratio = progress.received / progress.total
    else if (progress.received === 0) ratio = 0
    if (ratio < 0.1 && !slowAsked && !job.cancelled) {
      slowAsked = true
      void askFallback('slow').catch(() => {})
    }
  }, SLOW_AFTER_MS)

  try {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (job.relayPromise !== undefined) {
        await job.relayPromise
        keepTarget = true
        return
      }
      progress.received = 0
      progress.total = release.asset.size
      try {
        await downloadFromGithub(release, version, target, job.github.signal, report, (received, total) => {
          progress.received = received
          progress.total = total > 0 ? total : release.asset.size
        })
        keepTarget = true
        await promptInstaller(target, version, report)
        return
      } catch (error) {
        if (await settleRelay()) return
        if (job.cancelled || isAbortError(error)) throw error
        if (firstFailureAt === 0) firstFailureAt = Date.now()
        if (attempt < MAX_ATTEMPTS) {
          await delay(1500, job.github.signal)
          continue
        }
        if (Date.now() - firstFailureAt <= FAILURE_WINDOW_MS) {
          await askFallback('failures')
          if (await settleRelay()) return
        }
        throw error
      }
    }
  } catch (error) {
    if (!job.cancelled && await settleRelay()) return
    throw error
  } finally {
    clearTimeout(blockedTimer)
    clearTimeout(slowTimer)
    if (!keepTarget) await rm(target, { force: true })
    if (activeJob === job) activeJob = undefined
  }
}

async function downloadFromGithub(
  release: ClientReleaseView,
  version: string,
  target: string,
  signal: AbortSignal,
  report: (progress: ClientUpdateProgress) => void,
  onProgress: (received: number, total: number) => void,
): Promise<void> {
  report({ phase: 'downloading', version, percent: 0, source: 'github' })
  const response = await net.fetch(release.asset.url, {
    headers: { 'User-Agent': 'scaffolding-client-update' },
    redirect: 'follow',
    signal,
  })
  if (!response.ok || response.body === null) {
    throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error(`client update: download failed with HTTP ${String(response.status)}`)
  }
  const total = release.asset.size > 0 ? release.asset.size : Number(response.headers.get('content-length') ?? 0)
  let received = 0
  let lastPercent = -1
  const body = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream)
  body.on('data', (chunk: Buffer) => {
    received += chunk.length
    onProgress(received, total)
    if (total <= 0) return
    const percent = Math.min(100, Math.floor(received * 100 / total))
    if (percent !== lastPercent) {
      lastPercent = percent
      report({ phase: 'downloading', version, percent, source: 'github' })
    }
  })
  const part = `${target}.github.part`
  await rm(part, { force: true })
  try {
    await pipeline(body, createWriteStream(part, { mode: 0o600 }))
  } catch (error) {
    await rm(part, { force: true })
    throw error
  }
  const written = await stat(part)
  if (release.asset.size > 0 && written.size !== release.asset.size) {
    await rm(part, { force: true })
    throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error('client update: downloaded installer size does not match the release asset')
  }
  if (release.asset.digest !== undefined) {
    const actualDigest = await sha256File(part)
    if (actualDigest.toLowerCase() !== release.asset.digest.toLowerCase()) {
      await rm(part, { force: true })
      throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error('client update: downloaded installer SHA-256 does not match the GitHub asset digest')
    }
  }
  await rename(part, target)
}

async function downloadFromRelay(
  release: ClientReleaseView,
  version: string,
  job: DownloadJob,
  report: (progress: ClientUpdateProgress) => void,
): Promise<void> {
  const relay = new AbortController()
  job.relay = relay
  const clientId = await getClientId()
  const createResponse = await net.fetch(`${RELAY_BASE_URL}/api/downloads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'scaffolding-client-update' },
    body: JSON.stringify({ version, platform: platformKey(), arch: process.arch, clientId }),
    signal: relay.signal,
  })
  let payload = await readRelayPayload(createResponse)
  if (createResponse.status === 429) {
    const used = integer(payload.used) ?? DAILY_LIMIT
    const limit = integer(payload.limit) ?? DAILY_LIMIT
    throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error(`每日下载次数已用完 ${used}/${limit} 次`)
  }
  if (!createResponse.ok) {
    throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error(text(payload.message) ?? `client update: relay request failed with HTTP ${String(createResponse.status)}`)
  }
  const ticketId = text(payload.id)
  if (ticketId === undefined) throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error('client update: relay did not return a ticket')
  job.relayTicket = ticketId

  while (true) {
    const state = text(payload.state)
    if (state === 'active' || state === 'downloading') break
    if (state === 'cancelled' || state === 'expired' || state === 'limit') {
      throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error(text(payload.message) ?? 'client update: relay ticket is no longer active')
    }
    const position = integer(payload.position)
    const total = integer(payload.total)
    report({
      phase: 'queued',
      version,
      source: 'relay',
      ...(position === undefined ? {} : { queuePosition: position }),
      ...(total === undefined ? {} : { queueTotal: total }),
      message: position === undefined ? '正在排队…' : `排队位置 ${String(position)}/${String(total ?? 0)} 人`,
    })
    await delay(RELAY_POLL_MS, relay.signal)
    const statusResponse = await net.fetch(`${RELAY_BASE_URL}/api/downloads/${encodeURIComponent(ticketId)}`, {
      headers: { 'User-Agent': 'scaffolding-client-update' },
      signal: relay.signal,
    })
    payload = await readRelayPayload(statusResponse)
    if (!statusResponse.ok) {
      throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error(text(payload.message) ?? `client update: relay status failed with HTTP ${String(statusResponse.status)}`)
    }
  }

  const fileUrl = text(payload.fileUrl)
  if (fileUrl === undefined || !isAllowedRelayUrl(fileUrl)) {
    throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error('client update: relay returned an invalid download URL')
  }
  if (text(payload.asset) !== release.asset.name) {
    throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error('client update: relay returned a different installer')
  }
  const expectedSize = integer(payload.size) ?? release.asset.size
  const expectedSha = text(payload.sha256)
  if (expectedSha === undefined || !/^[a-f0-9]{64}$/iu.test(expectedSha)) {
    throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error('client update: relay returned an invalid SHA-256')
  }

  const directory = updateDirectory()
  await mkdir(directory, { recursive: true })
  const target = join(directory, release.asset.name)
  await rm(target, { force: true })
  report({ phase: 'downloading', version, percent: 0, source: 'relay' })
  const response = await net.fetch(fileUrl, {
    headers: { 'User-Agent': 'scaffolding-client-update' },
    signal: relay.signal,
  })
  if (!response.ok || response.body === null) {
    throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error(`client update: relay download failed with HTTP ${String(response.status)}`)
  }
  const total = expectedSize > 0 ? expectedSize : Number(response.headers.get('content-length') ?? 0)
  let received = 0
  let lastPercent = -1
  const body = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream)
  body.on('data', (chunk: Buffer) => {
    received += chunk.length
    if (total <= 0) return
    const percent = Math.min(100, Math.floor(received * 100 / total))
    if (percent !== lastPercent) {
      lastPercent = percent
      report({ phase: 'downloading', version, percent, source: 'relay' })
    }
  })
  const part = `${target}.relay.part`
  await rm(part, { force: true })
  try {
    await pipeline(body, createWriteStream(part, { mode: 0o600 }))
  } catch (error) {
    await rm(part, { force: true })
    throw error
  }
  const written = await stat(part)
  if (expectedSize > 0 && written.size !== expectedSize) {
    await rm(part, { force: true })
    throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error('client update: relay installer size does not match')
  }
  const actualDigest = await sha256File(part)
  if (actualDigest.toLowerCase() !== `sha256:${expectedSha.toLowerCase()}`) {
    await rm(part, { force: true })
    throw /* plain-error: client update shows this message directly in the settings UI; the renderer has no HarnessError carrier. */ new Error('client update: relay installer SHA-256 does not match')
  }
  await rename(part, target)
  await promptInstaller(target, version, report)
}

async function promptInstaller(target: string, version: string, report: (progress: ClientUpdateProgress) => void): Promise<void> {
  report({ phase: 'opening', version, percent: 100 })
  const result = await dialog.showMessageBox({
    type: 'info',
    title: '脚手架+ 自动更新',
    message: `${version} 安装包已下载完成。`,
    detail: `安装包位置：\n${target}\n\n“立即安装”会先完全退出客户端，再启动安装程序，避免安装器检测到客户端仍在运行而中止。`,
    buttons: ['立即安装', '打开所在文件夹', '稍后'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  })
  if (result.response === 1) {
    shell.showItemInFolder(target)
    return
  }
  if (result.response !== 0) return
  if (process.platform !== 'win32') {
    // AppImage files are written with 0o600 and cannot be launched by the OS until executable.
    if (process.platform === 'linux' && target.endsWith('.AppImage')) await chmod(target, 0o755)
    const failure = await shell.openPath(target)
    if (failure !== '') await showInstallerFailure(target, failure)
    return
  }
  try {
    await launchInstallerAfterExit(target)
  } catch (error) {
    await showInstallerFailure(target, error instanceof Error ? error.message : String(error))
    return
  }
  // Let the IPC reply leave the main process before the windows disappear.
  setTimeout(() => { app.exit(0) }, 300)
}

/** Start a detached Windows helper that waits for this client to exit, then installs. */
async function launchInstallerAfterExit(target: string): Promise<void> {
  const directory = dirname(target)
  const script = join(directory, 'install-after-exit.ps1')
  const ready = join(directory, 'install-after-exit.ready')
  await rm(ready, { force: true })
  await writeFile(script, WINDOWS_HANDOFF_SCRIPT, 'utf8')
  const child = spawn('powershell.exe', windowsHandoffArgs(script, target, installerProcessName(process.execPath), ready), {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  })
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('spawn', () => { resolve() })
  })
  try {
    await waitForFile(ready, 10_000)
  } catch (error) {
    child.kill()
    throw error
  }
  child.unref()
}

/** Automatic launch failed: keep the client alive and expose the installer folder. */
async function showInstallerFailure(target: string, reason: string): Promise<void> {
  const result = await dialog.showMessageBox({
    type: 'error',
    title: '脚手架+ 自动更新',
    message: '无法自动启动安装程序。',
    detail: `原因：${reason}\n\n安装包位置：\n${target}\n\n可以打开所在文件夹后手动安装。`,
    buttons: ['打开所在文件夹', '关闭'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  })
  if (result.response === 0) shell.showItemInFolder(target)
}

/** Abort an in-flight GitHub or relay download and release a relay queue ticket. */
export async function cancelClientUpdate(): Promise<void> {
  const job = activeJob
  if (job === undefined) return
  job.cancelled = true
  job.github.abort()
  job.relay?.abort()
  const ticket = job.relayTicket
  if (ticket !== undefined) {
    delete job.relayTicket
    try {
      await net.fetch(`${RELAY_BASE_URL}/api/downloads/${encodeURIComponent(ticket)}/cancel`, {
        method: 'POST',
        headers: { 'User-Agent': 'scaffolding-client-update' },
      })
    } catch (_cancelRequestFailed) {
      // The server reaps abandoned tickets; cancellation is best effort.
    }
  }
}
