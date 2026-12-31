import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  AGENTOS_BUNDLE_PACKAGE_NAME,
  AGENTOS_HOST_PLUGIN_PACKAGE_NAME,
  DESKTOP_HOST_PLUGIN_PACKAGE_NAME,
  FANG_PLUGIN_EXACT_VERSION,
  FANG_PLUGIN_PACKAGE_NAME,
  FORBIDDEN_SCAFFOLD_DEFAULT_BUNDLES,
  SCAFFOLD_ALLOWED_PROFILE_NAMES,
  SCAFFOLD_DEFAULT_PROFILE_BUNDLES,
  SCAFFOLD_DEFAULT_PROFILE_NAME,
  SCAFFOLD_PINNED_BUNDLE_SPECS,
  SCAFFOLD_PINNED_BUNDLES,
  SCAFFOLD_DESKTOP_PROFILE_NAME,
  UPSTREAM_PROFILE_TEMPLATE_NAMES,
  W2M_PLUGIN_EXACT_VERSION,
  W2M_PLUGIN_PACKAGE_NAME,
  isScaffoldProfileTarget,
  withScaffoldAgentosBundle,
  withScaffoldDefaultBundles,
} from '../src/index.ts'

describe('@deepseek-ai/dsh-agentos-bundle scaffold profile helpers (Decision 8)', () => {
  it('exposes exact pinned versions, package names and allowlists', () => {
    expect(AGENTOS_BUNDLE_PACKAGE_NAME).toBe('@deepseek-ai/dsh-agentos-bundle')
    expect(AGENTOS_HOST_PLUGIN_PACKAGE_NAME).toBe('@deepseek-ai/dsh-agentos')
    expect(DESKTOP_HOST_PLUGIN_PACKAGE_NAME).toBe('@deepseek-ai/dsh-desktop-host')
    expect(FANG_PLUGIN_EXACT_VERSION).toBe('3.13.5')
    expect(W2M_PLUGIN_EXACT_VERSION).toBe('3.10.1')
    expect(FANG_PLUGIN_PACKAGE_NAME).toBe('@twinsearth/fang-dsh-plugin')
    expect(W2M_PLUGIN_PACKAGE_NAME).toBe('@twinsearth/w2m-dsh-plugin')
    expect([...FORBIDDEN_SCAFFOLD_DEFAULT_BUNDLES].sort()).toEqual([
      '@twinsearth/timemachine-dsh-plugin',
      '@twinsearth/ai-prison-dsh-plugin',
      '@twinsearth/dsh-2xray',
      'dshmarket',
      '@twinsearth/dsh-im',
    ].sort())
    expect([...UPSTREAM_PROFILE_TEMPLATE_NAMES].sort()).toEqual([
      'acp', 'web', 'headless', 'sdk', 'sdk-preset', 'sdk-minimal', 'cua-mcp',
    ].sort())
    expect(SCAFFOLD_ALLOWED_PROFILE_NAMES).toEqual(['desktop', 'scaffold'])
    expect(SCAFFOLD_DESKTOP_PROFILE_NAME).toBe('desktop')
    expect(SCAFFOLD_DEFAULT_PROFILE_NAME).toBe('scaffold')
    expect(SCAFFOLD_DEFAULT_PROFILE_BUNDLES).toEqual(['@deepseek-ai/dsh-base', AGENTOS_BUNDLE_PACKAGE_NAME])
    expect(SCAFFOLD_PINNED_BUNDLES[FANG_PLUGIN_PACKAGE_NAME]).toBe('3.13.5')
    expect(SCAFFOLD_PINNED_BUNDLES[W2M_PLUGIN_PACKAGE_NAME]).toBe('3.10.1')
    expect(SCAFFOLD_PINNED_BUNDLE_SPECS).toEqual([
      `${FANG_PLUGIN_PACKAGE_NAME}@3.13.5`,
      `${W2M_PLUGIN_PACKAGE_NAME}@3.10.1`,
    ])
    expect(isScaffoldProfileTarget('desktop')).toBe(true)
    expect(isScaffoldProfileTarget('scaffold')).toBe(true)
    expect(isScaffoldProfileTarget('web')).toBe(false)
    expect(isScaffoldProfileTarget('headless')).toBe(false)
  })

  it('places agentos bundle immediately after desktop host (or web fallback), preserving custom bundles and idempotence', () => {
    const desktopBase = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-desktop-host', 'custom-plugin']
    const once = withScaffoldAgentosBundle(desktopBase)
    expect(once).toEqual([
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-web-app',
      '@deepseek-ai/dsh-desktop-host',
      AGENTOS_BUNDLE_PACKAGE_NAME,
      'custom-plugin',
    ])
    expect(withScaffoldAgentosBundle(once)).toEqual(once)
    expect(withScaffoldAgentosBundle(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']))
      .toEqual(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', AGENTOS_BUNDLE_PACKAGE_NAME])
    expect(withScaffoldDefaultBundles(['custom'])).toEqual([
      'custom', '@deepseek-ai/dsh-base', AGENTOS_BUNDLE_PACKAGE_NAME,
    ])
    expect(withScaffoldDefaultBundles(withScaffoldDefaultBundles(['custom']))).toEqual([
      'custom', '@deepseek-ai/dsh-base', AGENTOS_BUNDLE_PACKAGE_NAME,
    ])
  })

  it('ships a valid bundle package manifest and cordis.patch.yml inserting the AgentOS host plugin', () => {
    const rootDir = fileURLToPath(new URL('..', import.meta.url))
    const manifest = JSON.parse(readFileSync(`${rootDir}/package.json`, 'utf8')) as Record<string, unknown>
    const rootManifest = JSON.parse(readFileSync(`${rootDir}/../../../package.json`, 'utf8')) as { version: string }
    expect(manifest['name']).toBe('@deepseek-ai/dsh-agentos-bundle')
    expect(manifest['version']).toBe(rootManifest.version)
    const dsh = manifest['dsh'] as Record<string, unknown>
    expect((dsh['bundle'] as Record<string, unknown>)['patch']).toBe('./cordis.patch.yml')
    expect(manifest['dependencies']).toEqual({
      '@deepseek-ai/dsh-agentos': 'workspace:*',
      '@deepseek-ai/dsh-agentos-core': 'workspace:*',
      '@deepseek-ai/dsh-context-firewall': 'workspace:*',
      '@deepseek-ai/dsh-runtime-governor': 'workspace:*',
    })
    const depsText = JSON.stringify(manifest)
    for (const forbidden of FORBIDDEN_SCAFFOLD_DEFAULT_BUNDLES) {
      expect(depsText).not.toContain(forbidden)
    }
    const patch = readFileSync(`${rootDir}/cordis.patch.yml`, 'utf8')
    expect(patch).toContain('agentos')
    expect(patch).toContain(AGENTOS_HOST_PLUGIN_PACKAGE_NAME)
    expect(patch).toContain('@deepseek-ai/dsh-context-firewall')
    expect(patch).toContain('@deepseek-ai/dsh-runtime-governor')
    expect(patch).toContain('featureMemoryRuntime: true')
  })
})
