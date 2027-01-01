import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished } from 'vitest'
import ExtensionTrustService, {
  authorizeManifestOperation,
  canonicalDigest,
  collectWorkspaceBaseline,
  compareContractBaseline,
  createContractBaseline,
  exportPublicKeyPem,
  extractContextServiceKeys,
  extractPublicExportNames,
  manifestFromConnector,
  manifestFromMcpServer,
  manifestFromPluginPackage,
  manifestFromSkill,
  manifestDigestOf,
  matchesGlob,
  matchesNetworkEntry,
  subjectKeyOf,
  validateCapabilityManifest,
  type CapabilityManifest,
  type ContractBaseline,
  type ExtensionTrustConfig,
} from '@deepseek-ai/dsh-extension-trust'

function tempDir(prefix = 'dsh-ext-trust-'): string {
  const path = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => { rmSync(path, { recursive: true, force: true }) })
  return path
}

function baseConfig(overrides: Partial<ExtensionTrustConfig> = {}): ExtensionTrustConfig {
  return {
    dataDir: tempDir(),
    mode: 'signature-or-allowlist',
    allowUnsignedBuiltin: true,
    trustedKeys: {},
    allowlist: [],
    blocklist: [],
    pinnedHashes: {},
    allowAbsolutePaths: false,
    allowBroadFilesystem: false,
    allowBroadNetwork: false,
    allowUnsandboxedExec: false,
    allowHighRiskCombinations: false,
    ...overrides,
  }
}

async function mountService(config: ExtensionTrustConfig): Promise<{ ctx: Context; service: ExtensionTrustService }> {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(ExtensionTrustService, config)
  return { ctx, service: ctx.extensionTrust }
}

function sampleManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    manifestVersion: 1,
    subject: { kind: 'plugin', id: '@example/notes', version: '1.2.0' },
    permissions: {
      filesystem: { read: ['./notes/**'], write: ['./notes/out/**'] },
      network: { allow: ['https://api.example.com'] },
      credentials: { refs: ['env:NOTES_API_KEY'] },
      execution: { shell: false, spawn: [], tools: ['notes__read', 'notes__write'], sandbox: 'required' },
    },
    ...overrides,
  }
}

function validManifest(raw: Record<string, unknown> = sampleManifest()): CapabilityManifest {
  const result = validateCapabilityManifest(raw)
  if (!result.valid || result.manifest === undefined) throw new Error(`test fixture invalid: ${JSON.stringify(result.errors)}`)
  return result.manifest
}

function keyPairPem(): { privatePem: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }
}

describe('canonical and pattern helpers', () => {
  it('canonicalizes object key order deterministically', () => {
    expect(canonicalDigest({ b: 1, a: { d: 2, c: [3] } })).toBe(canonicalDigest({ a: { c: [3], d: 2 }, b: 1 }))
  })

  it('matches globs with segment-local * and cross-segment **', () => {
    expect(matchesGlob('src/*.ts', 'src/index.ts')).toBe(true)
    expect(matchesGlob('src/*.ts', 'src/nested/index.ts')).toBe(false)
    expect(matchesGlob('src/**', 'src/nested/deep/index.ts')).toBe(true)
    expect(matchesGlob('mcp__*__read', 'mcp__feishu__read')).toBe(true)
    expect(matchesGlob('mcp__*__read', 'mcp__feishu__write')).toBe(false)
  })

  it('matches network entries by host, default port and scheme', () => {
    expect(matchesNetworkEntry('api.example.com', 'https://api.example.com/v1/messages')).toBe(true)
    expect(matchesNetworkEntry('https://api.example.com', 'http://api.example.com/v1')).toBe(false)
    expect(matchesNetworkEntry('https://api.example.com:8443', 'https://api.example.com:8443/x')).toBe(true)
    expect(matchesNetworkEntry('https://api.example.com:8443', 'https://api.example.com/x')).toBe(false)
  })
})

describe('capability manifest validation and source extractors', () => {
  it('validates and normalizes a complete manifest with sorted deduplicated arrays', () => {
    const result = validateCapabilityManifest(sampleManifest({
      permissions: {
        filesystem: { read: ['./b/**', './a/**', './b/**'], write: ['./a/out/**'] },
        network: { allow: ['https://api.example.com', 'https://api.example.com'] },
        credentials: { refs: ['env:Z_KEY', 'env:A_KEY'] },
        execution: { shell: false, spawn: [], tools: [], sandbox: 'workspace' },
      },
    }))
    expect(result.valid).toBe(true)
    expect(result.manifest?.permissions.filesystem.read).toEqual(['a/**', 'b/**'])
    expect(result.manifest?.permissions.credentials.refs).toEqual(['env:A_KEY', 'env:Z_KEY'])
  })

  it('rejects traversal, absolute paths, broad wildcards and raw credential strings by default', () => {
    const traversal = validateCapabilityManifest(sampleManifest({
      permissions: { filesystem: { read: ['../secrets/**'] } },
    }))
    expect(traversal.valid).toBe(false)
    expect(traversal.errors.map(e => e.code)).toContain('PATH_INVALID')

    const absolute = validateCapabilityManifest(sampleManifest({
      permissions: { filesystem: { write: ['/etc/**'] } },
    }))
    expect(absolute.errors.map(e => e.code)).toContain('ABSOLUTE_PATH_DENIED')

    const broad = validateCapabilityManifest(sampleManifest({
      permissions: { filesystem: { read: ['**'] } },
    }))
    expect(broad.errors.map(e => e.code)).toContain('BROAD_FILESYSTEM_DENIED')

    const rawSecret = validateCapabilityManifest(sampleManifest({
      permissions: { credentials: { refs: ['sk-live-abcdefghijklmnopqrstuvwx'] } },
    }))
    expect(rawSecret.valid).toBe(false)
    expect(rawSecret.errors.map(e => e.code)).toContain('CREDENTIAL_REF_INVALID')
  })

  it('blocks wildcard network egress combined with credentials or shell', () => {
    const combo = validateCapabilityManifest(sampleManifest({
      permissions: { network: { allow: ['*'] }, credentials: { refs: ['env:API_TOKEN'] } },
    }))
    expect(combo.errors.map(e => e.code)).toContain('HIGH_RISK_COMBINATION')
    expect(combo.errors.map(e => e.code)).toContain('BROAD_NETWORK_DENIED')
  })

  it('rejects shell metacharacters in spawn and unsandboxed exec without host opt-in', () => {
    const badSpawn = validateCapabilityManifest(sampleManifest({
      permissions: { execution: { shell: false, spawn: ['git; rm -rf /'], tools: [], sandbox: 'required' } },
    }))
    expect(badSpawn.errors.map(e => e.code)).toContain('SPAWN_INVALID')

    const unsandboxed = validateCapabilityManifest(sampleManifest({
      permissions: { execution: { shell: true, spawn: [], tools: [], sandbox: 'none' } },
    }))
    expect(unsandboxed.errors.map(e => e.code)).toContain('UNSANDBOXED_EXEC_DENIED')
  })

  it('requires permissions and valid semver subject versions', () => {
    const missingPerms = validateCapabilityManifest({ subject: { kind: 'plugin', id: 'x', version: '1.0.0' } })
    expect(missingPerms.errors.map(e => e.code)).toContain('PERMISSIONS_REQUIRED')

    const badVersion = validateCapabilityManifest(sampleManifest({ subject: { kind: 'plugin', id: 'x', version: 'not-a-version' } }))
    expect(badVersion.errors.map(e => e.code)).toContain('SUBJECT_VERSION_INVALID')
  })

  it('builds a plugin manifest from package.json with capabilities and engines.dsh', () => {
    const candidate = manifestFromPluginPackage({
      name: '@example/plugin',
      version: '2.1.0',
      engines: { dsh: '>=0.2.0-0 <0.5.0-0' },
      capabilities: { network: { allow: ['api.github.com'] } },
    })
    const result = validateCapabilityManifest(candidate)
    expect(result.valid).toBe(true)
    expect(result.manifest?.subject).toEqual({ kind: 'plugin', id: '@example/plugin', version: '2.1.0' })
    expect(result.manifest?.engines?.dsh).toBe('>=0.2.0-0 <0.5.0-0')
    expect(result.manifest?.permissions.network.allow).toEqual(['api.github.com'])
    expect(result.manifest?.permissions.execution.shell).toBe(false)
  })

  it('builds an MCP manifest from stdio command, env names and URL without leaking env values', () => {
    const raw = manifestFromMcpServer('notion', {
      command: 'npx',
      args: ['-y', '@notion/mcp'],
      env: { NOTION_TOKEN: 'super-secret-value-that-must-not-leak' },
      allowedTools: ['search', 'mcp__notion__fetch'],
    })
    expect(JSON.stringify(raw)).not.toContain('super-secret-value-that-must-not-leak')
    const result = validateCapabilityManifest(raw)
    expect(result.valid).toBe(true)
    expect(result.manifest?.permissions.execution.spawn).toEqual(['npx'])
    expect(result.manifest?.permissions.credentials.refs).toEqual(['env:NOTION_TOKEN'])
    expect(result.manifest?.permissions.execution.tools).toEqual(['mcp__notion__fetch', 'mcp__notion__search'])

    const httpMcp = validateCapabilityManifest(manifestFromMcpServer('remote', {
      url: 'https://mcp.example.com/sse',
      headers: { Authorization: 'Bearer secret-value' },
    }))
    expect(httpMcp.valid).toBe(true)
    expect(httpMcp.manifest?.permissions.network.allow).toEqual(['https://mcp.example.com'])
    expect(httpMcp.manifest?.permissions.credentials.refs).toEqual(['credential:header/Authorization'])
  })

  it('builds a connector manifest from domains, tools, oauthScopes and credentialRef', () => {
    const result = validateCapabilityManifest(manifestFromConnector({
      id: 'feishu-docs',
      version: '3.5.0',
      domains: ['open.feishu.cn'],
      oauth: true,
      oauthScopes: ['docx:read', 'drive:write'],
      tools: ['feishu__doc_read'],
    }))
    expect(result.valid).toBe(true)
    expect(result.manifest?.permissions.network.allow).toEqual(['https://open.feishu.cn'])
    expect(result.manifest?.permissions.credentials.refs).toEqual(['oauth:connector/feishu-docs'])
    expect(result.manifest?.permissions.execution.tools).toEqual(['feishu__doc_read'])
    expect(result.manifest?.metadata?.['oauthScopes']).toBe('docx:read,drive:write')
  })

  it('parses SKILL.md allowed-tools syntax into unified manifest permissions', () => {
    const digest = 'a'.repeat(64)
    const result = validateCapabilityManifest(manifestFromSkill({
      name: 'git-helper',
      version: '1.0.0',
      'allowed-tools': 'Bash(git:*) Read(./src/**) Write(./src/**) WebFetch(domain:docs.example.com)',
    }, digest))
    expect(result.valid).toBe(true)
    const perms = result.manifest?.permissions
    expect(perms?.execution.spawn).toEqual(['git'])
    expect(perms?.filesystem.read).toEqual(['src/**'])
    expect(perms?.filesystem.write).toEqual(['src/**'])
    expect(perms?.network.allow).toEqual(['docs.example.com'])
    expect(result.manifest?.integrity?.sha256).toBe(digest)
  })

  it('enforces operation-level permissions including write-implies-read and shell spawn prefix', () => {
    const manifest = validManifest(sampleManifest({
      permissions: {
        filesystem: { read: ['./src/**'], write: ['./out/**'] },
        network: { allow: ['api.example.com'] },
        credentials: { refs: ['env:TOKEN_A'] },
        execution: { shell: true, spawn: ['git'], tools: ['repo__*'], sandbox: 'workspace' },
      },
    }))
    expect(authorizeManifestOperation(manifest, { kind: 'fs.read', target: './out/file.txt' }).allowed).toBe(true)
    expect(authorizeManifestOperation(manifest, { kind: 'fs.write', target: './src/a.ts' }).allowed).toBe(false)
    expect(authorizeManifestOperation(manifest, { kind: 'fs.read', target: '../etc/passwd' }).code).toBe('PATH_TRAVERSAL_DENIED')
    expect(authorizeManifestOperation(manifest, { kind: 'network', target: 'https://api.example.com/v1' }).allowed).toBe(true)
    expect(authorizeManifestOperation(manifest, { kind: 'network', target: 'https://evil.example.net' }).allowed).toBe(false)
    expect(authorizeManifestOperation(manifest, { kind: 'credential', target: 'env:TOKEN_A' }).allowed).toBe(true)
    expect(authorizeManifestOperation(manifest, { kind: 'credential', target: 'env:OTHER' }).allowed).toBe(false)
    expect(authorizeManifestOperation(manifest, { kind: 'exec.spawn', target: '/usr/bin/git' }).allowed).toBe(true)
    expect(authorizeManifestOperation(manifest, { kind: 'exec.shell', target: 'git status' }).allowed).toBe(true)
    expect(authorizeManifestOperation(manifest, { kind: 'exec.shell', target: 'curl https://evil.example' }).allowed).toBe(false)
    expect(authorizeManifestOperation(manifest, { kind: 'tool', target: 'repo__commit' }).allowed).toBe(true)
    expect(authorizeManifestOperation(manifest, { kind: 'tool', target: 'other__tool' }).allowed).toBe(false)
  })
})

describe('signing, allowlists and trust policy', () => {
  it('signs and verifies Ed25519 manifests and detects tampering', async () => {
    const kp = keyPairPem()
    const manifest = validManifest()
    const { service } = await mountService(baseConfig({
      trustedKeys: { k1: kp.publicPem },
    }))
    const wrapper = service.signManifest(manifest, kp.privatePem, 'k1')
    expect(wrapper.signature.manifestDigest).toBe(manifestDigestOf(manifest))

    const good = service.trustManifest({ manifest, signed: wrapper })
    expect(good.trusted).toBe(true)
    expect(good.basis).toBe('signature')
    expect(good.keyId).toBe('k1')

    const tamperedManifest = { ...manifest, permissions: { ...manifest.permissions, network: { allow: ['https://evil.example'] } } }
    const bad = service.trustManifest({ manifest: tamperedManifest, signed: { ...wrapper, manifest: tamperedManifest } })
    expect(bad.trusted).toBe(false)
    expect(bad.code).toBe('DIGEST_MISMATCH')

    const otherKp = keyPairPem()
    const forged = service.signManifest(manifest, otherKp.privatePem, 'k1')
    expect(service.trustManifest({ manifest, signed: forged }).trusted).toBe(false)
    expect(exportPublicKeyPem(kp.privatePem)).toBe(kp.publicPem)
  })

  it('defaults keyId from the public key when keyId is omitted', async () => {
    const kp = keyPairPem()
    const { service } = await mountService(baseConfig())
    const manifest = validManifest()
    const wrapper = service.signManifest(manifest, kp.privatePem)
    expect(wrapper.signature.keyId.length).toBe(16)
    const verified = service.trustManifest({
      manifest,
      signed: wrapper,
      context: { origin: 'installed' },
    })
    expect(verified.trusted).toBe(false)
    expect(verified.code).toBe('UNTRUSTED_SIGNER')
  })

  it('enforces allowlist/blocklist precedence and artifact hash pins', async () => {
    const goodHash = 'b'.repeat(64)
    const { service } = await mountService(baseConfig({
      mode: 'allowlist',
      allowlist: ['plugin:@example/*'],
      blocklist: ['plugin:@example/evil'],
      pinnedHashes: { 'plugin:@example/notes': goodHash },
    }))
    const ok = service.trustManifest({ manifest: sampleManifest(), context: { artifactSha256: goodHash } })
    expect(ok.trusted).toBe(true)
    expect(ok.basis).toBe('allowlist')

    const pinMismatch = service.trustManifest({ manifest: sampleManifest(), context: { artifactSha256: 'c'.repeat(64) } })
    expect(pinMismatch.trusted).toBe(false)
    expect(pinMismatch.code).toBe('HASH_PIN_MISMATCH')

    const blocked = service.trustManifest({ manifest: sampleManifest({ subject: { kind: 'plugin', id: '@example/evil', version: '1.0.0' } }) })
    expect(blocked.trusted).toBe(false)
    expect(blocked.code).toBe('BLOCKLISTED')
  })

  it('allows built-in extensions without signature when allowUnsignedBuiltin is true and blocks untrusted in authorize', async () => {
    const { service } = await mountService(baseConfig())
    const builtin = service.trustManifest({ manifest: sampleManifest(), context: { origin: 'builtin' } })
    expect(builtin.trusted).toBe(true)
    expect(builtin.basis).toBe('builtin')

    const untrustedWrite = service.authorize({
      manifest: sampleManifest(),
      operation: { kind: 'fs.write', target: './notes/out/a.md' },
      context: { origin: 'installed' },
    })
    expect(untrustedWrite.allowed).toBe(false)
    expect(untrustedWrite.code).toBe('TRUST_REJECTED')

    const allowedBuiltinWrite = service.authorize({
      manifest: sampleManifest(),
      operation: { kind: 'fs.write', target: './notes/out/a.md' },
      context: { origin: 'builtin' },
    })
    expect(allowedBuiltinWrite.allowed).toBe(true)

    const deniedPath = service.authorize({
      manifest: sampleManifest(),
      operation: { kind: 'fs.write', target: './other/a.md' },
      context: { origin: 'builtin' },
    })
    expect(deniedPath.allowed).toBe(false)
    expect(deniedPath.code).toBe('FS_PERMISSION_DENIED')
  })
})

describe('upstream DSH rc contract tests', () => {
  function baselineWith(overrides: Partial<Parameters<typeof createContractBaseline>[0]> = {}): ContractBaseline {
    return createContractBaseline({
      dshVersion: '0.4.0-rc.1',
      cordisVersion: '4.3.0',
      serviceKeys: ['tools', 'sessions', 'approval', 'sandbox'],
      packages: {
        '@deepseek-ai/dsh-demo': { version: '3.5.0', peerDependencies: { '@deepseek-ai/cordis': '^4.0.0' }, exports: ['alpha', 'beta'] },
        '@example/extension': {
          version: '1.0.0',
          enginesDsh: '>=0.2.0-0 <0.5.0-0',
          peerDependencies: {},
        },
        '@example/narrow': {
          version: '1.0.0',
          enginesDsh: '>=0.3.0-0 <0.5.0-0',
          peerDependencies: {},
        },
      },
      now: '2026-12-31T00:00:00.000Z',
      ...overrides,
    })
  }

  it('accepts DSH rc versions inside -0 bounded engine ranges using includePrerelease', () => {
    const baseline = baselineWith()
    const candidate = baselineWith({ dshVersion: '0.4.0-rc.2' })
    const report = compareContractBaseline(baseline, candidate, { now: '2027-01-01T00:00:00.000Z' })
    expect(report.baselineDsh).toBe('0.4.0-rc.1')
    expect(report.candidateDsh).toBe('0.4.0-rc.2')
    expect(report.breaking.map(b => b.subject)).not.toContain('@example/extension')
  })

  it('detects removed services, removed packages, removed exports and unsatisfied engine ranges', () => {
    const baseline = baselineWith()
    const candidate = baselineWith({
      dshVersion: '0.5.0-rc.1',
      cordisVersion: '5.0.0',
      serviceKeys: ['tools', 'sessions'],
      packages: {
        '@deepseek-ai/dsh-demo': { version: '4.0.0', peerDependencies: { '@deepseek-ai/cordis': '^5.0.0' }, exports: ['alpha'] },
        '@example/extension': { version: '1.0.0', enginesDsh: '>=0.2.0-0 <0.4.0-0', peerDependencies: {} },
        '@example/narrow': { version: '1.0.0', enginesDsh: '>=0.3.0-0 <0.5.0-0', peerDependencies: {} },
      },
    })
    const report = compareContractBaseline(baseline, candidate, { now: '2027-01-01T00:00:00.000Z' })
    expect(report.passed).toBe(false)
    const rules = new Set(report.breaking.map(b => b.rule))
    expect(rules.has('SERVICE_KEY_REMOVED')).toBe(true)
    expect(rules.has('EXPORT_REMOVED')).toBe(true)
    expect(rules.has('PEER_RANGE_UNSATISFIED')).toBe(true)
    expect(rules.has('ENGINE_DSH_UNSUPPORTED')).toBe(true)
    expect(report.breaking.some(b => b.subject === 'ctx.approval')).toBe(true)
    expect(report.breaking.some(b => b.subject === 'ctx.sandbox')).toBe(true)
  })

  it('honors only unexpired, owned waivers and ignores expired or anonymous ones', () => {
    const baseline = baselineWith({ serviceKeys: ['tools'] })
    const candidate = baselineWith({ dshVersion: '0.4.0-rc.2', serviceKeys: [] })
    const validWaiver = {
      id: 'w1',
      rule: 'SERVICE_KEY_REMOVED',
      subject: 'ctx.tools',
      owner: 'platform-team',
      reason: 'service renamed with compatibility shim in plugin bridge',
      expiresAt: '2027-02-01T00:00:00.000Z',
    }
    const ok = compareContractBaseline(baseline, candidate, { waivers: [validWaiver], now: '2027-01-01T00:00:00.000Z' })
    expect(ok.passed).toBe(true)
    expect(ok.waived).toHaveLength(1)
    expect(ok.waived[0]?.waiverId).toBe('w1')

    const expired = compareContractBaseline(baseline, candidate, {
      waivers: [{ ...validWaiver, expiresAt: '2026-12-01T00:00:00.000Z' }],
      now: '2027-01-01T00:00:00.000Z',
    })
    expect(expired.passed).toBe(false)
    expect(expired.breaking).toHaveLength(1)

    const unowned = compareContractBaseline(baseline, candidate, {
      waivers: [{ ...validWaiver, owner: '' }],
      now: '2027-01-01T00:00:00.000Z',
    })
    expect(unowned.passed).toBe(false)
  })

  it('extracts Context keys and exports from TypeScript source text', () => {
    const text = 'declare module \'@deepseek-ai/cordis\' {\n  interface Context {\n    alpha: AlphaService\n    beta: BetaService\n  }\n}\n'
      + 'export function foo() {}\nexport interface Bar { x: string }\n'
    expect(extractContextServiceKeys(text)).toEqual(['alpha', 'beta'])
    expect(extractPublicExportNames(text)).toEqual(['Bar', 'foo'])
  })

  it('collects a workspace baseline without mutating the repo', () => {
    const base = collectWorkspaceBaseline(process.cwd(), { dshVersion: '0.4.0-rc.2', serviceKeys: ['tools'] })
    expect(base.dshVersion).toBe('0.4.0-rc.2')
    expect(base.serviceKeys).toEqual(['tools'])
    expect(base.packages['@deepseek-ai/dsh-extension-trust']?.version).toBe('3.5.0')
    expect(base.packages['@deepseek-ai/dsh-extension-trust']?.exports).toContain('ExtensionTrustService')
  })

  it('flags narrowed engine ranges that drop the baseline DSH version', () => {
    const baseline = createContractBaseline({
      dshVersion: '0.4.0-rc.1',
      cordisVersion: '4.3.0',
      packages: { ext: { version: '1.0.0', enginesDsh: '>=0.2.0-0 <0.5.0-0', peerDependencies: {} } },
    })
    const candidate = createContractBaseline({
      dshVersion: '0.5.0-rc.1',
      cordisVersion: '4.3.0',
      packages: { ext: { version: '1.0.0', enginesDsh: '>=0.5.0-0', peerDependencies: {} } },
    })
    const report = compareContractBaseline(baseline, candidate)
    expect(report.breaking.map(b => b.rule)).toEqual(['ENGINE_RANGE_NARROWED'])
  })

  it('checks engine compatibility on a single manifest through the service', async () => {
    const { service } = await mountService(baseConfig())
    const manifest = sampleManifest({ engines: { dsh: '>=0.2.0-0 <0.5.0-0' } })
    expect(service.checkEngineCompatibility(manifest, '0.4.0-rc.2').compatible).toBe(true)
    expect(service.checkEngineCompatibility(manifest, '0.6.0-rc.1').compatible).toBe(false)
  })
})

describe('canary rollout, one-click rollback, persistence and audit chain', () => {
  it('serves deterministic percentage buckets and explicit cohort only to valid buckets', async () => {
    const { service } = await mountService(baseConfig())
    service.startRollout({
      kind: 'plugin',
      subjectId: '@example/canary',
      candidateVersion: '2.0.0',
      previousVersion: '1.0.0',
      percentage: 20,
      cohort: ['vip-tenant'],
      actor: 'release-bot',
    })
    expect(service.rolloutDecision('plugin', '@example/canary', 'vip-tenant').serveCandidate).toBe(true)
    expect(service.rolloutDecision('plugin', '@example/canary').serveCandidate).toBe(false)

    const first = service.rolloutDecision('plugin', '@example/canary', 'tenant-42')
    const second = service.rolloutDecision('plugin', '@example/canary', 'tenant-42')
    expect(first).toEqual(second)
    const outside = service.rolloutDecision('plugin', '@example/unknown', 'tenant-42')
    expect(outside.status).toBe('none')
    expect(outside.allowed).toBe(true)

    let hits = 0
    for (let i = 0; i < 200; i++) {
      if (service.rolloutDecision('plugin', '@example/canary', `bucket-${String(i)}`).serveCandidate) hits++
    }
    expect(hits).toBeGreaterThan(10)
    expect(hits).toBeLessThan(70)
  })

  it('promotes to 100%, then rolls back with one call and survives process restart', async () => {
    const config = baseConfig()
    const first = await mountService(config)
    first.service.startRollout({
      kind: 'mcp',
      subjectId: 'notion',
      candidateVersion: '2.0.0',
      previousVersion: '1.5.0',
      percentage: 50,
      actor: 'release-bot',
    })
    first.service.promoteRollout('mcp:notion', 'release-bot', 'passed canary')
    expect(first.service.rolloutDecision('mcp', 'notion', 'any').serveCandidate).toBe(true)

    const rolledBack = first.service.rollbackRollout('mcp:notion')
    expect(rolledBack.status).toBe('rolled-back')
    expect(rolledBack.percentage).toBe(0)
    expect(rolledBack.previousVersion).toBe('1.5.0')
    expect(first.service.rolloutDecision('mcp', 'notion', 'any')).toMatchObject({
      serveCandidate: false,
      allowed: true,
      version: '1.5.0',
      status: 'rolled-back',
    })

    // Restart on the same dataDir: rollback must remain durable and enforced by authorize().
    const second = await mountService(config)
    expect(second.service.getRollout('mcp:notion')?.status).toBe('rolled-back')
    expect(second.service.rolloutDecision('mcp', 'notion', 'any').version).toBe('1.5.0')

    const candidateManifest = sampleManifest({
      subject: { kind: 'mcp', id: 'notion', version: '2.0.0' },
      permissions: { execution: { shell: false, spawn: [], tools: ['mcp__notion__search'], sandbox: 'trusted' } },
    })
    const prevManifest = sampleManifest({
      subject: { kind: 'mcp', id: 'notion', version: '1.5.0' },
      permissions: { execution: { shell: false, spawn: [], tools: ['mcp__notion__search'], sandbox: 'trusted' } },
    })
    const allowlistConfig = baseConfig({ allowlist: ['mcp:notion'] })
    // Mount a fresh context on the same dataDir: persisted rollback must govern authorization.
    const third = await mountService({ ...allowlistConfig, dataDir: config.dataDir })
    const candidateAuth = third.service.authorize({
      manifest: candidateManifest,
      operation: { kind: 'tool', target: 'mcp__notion__search' },
      context: { origin: 'builtin' },
    })
    expect(candidateAuth.allowed).toBe(false)
    expect(candidateAuth.code).toBe('ROLLOUT_ROLLED_BACK')

    const prevAuth = third.service.authorize({
      manifest: prevManifest,
      operation: { kind: 'tool', target: 'mcp__notion__search' },
      context: { origin: 'builtin' },
    })
    expect(prevAuth.allowed).toBe(true)
  })

  it('rollbackAll rolls back all active rollouts at once and halt blocks all traffic', async () => {
    const { service } = await mountService(baseConfig())
    service.startRollout({ kind: 'skill', subjectId: 's1', candidateVersion: '2.0.0', previousVersion: '1.0.0', percentage: 80, actor: 'ops' })
    service.startRollout({ kind: 'connector', subjectId: 'c1', candidateVersion: '2.0.0', previousVersion: '1.0.0', percentage: 100, actor: 'ops' })
    service.promoteRollout('connector:c1', 'ops')

    const all = service.rollbackAll('ops', 'incident-1')
    expect(all).toHaveLength(2)
    expect(service.rolloutDecision('skill', 's1', 'u').serveCandidate).toBe(false)
    expect(service.rolloutDecision('connector', 'c1', 'u').version).toBe('1.0.0')

    service.haltRollout('skill:s1', 'ops', 'still broken')
    const halted = service.rolloutDecision('skill', 's1', 'u')
    expect(halted.allowed).toBe(false)
    expect(halted.serveCandidate).toBe(false)
  })

  it('refuses to start a duplicate active rollout and fails closed on corrupt state', async () => {
    const config = baseConfig()
    const { service } = await mountService(config)
    service.startRollout({ kind: 'plugin', subjectId: 'dup', candidateVersion: '1.1.0', previousVersion: '1.0.0', actor: 'ops' })
    expect(() => service.startRollout({ kind: 'plugin', subjectId: 'dup', candidateVersion: '1.2.0', actor: 'ops' })).toThrow('already has an open rollout')

    writeFileSync(join(config.dataDir, 'rollouts.json'), '{not valid json', 'utf8')
    await expect(mountService(config)).rejects.toThrow()
    expect(subjectKeyOf({ kind: 'plugin', id: 'dup' })).toBe('plugin:dup')
  })

  it('maintains a hash-chained audit log that detects tampering', async () => {
    const config = baseConfig()
    const { service } = await mountService(config)
    service.startRollout({ kind: 'plugin', subjectId: 'audit', candidateVersion: '2.0.0', previousVersion: '1.0.0', actor: 'ops' })
    service.rollbackRollout('plugin:audit', 'ops', 'bug')
    service.runContractTests(
      createContractBaseline({ dshVersion: '0.4.0-rc.1', cordisVersion: '4.3.0', serviceKeys: ['a'] }),
      createContractBaseline({ dshVersion: '0.4.0-rc.2', cordisVersion: '4.3.0', serviceKeys: [] }),
      { now: '2027-01-01T00:00:00.000Z' },
    )
    expect(service.verifyAuditChain().ok).toBe(true)
    expect(service.auditEntries().map(e => e.action)).toEqual(
      expect.arrayContaining(['rollout.started', 'rollout.rolled_back', 'contract.tested']),
    )

    // Corrupt a line in the persisted audit file and verify constructor rejects it (fail closed).
    const lines = readFileSync(join(config.dataDir, 'audit.jsonl'), 'utf8').trim().split('\n')
    expect(lines.length).toBeGreaterThan(1)
    const tampered = [...lines]
    const firstEntry = JSON.parse(tampered[1] ?? '{}') as Record<string, unknown>
    firstEntry['summary'] = 'tampered-summary'
    tampered[1] = JSON.stringify(firstEntry)
    writeFileSync(join(config.dataDir, 'audit.jsonl'), `${tampered.join('\n')}\n`, 'utf8')
    await expect(mountService(config)).rejects.toThrow(/Audit chain verification failed/u)
  })
})
