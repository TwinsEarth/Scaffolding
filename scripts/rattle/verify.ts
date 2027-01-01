/**
 * CLI for the deterministic Rattle quality gate (G0–G2) with G3 reported as
 * external benchmark evidence. Reads a JSON profile containing the real
 * toolchain configuration and proof request, writes a report and manifest,
 * and exits non-zero whenever the gate is red or cannot run.
 *
 * Usage:
 *   pnpm run rattle:verify -- --config scripts/rattle/profiles/pve-anolisa.example.json
 *   pnpm run rattle:verify -- --config /srv/scaffold-rattle/config/proof-request.json --out-dir artifacts/rattle
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  formatRattleGateSummary,
  parseRattleGateConfig,
  runRattleGate,
  writeRattleGateArtifacts,
} from '../../packages/comm/comm/src/library.ts'

const SCAFFOLD_ROOT = resolve(import.meta.dirname, '../..')
const USAGE = 'Usage: pnpm run rattle:verify -- --config <path> [--out-dir <dir>] [--report <file>] [--manifest <file>]\n'

/** CLI options parsed from argv. */
interface CliValues {
  config?: string
  report?: string
  manifest?: string
  'out-dir'?: string
  help?: boolean
}

/**
 * Read the Scaffold product version recorded in gate reports.
 * @returns Version string or `unknown` when the manifest cannot be read.
 */
function readScaffoldVersion(): string {
  const parsed: unknown = JSON.parse(readFileSync(join(SCAFFOLD_ROOT, 'package.json'), 'utf8'))
  if (typeof parsed === 'object' && parsed !== null) {
    const version = (parsed as { version?: unknown }).version
    if (typeof version === 'string') return version
  }
  return ''
}

function scaffoldVersion(): string {
  try {
    return readScaffoldVersion() || 'unknown'
  } catch (_manifestUnavailable) {
    // Version is informational; the gate still runs and records unknown.
  }
  return 'unknown'
}

/**
 * Format a local timestamp for the default evidence directory.
 * @param now - clock value to format.
 * @returns `YYYY-MM-DD` and `HHMMSS` path segments.
 */
function stamp(now: Date): { date: string; time: string } {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return {
    date: `${String(now.getFullYear())}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    time: `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`,
  }
}

/**
 * Derive the manifest path beside a report path unless explicitly provided.
 * @param reportPath - report file path.
 * @returns Sibling manifest path.
 */
function siblingManifestPath(reportPath: string): string {
  return reportPath.endsWith('.json')
    ? `${reportPath.slice(0, -'.json'.length)}.manifest.json`
    : `${reportPath}.manifest.json`
}

/**
 * Resolve report and manifest destination paths from CLI flags and profile.
 * @param profile - parsed profile with optional `out` / `outDir`.
 * @param values - parsed CLI flags.
 * @param now - clock for the default output directory.
 * @returns Resolved report and manifest paths.
 */
export function resolveRattleGatePaths(
  profile: { out?: string; outDir?: string },
  values: CliValues,
  now: Date = new Date(),
): { reportPath: string; manifestPath: string } {
  let reportPath: string
  let manifestPath: string | undefined
  if (values['out-dir'] !== undefined) {
    const outDir = resolve(values['out-dir'])
    reportPath = join(outDir, 'rattle-gate-report.json')
    manifestPath = join(outDir, 'rattle-gate-manifest.json')
  } else if (values.report !== undefined) {
    reportPath = resolve(values.report)
  } else if (profile.out !== undefined) {
    reportPath = resolve(profile.out)
  } else if (profile.outDir !== undefined) {
    const outDir = resolve(profile.outDir)
    reportPath = join(outDir, 'rattle-gate-report.json')
    manifestPath = join(outDir, 'rattle-gate-manifest.json')
  } else {
    const { date, time } = stamp(now)
    reportPath = join(SCAFFOLD_ROOT, 'tmp', date, `${time}-rattle-gate`, 'rattle-gate-report.json')
  }
  const finalManifest = values.manifest !== undefined
    ? resolve(values.manifest)
    : manifestPath ?? siblingManifestPath(reportPath)
  return { reportPath: resolve(reportPath), manifestPath: finalManifest }
}

/**
 * Run the CLI and return its exit code.
 * @param argv - arguments after the script path.
 * @returns Process exit code (0 green, 1 red, 2 usage/config error).
 */
export async function runRattleGateCli(argv: string[]): Promise<number> {
  let parsed: { values: CliValues; positionals: string[] }
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        config: { type: 'string', short: 'c' },
        report: { type: 'string' },
        manifest: { type: 'string' },
        'out-dir': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
    })
  } catch (error: unknown) {
    process.stderr.write(`rattle:verify: ${error instanceof Error ? error.message : String(error)}\n${USAGE}`)
    return 2
  }
  const values = parsed.values
  if (values.help === true) {
    process.stdout.write(USAGE)
    return 0
  }
  if (values.config === undefined || values.config.trim().length === 0) {
    process.stderr.write(`rattle:verify: --config is required\n${USAGE}`)
    return 2
  }
  const configPath = resolve(values.config)
  if (!existsSync(configPath)) {
    process.stderr.write(`rattle:verify: config file not found: ${configPath}\n`)
    return 2
  }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8'))
  } catch (error: unknown) {
    process.stderr.write(`rattle:verify: cannot parse config ${configPath}: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
  let profile
  try {
    profile = parseRattleGateConfig(raw, configPath)
  } catch (error: unknown) {
    process.stderr.write(`rattle:verify: invalid config ${configPath}: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
  const controller = new AbortController()
  const onSignal = (): void => { controller.abort() }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  let report
  try {
    report = await runRattleGate(
      { config: profile.rattle, request: profile.request },
      { scaffoldVersion: scaffoldVersion(), signal: controller.signal },
    )
  } finally {
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
  }
  const { reportPath, manifestPath } = resolveRattleGatePaths(profile, values)
  mkdirSync(dirname(reportPath), { recursive: true })
  mkdirSync(dirname(manifestPath), { recursive: true })
  writeRattleGateArtifacts(report, { reportPath, manifestPath, configPath })
  process.stdout.write(formatRattleGateSummary(report))
  process.stdout.write(`report: ${reportPath}\nmanifest: ${manifestPath}\n`)
  return report.allowed ? 0 : 1
}

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) {
  void runRattleGateCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  }, (error: unknown) => {
    process.stderr.write(`rattle:verify: unexpected failure: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
