import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readProfileManifest, writeProfileManifest } from '@deepseek-ai/dsh-app-boot'
import { PROFILE_TEMPLATES } from '@deepseek-ai/dsh-official-bundles'
import {
  AGENTOS_BUNDLE_PACKAGE_NAME,
  FANG_PLUGIN_EXACT_VERSION,
  FANG_PLUGIN_PACKAGE_NAME,
  FORBIDDEN_SCAFFOLD_DEFAULT_BUNDLES,
  SCAFFOLD_DEFAULT_PROFILE_BUNDLES,
  W2M_PLUGIN_EXACT_VERSION,
  W2M_PLUGIN_PACKAGE_NAME,
} from '@deepseek-ai/dsh-agentos-bundle'
import { describe, expect, it } from 'vitest'
import { createPluginProfile, createScaffoldDefaultProfile } from '../src/project-manager.ts'
import { DEFAULT_PLUGIN_PACKAGES, seedDefaultPlugins } from '../src/default-plugins.ts'

const DESKTOP_HOST_PACKAGE = '@deepseek-ai/dsh-desktop-host'

function tempDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `scaffold-desktop-${label}-`))
}

function bundlesOf(dir: string): string[] {
  return readProfileManifest('test agentos profile', dir).dsh?.profile?.bundles ?? []
}

describe('Desktop profile AgentOS integration (Decision 8)', () => {
  it('default createPluginProfile applies AgentOS bundle after desktop host, preserves custom bundles and is idempotent', () => {
    const dir = tempDir('desktop')
    createPluginProfile(dir)
    const first = bundlesOf(dir)
    expect(first).toContain(DESKTOP_HOST_PACKAGE)
    expect(first.indexOf(AGENTOS_BUNDLE_PACKAGE_NAME)).toBe(first.indexOf(DESKTOP_HOST_PACKAGE) + 1)

    const manifest = readProfileManifest('test agentos profile', dir)
    writeProfileManifest(dir, {
      ...manifest,
      dsh: { profile: { bundles: [...first.filter(name => name !== AGENTOS_BUNDLE_PACKAGE_NAME), 'third-party'] } },
    })
    createPluginProfile(dir)
    createPluginProfile(dir)
    const settled = bundlesOf(dir)
    expect(settled).toEqual([
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-web-app',
      DESKTOP_HOST_PACKAGE,
      AGENTOS_BUNDLE_PACKAGE_NAME,
      'third-party',
    ])
  })

  it('never injects agentos-bundle into upstream PROFILE_TEMPLATES profiles (web, headless, acp, sdk*)', () => {
    const beforeTemplates = JSON.parse(JSON.stringify(PROFILE_TEMPLATES)) as typeof PROFILE_TEMPLATES
    for (const upstreamName of ['web', 'headless', 'acp', 'sdk', 'sdk-preset', 'sdk-minimal', 'cua-mcp']) {
      if (!Object.hasOwn(PROFILE_TEMPLATES, upstreamName)) continue
      const template = PROFILE_TEMPLATES[upstreamName as keyof typeof PROFILE_TEMPLATES]
      const dir = tempDir(upstreamName)
      createPluginProfile(dir, upstreamName)
      expect(bundlesOf(dir)).toEqual(template.bundles)
      expect(bundlesOf(dir)).not.toContain(AGENTOS_BUNDLE_PACKAGE_NAME)
      createPluginProfile(dir, upstreamName)
      expect(bundlesOf(dir)).toEqual(template.bundles)
    }
    expect(PROFILE_TEMPLATES).toEqual(beforeTemplates)
  })

  it('createScaffoldDefaultProfile seeds only base and AgentOS bundles and stays idempotent', () => {
    const dir = tempDir('scaffold-default')
    createScaffoldDefaultProfile(dir)
    expect(bundlesOf(dir)).toEqual([...SCAFFOLD_DEFAULT_PROFILE_BUNDLES])
    createScaffoldDefaultProfile(dir)
    expect(bundlesOf(dir)).toEqual([...SCAFFOLD_DEFAULT_PROFILE_BUNDLES])
    expect(SCAFFOLD_DEFAULT_PROFILE_BUNDLES).toEqual(['@deepseek-ai/dsh-base', AGENTOS_BUNDLE_PACKAGE_NAME])
  })

  it('DEFAULT_PLUGIN_PACKAGES only lists fang and w2m, none of the forbidden five', () => {
    expect([...DEFAULT_PLUGIN_PACKAGES]).toEqual([FANG_PLUGIN_PACKAGE_NAME, W2M_PLUGIN_PACKAGE_NAME])
    for (const forbidden of FORBIDDEN_SCAFFOLD_DEFAULT_BUNDLES) {
      expect(DEFAULT_PLUGIN_PACKAGES as readonly string[]).not.toContain(forbidden)
    }
    const source = readFileSync(new URL('../src/default-plugins.ts', import.meta.url), 'utf8')
    expect(source).not.toContain('@latest')
    expect(FANG_PLUGIN_EXACT_VERSION).toBe('3.13.5')
    expect(W2M_PLUGIN_EXACT_VERSION).toBe('3.10.1')
  })

  it('seedDefaultPlugins invokes package manager with exact pins (never @latest) and enables declared bundles once', async () => {
    const profileDir = tempDir('seed-profile')
    createPluginProfile(profileDir)
    const workDir = tempDir('fake-pnpm')
    const fakePnpmPath = join(workDir, 'fake-pnpm.mjs')
    const argvOut = join(workDir, 'argv.json')
    const callCountFile = join(workDir, 'calls.txt')

    writeFileSync(fakePnpmPath, [
      "import fs from 'node:fs'",
      "import path from 'node:path'",
      'const args = process.argv.slice(2)',
      'const callsPath = process.env.FAKE_PNPM_CALLS',
      'const prevCalls = fs.existsSync(callsPath) ? Number(fs.readFileSync(callsPath, "utf8")) : 0',
      'fs.writeFileSync(callsPath, String(prevCalls + 1))',
      'fs.writeFileSync(process.env.FAKE_PNPM_ARGV, JSON.stringify(args))',
      "const pkgPath = path.join(process.cwd(), 'package.json')",
      'const manifest = JSON.parse(fs.readFileSync(pkgPath, "utf8"))',
      'manifest.dependencies = manifest.dependencies || {}',
      'for (const spec of args.filter(a => a.startsWith("@"))) {',
      "  const at = spec.lastIndexOf('@')",
      '  const name = spec.slice(0, at)',
      '  const version = spec.slice(at + 1)',
      '  manifest.dependencies[name] = version',
      '  const dir = path.join(process.cwd(), "node_modules", ...name.split("/"))',
      '  fs.mkdirSync(dir, { recursive: true })',
      '  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version, dsh: { bundle: { patch: "./cordis.patch.yml" } } }))',
      '  fs.writeFileSync(path.join(dir, "cordis.patch.yml"), "[]\\n")',
      '}',
      'fs.writeFileSync(pkgPath, JSON.stringify(manifest, null, 2) + "\\n")',
    ].join('\n'), 'utf8')

    await seedDefaultPlugins({
      profileDir,
      node: process.execPath,
      nodeBin: process.execPath,
      pnpm: fakePnpmPath,
      environment: {
        ...process.env,
        FAKE_PNPM_ARGV: argvOut,
        FAKE_PNPM_CALLS: callCountFile,
      },
    })

    expect(existsSync(argvOut)).toBe(true)
    const argv = JSON.parse(readFileSync(argvOut, 'utf8')) as string[]
    expect(argv).toContain('add')
    expect(argv).toContain('--save-exact')
    expect(argv).toContain(`${FANG_PLUGIN_PACKAGE_NAME}@${FANG_PLUGIN_EXACT_VERSION}`)
    expect(argv).toContain(`${W2M_PLUGIN_PACKAGE_NAME}@${W2M_PLUGIN_EXACT_VERSION}`)
    expect(argv.some(a => a.includes('@latest'))).toBe(false)
    for (const forbidden of FORBIDDEN_SCAFFOLD_DEFAULT_BUNDLES) {
      expect(argv.some(a => a.includes(forbidden))).toBe(false)
    }

    const manifest = readProfileManifest('test agentos seed', profileDir)
    expect(manifest.dependencies?.[FANG_PLUGIN_PACKAGE_NAME]).toBe(FANG_PLUGIN_EXACT_VERSION)
    expect(manifest.dependencies?.[W2M_PLUGIN_PACKAGE_NAME]).toBe(W2M_PLUGIN_EXACT_VERSION)
    expect(manifest.dsh?.profile?.bundles).toEqual(expect.arrayContaining([FANG_PLUGIN_PACKAGE_NAME, W2M_PLUGIN_PACKAGE_NAME]))

    await seedDefaultPlugins({
      profileDir,
      node: process.execPath,
      nodeBin: process.execPath,
      pnpm: fakePnpmPath,
      environment: {
        ...process.env,
        FAKE_PNPM_ARGV: argvOut,
        FAKE_PNPM_CALLS: callCountFile,
      },
    })
    expect(readFileSync(callCountFile, 'utf8')).toBe('1')
  })
})
