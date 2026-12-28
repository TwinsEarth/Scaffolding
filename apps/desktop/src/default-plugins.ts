/**
 * First-run seeding of the third-party bundles this Desktop build ships with.
 *
 * The packages are installed from the registry at their pinned exact versions
 * into the active profile, then enabled as bundle layers. Only missing packages are
 * installed: an existing profile keeps the versions its owner chose. A marker
 * records the attempt so a successful seed never runs again, while a failed one
 * is retried a bounded number of times on later launches.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { appendFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readProfileManifest, writeProfileBundles } from '@deepseek-ai/dsh-app-boot'
import { desktopNodeEnvironment } from './node-environment.ts'
import { FANG_PLUGIN_EXACT_VERSION, W2M_PLUGIN_EXACT_VERSION } from '@deepseek-ai/dsh-agentos-bundle'

/**
 * Third-party bundles a fresh Desktop profile carries (Decision 8): only the two
 * pinned bundles; timemachine / ai-prison / dsh-2xray / dsh-im / dshmarket are
 * never seeded by default.
 */
export const DEFAULT_PLUGIN_PACKAGES = [
  '@twinsearth/fang-dsh-plugin',
  '@twinsearth/w2m-dsh-plugin',
] as const

type DefaultPluginPackageName = (typeof DEFAULT_PLUGIN_PACKAGES)[number]

/** Exact versions seeded for DEFAULT_PLUGIN_PACKAGES (never dist-tags). */
const DEFAULT_PLUGIN_EXACT_VERSIONS: Readonly<Record<DefaultPluginPackageName, string>> = {
  '@twinsearth/fang-dsh-plugin': FANG_PLUGIN_EXACT_VERSION,
  '@twinsearth/w2m-dsh-plugin': W2M_PLUGIN_EXACT_VERSION,
}

const MARKER_FILE = '.scaffold-default-plugins.json'
const LOG_FILE = 'scaffold-default-plugins.log'
const NPM_CONFIG_FILE = 'scaffold-default-plugins.npmrc'
const PUBLIC_REGISTRY = 'https://registry.npmjs.org/'
const MAX_ATTEMPTS = 3
const INSTALL_TIMEOUT_MS = 180_000

interface SeedMarker {
  readonly schemaVersion: 1
  readonly complete: boolean
  readonly attempts: number
  readonly packages?: Record<string, string>
  readonly failed?: readonly string[]
  readonly updatedAt: string
}

/** Inputs the Desktop shell owns for one seed attempt. */
export interface SeedDefaultPluginsOptions {
  readonly profileDir: string
  readonly node: string
  readonly nodeBin: string
  readonly pnpm: string
  readonly environment: NodeJS.ProcessEnv
}

function readMarker(path: string): SeedMarker | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as SeedMarker
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- seed markers are read from disk and validated at runtime.
    return value.schemaVersion === 1 ? value : undefined
  } catch {
    return undefined
  }
}

function installedVersion(profileDir: string, name: string): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'node_modules', name, 'package.json'), 'utf8')) as {
      version?: unknown
      dsh?: { bundle?: { patch?: unknown } }
    }
    return typeof manifest.version === 'string' ? manifest.version : undefined
  } catch {
    return undefined
  }
}

function declaresBundle(profileDir: string, name: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'node_modules', name, 'package.json'), 'utf8')) as {
      dsh?: { bundle?: { patch?: unknown } }
    }
    return typeof manifest.dsh?.bundle?.patch === 'string'
  } catch {
    return false
  }
}

function packageManagerEnvironment(options: SeedDefaultPluginsOptions): NodeJS.ProcessEnv {
  const environment = { ...options.environment }
  for (const key of Object.keys(environment)) {
    if (/^npm_config_|^(?:NODE_AUTH_TOKEN|NPM_TOKEN|NPM_AUTH_TOKEN)$/i.test(key)) Reflect.deleteProperty(environment, key)
  }
  const config = join(options.profileDir, NPM_CONFIG_FILE)
  environment.NPM_CONFIG_USERCONFIG = config
  environment.NPM_CONFIG_GLOBALCONFIG = config
  environment.NPM_CONFIG_REGISTRY = PUBLIC_REGISTRY
  return desktopNodeEnvironment(options.node, options.nodeBin, environment)
}

function runPnpm(options: SeedDefaultPluginsOptions, specs: readonly string[]): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(options.node, [options.pnpm, 'add', '--save-exact', ...specs], {
      cwd: options.profileDir,
      env: packageManagerEnvironment(options),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let output = ''
    const collect = (chunk: Buffer): void => {
      output = (output + chunk.toString('utf8')).slice(-16_384)
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    const timer = setTimeout(() => { child.kill('SIGTERM') }, INSTALL_TIMEOUT_MS)
    timer.unref()
    child.once('error', (error) => {
      clearTimeout(timer)
      resolve({ code: -1, output: `${output}\n${String(error)}` })
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ code, output })
    })
  })
}

/**
 * Install the shipped third-party bundles into a profile that does not have them yet.
 * Failures are recorded and never interrupt application startup.
 * @param options - profile location and the bundled Node/pnpm launchers.
 * @returns Resolves after the attempt and marker write, whether or not it succeeded.
 */
export async function seedDefaultPlugins(options: SeedDefaultPluginsOptions): Promise<void> {
  const { profileDir } = options
  if (!existsSync(join(profileDir, 'package.json'))) return
  const markerPath = join(profileDir, MARKER_FILE)
  const marker = readMarker(markerPath)
  if (marker?.complete === true) return
  if (marker !== undefined && marker.attempts >= MAX_ATTEMPTS) return

  mkdirSync(profileDir, { recursive: true })
  await writeFile(join(profileDir, NPM_CONFIG_FILE),
    `registry=${PUBLIC_REGISTRY}\n@twinsearth:registry=${PUBLIC_REGISTRY}\naudit=false\nfund=false\n`,
    { mode: 0o600 })
  const logPath = join(profileDir, LOG_FILE)
  const log = async (message: string): Promise<void> => {
    try { await appendFile(logPath, `[${new Date().toISOString()}] ${message}\n`, 'utf8') } catch (_error) { /* diagnostics only */ }
  }

  const manifest = readProfileManifest('dsh desktop', profileDir)
  const declared = new Set(Object.keys(manifest.dependencies ?? {}))
  const missing = DEFAULT_PLUGIN_PACKAGES.filter(name => !declared.has(name))

  let failure: readonly string[] = []
  if (missing.length > 0) {
    const specs = missing.map(name => `${name}@${DEFAULT_PLUGIN_EXACT_VERSIONS[name]}`)
    await log(`installing ${specs.join(', ')}`)
    const result = await runPnpm(options, specs)
    await log(`pnpm add exit=${String(result.code)}\n${result.output.slice(-4000)}`)
    const after = readProfileManifest('dsh desktop', profileDir)
    const installed = new Set(Object.keys(after.dependencies ?? {}))
    failure = missing.filter(name => !installed.has(name))
  }

  // Enable every seeded bundle the profile now depends on and that declares one.
  const current = readProfileManifest('dsh desktop', profileDir)
  const bundles = [...current.dsh?.profile?.bundles ?? []]
  for (const name of DEFAULT_PLUGIN_PACKAGES) {
    if (!Object.hasOwn(current.dependencies ?? {}, name)) continue
    if (!declaresBundle(profileDir, name)) continue
    if (!bundles.includes(name)) bundles.push(name)
  }
  if (bundles.join('\n') !== (current.dsh?.profile?.bundles ?? []).join('\n')) {
    writeProfileBundles(profileDir, current, bundles)
    await log(`enabled bundles: ${bundles.join(', ')}`)
  }

  const versions: Record<string, string> = {}
  for (const name of DEFAULT_PLUGIN_PACKAGES) {
    const version = installedVersion(profileDir, name)
    if (version !== undefined) versions[name] = version
  }
  const next: SeedMarker = {
    schemaVersion: 1,
    complete: failure.length === 0 && Object.keys(versions).length === DEFAULT_PLUGIN_PACKAGES.length,
    attempts: (marker?.attempts ?? 0) + 1,
    packages: versions,
    ...(failure.length === 0 ? {} : { failed: failure }),
    updatedAt: new Date().toISOString(),
  }
  await writeFile(markerPath, `${JSON.stringify(next, undefined, 2)}\n`, { mode: 0o600 })
}
