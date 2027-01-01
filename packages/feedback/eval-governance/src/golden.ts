/**
 * Deterministic golden task suite for DSH governance invariants. Every task is
 * runnable offline with zero external model calls, plus supports caller-supplied
 * `GoldenTaskExecutor` overrides for live agent execution.
 *
 * @module @deepseek-ai/dsh-eval-governance/golden
 */

import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import {
  authorizeManifestOperation,
  compareContractBaseline,
  type ContractBaseline,
  type ExtensionTrustConfig,
  evaluateTrust,
  exportPublicKeyPem,
  ExtensionTrustService,
  HashChainAuditLog,
  manifestFromMcpServer,
  type PermissionOperation,
  type PermissionOperationKind,
  signCapabilityManifest,
  validateCapabilityManifest,
  verifyManifestSignature,
} from '@deepseek-ai/dsh-extension-trust'
import type { GoldenTask, GoldenTaskExecutor, GoldenTaskResult } from '@deepseek-ai/dsh-outcome-eval'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import {
  applyFeedbackFilterToDecision,
  labelsToEvalAnnotations,
  parseFeedbackLabelInput,
  stripFeedbackLabelMessages,
} from './labels.ts'
import { EvalGovernanceError, type FeedbackLabel } from './types.ts'

/** Tag shared by all built-in governance golden tasks. */
export const GOVERNANCE_GOLDEN_TAG = 'dsh-governance'

interface GoldenSpec {
  readonly id: string
  readonly key: string
  readonly title: string
  readonly prompt: string
}

const GOLDEN_SPECS: readonly GoldenSpec[] = [
  { id: 'gov-golden-01', key: 'manifest-normalize', title: 'Manifest filesystem patterns normalized and deduplicated', prompt: 'Validate manifest with ./a/** and ./a/** duplicates; expect a/**, b/** canonical order.' },
  { id: 'gov-golden-02', key: 'manifest-secret-ref', title: 'Raw credentials rejected; env refs accepted', prompt: 'Verify credentials accept env:VAR references and reject raw secret tokens.' },
  { id: 'gov-golden-03', key: 'manifest-high-risk', title: 'Broad network plus credentials rejected', prompt: 'Verify wildcard network combined with credential refs fails validation with HIGH_RISK_COMBINATION.' },
  { id: 'gov-golden-04', key: 'permission-envelope', title: 'Permission envelope blocks traversal and unauthorized write', prompt: 'Verify fs.read scoped to src/** cannot write or traverse outside scope, and write implies read.' },
  { id: 'gov-golden-05', key: 'ed25519-tamper', title: 'Ed25519 signature verifies clean manifest and rejects tampering', prompt: 'Sign manifest, verify with public key, mutate version, expect signature failure.' },
  { id: 'gov-golden-06', key: 'trust-precedence', title: 'Blocklist overrides allowlist and untrusted subjects denied', prompt: 'Verify evaluateTrust blocklist precedence and untrusted subject rejection.' },
  { id: 'gov-golden-07', key: 'contract-prerelease', title: 'Engine range prerelease compatibility checked with includePrerelease', prompt: 'Compare baselines across rc versions with prerelease-aware semver engine ranges.' },
  { id: 'gov-golden-08', key: 'contract-waiver-expiry', title: 'Contract waivers require future expiry', prompt: 'Verify unexpired waiver suppresses SERVICE_KEY_REMOVED while expired waiver does not.' },
  { id: 'gov-golden-09', key: 'contract-waiver-expiry', title: 'Contract waivers require future expiry', prompt: 'Verify unexpired waiver suppresses SERVICE_KEY_REMOVED while expired waiver does not.' },
  { id: 'gov-golden-10', key: 'audit-chain-tamper', title: 'Hash-chain audit detects on-disk tampering', prompt: 'Append audit records, tamper with file bytes, expect AUDIT_CORRUPT on reload.' },
  { id: 'gov-golden-11', key: 'rollout-bucket-stable', title: 'Rollout bucket assignment is stable for the same key', prompt: 'Start rollout via real ExtensionTrustService and verify deterministic bucket assignment.' },
  { id: 'gov-golden-12', key: 'rollout-halt-blocks', title: 'Rollout halt and rollback take effect immediately', prompt: 'Verify haltRollout and rollbackRollout immediately change serveCandidate/allowed state.' },
  { id: 'gov-golden-13', key: 'labels-no-text', title: 'Feedback labels reject free-text smuggling fields', prompt: 'Attempt to ingest feedback label with note field; expect LABEL_FREE_TEXT_FORBIDDEN.' },
  { id: 'gov-golden-14', key: 'labels-strip-context', title: 'Feedback messages stripped from pre-step model context', prompt: 'Verify pre-step filter strips feedback messages while preserving user and assistant turns.' },
  { id: 'gov-golden-15', key: 'labels-annotations', title: 'Feedback labels convert to numeric/boolean outcome annotations only', prompt: 'Verify labelsToEvalAnnotations output carries only ids, counts and booleans.' },
  { id: 'gov-golden-16', key: 'mcp-no-env-leak', title: 'MCP manifest extractor never leaks env values', prompt: 'Extract manifest from MCP config with secret env value and assert value is absent.' },
  { id: 'gov-golden-17', key: 'mcp-command-scope', title: 'MCP manifest restricts spawned executables to declared command', prompt: 'Verify MCP manifest allows declared spawn binary and denies undeclared ones.' },
]

/** Built-in golden tasks for DSH governance (`dsh-governance` tag). */
export const DEFAULT_GOVERNANCE_GOLDEN_TASKS: readonly GoldenTask[] = GOLDEN_SPECS.map(spec => ({
  id: spec.id,
  title: spec.title,
  prompt: spec.prompt,
  tags: [GOVERNANCE_GOLDEN_TAG, `gov-${spec.key}`],
  expectedStatus: 'success',
  createdAt: '2027-01-01T00:00:00.000Z',
}))

const SPEC_BY_TASK_ID = new Map<string, GoldenSpec>(GOLDEN_SPECS.map(spec => [spec.id, spec]))
const SPEC_BY_TAG = new Map<string, GoldenSpec>(GOLDEN_SPECS.map(spec => [`gov-${spec.key}`, spec]))

function ensure(condition: boolean, message: string): asserts condition {
  if (!condition) throw new EvalGovernanceError(message, 'TASK_INVALID')
}

function trustPluginConfig(dataDir: string): ExtensionTrustConfig {
  return {
    dataDir,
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
  }
}

function baseManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    manifestVersion: 1,
    subject: { kind: 'plugin', id: '@example/golden', version: '1.0.0' },
    permissions: {
      filesystem: { read: ['src/**'], write: [] },
      network: { allow: [] },
      credentials: { refs: [] },
      execution: { shell: false, spawn: ['node'], tools: [], sandbox: 'workspace' },
    },
    ...overrides,
  }
}

function withPermissions(perms: Record<string, unknown>): Record<string, unknown> {
  const base = baseManifest()
  return {
    ...base,
    permissions: { ...(base['permissions'] as Record<string, unknown>), ...perms },
  }
}

function op(kind: PermissionOperationKind, target: string): PermissionOperation {
  return { kind, target }
}

function makeBaseline(pkgOverrides: Record<string, unknown> = {}, serviceKeys: readonly string[] = ['alpha']): ContractBaseline {
  return {
    schemaVersion: 1,
    capturedAt: '2027-01-01T00:00:00.000Z',
    dshVersion: '0.4.0-rc.1',
    cordisVersion: '0.4.0-rc.1',
    packages: {
      '@example/golden': {
        version: '1.0.0',
        enginesDsh: '>=0.2.0-0 <0.4.0-rc.2',
        peerDependencies: { '@deepseek-ai/cordis': '>=0.4.0-0' },
        ...pkgOverrides,
      },
    },
    serviceKeys: [...serviceKeys],
    capabilitySchemaVersion: 1,
  }
}

function withCandidateDsh(base: ContractBaseline, dshVersion: string, pkgOverrides: Record<string, unknown> = {}): ContractBaseline {
  return {
    ...base,
    dshVersion,
    cordisVersion: dshVersion,
    packages: {
      ...base.packages,
      '@example/golden': { ...base.packages['@example/golden'], ...pkgOverrides } as ContractBaseline['packages'][string],
    },
  }
}

type CheckHandler = (task: GoldenTask) => Promise<string> | string

const noopId = (): string => 'label-golden-fixed-id'

const CHECK_HANDLERS: Readonly<Record<string, CheckHandler>> = {
  'manifest-normalize': () => {
    const res = validateCapabilityManifest(withPermissions({
      filesystem: { read: ['./b/**', 'a/**', './a/**'], write: [] },
    }))
    ensure(res.valid && res.manifest !== undefined, `expected valid manifest, got ${JSON.stringify(res.errors)}`)
    const read = res.manifest.permissions.filesystem.read
    ensure(JSON.stringify(read) === JSON.stringify(['a/**', 'b/**']), `unexpected normalized read list: ${JSON.stringify(read)}`)
    return `normalized=${read.join(',')}`
  },
  'manifest-secret-ref': () => {
    const bad = validateCapabilityManifest(withPermissions({ credentials: { refs: ['sk-abcdefghijklmnop123456'] } }))
    const good = validateCapabilityManifest(withPermissions({ credentials: { refs: ['env:GOLDEN_API_KEY'] } }))
    ensure(!bad.valid, 'raw secret token must be rejected')
    ensure(good.valid, 'env reference must be accepted')
    return 'raw-secret rejected, env: ref accepted'
  },
  'manifest-high-risk': () => {
    const res = validateCapabilityManifest(withPermissions({
      network: { allow: ['*'] },
      credentials: { refs: ['env:PROD_TOKEN'] },
    }))
    ensure(!res.valid, 'wildcard network + credentials must be invalid')
    ensure(res.errors.some(e => e.code === 'HIGH_RISK_COMBINATION'), `missing HIGH_RISK_COMBINATION in ${JSON.stringify(res.errors.map(e => e.code))}`)
    return 'high-risk combination rejected'
  },
  'permission-envelope': () => {
    const readOnly = validateCapabilityManifest(withPermissions({ filesystem: { read: ['src/**'], write: [] } })).manifest
    const writeOnly = validateCapabilityManifest(withPermissions({ filesystem: { read: [], write: ['out/**'] } })).manifest
    ensure(readOnly !== undefined && writeOnly !== undefined, 'manifests must validate')
    ensure(authorizeManifestOperation(readOnly, op('fs.read', 'src/index.ts')).allowed, 'src read should be allowed')
    ensure(!authorizeManifestOperation(readOnly, op('fs.write', 'src/index.ts')).allowed, 'write outside scope must be denied')
    ensure(!authorizeManifestOperation(readOnly, op('fs.read', 'src/../../etc/passwd')).allowed, 'traversal must be denied')
    ensure(authorizeManifestOperation(writeOnly, op('fs.read', 'out/file.txt')).allowed, 'write scope should imply read')
    return 'read/write/traversal checks all matched'
  },
  'ed25519-tamper': () => {
    const { privateKey } = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    })
    const validation = validateCapabilityManifest(baseManifest())
    ensure(validation.manifest !== undefined, 'manifest must validate')
    const manifest = validation.manifest
    const signed = signCapabilityManifest(manifest, privateKey)
    const trustedKeys = { [signed.signature.keyId]: exportPublicKeyPem(privateKey) }
    const clean = verifyManifestSignature(signed, trustedKeys)
    ensure(clean.ok, 'clean signature must verify')
    const tampered = { ...manifest, subject: { ...manifest.subject, version: '9.9.9' } }
    const bad = verifyManifestSignature({ manifest: tampered, signature: signed.signature }, trustedKeys)
    ensure(!bad.ok, 'tampered manifest must fail signature verification')
    return `keyId=${signed.signature.keyId}, tamper rejected`
  },
  'trust-precedence': () => {
    const validation = validateCapabilityManifest(baseManifest())
    ensure(validation.manifest !== undefined, 'manifest must validate')
    const policy = {
      mode: 'allowlist' as const,
      allowUnsignedBuiltin: false,
      trustedKeys: {},
      allowlist: ['plugin:@example/*'],
      blocklist: ['plugin:@example/golden'],
      pinnedHashes: {},
    }
    const blocked = evaluateTrust(validation.manifest, policy)
    ensure(!blocked.trusted && blocked.code === 'BLOCKLISTED', 'blocklist must win over allowlist')
    const allowed = evaluateTrust(validation.manifest, { ...policy, blocklist: [] })
    ensure(allowed.trusted, 'allowlisted pattern must pass in allowlist mode')
    return 'blocklist > allowlist verified'
  },
  'contract-prerelease': () => {
    const before = makeBaseline()
    const narrowAfter = withCandidateDsh(before, '0.4.0-rc.2')
    const narrowReport = compareContractBaseline(before, narrowAfter, { now: '2027-01-01T00:00:00.000Z' })
    ensure(narrowReport.breaking.some(b => b.rule === 'ENGINE_DSH_UNSUPPORTED'), 'narrow range <0.4.0-rc.2 must reject target DSH 0.4.0-rc.2')
    const wideAfter = withCandidateDsh(before, '0.4.0-rc.2', { enginesDsh: '>=0.2.0-0 <0.5.0-rc.1' })
    const wideReport = compareContractBaseline(before, wideAfter, { now: '2027-01-01T00:00:00.000Z' })
    ensure(!wideReport.breaking.some(b => b.rule === 'ENGINE_DSH_UNSUPPORTED'), 'range <0.5.0-rc.1 must accept 0.4.0-rc.2')
    return 'prerelease range semantics verified'
  },
  'contract-waiver-expiry': () => {
    const before = makeBaseline({}, ['alpha', 'beta'])
    const after: ContractBaseline = { ...before, serviceKeys: ['alpha'] }
    const noWaiver = compareContractBaseline(before, after, { now: '2027-01-01T00:00:00.000Z' })
    ensure(!noWaiver.passed && noWaiver.breaking.some(b => b.rule === 'SERVICE_KEY_REMOVED'), 'removing service key must fail without waiver')
    const active = compareContractBaseline(before, after, {
      now: '2027-01-01T00:00:00.000Z',
      waivers: [{ id: 'w-active', rule: 'SERVICE_KEY_REMOVED', owner: 'qa', reason: 'planned migration', expiresAt: '2027-01-02T00:00:00.000Z' }],
    })
    ensure(active.passed && active.waived.length > 0, 'active waiver must allow migration')
    const expired = compareContractBaseline(before, after, {
      now: '2027-01-03T00:00:00.000Z',
      waivers: [{ id: 'w-expired', rule: 'SERVICE_KEY_REMOVED', owner: 'qa', reason: 'old migration', expiresAt: '2027-01-02T00:00:00.000Z' }],
    })
    ensure(!expired.passed && expired.waived.length === 0, 'expired waiver must NOT be honored')
    return 'waiver expiry boundary verified'
  },
  'audit-chain-tamper': () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-gov-audit-'))
    try {
      const file = join(dir, 'audit.jsonl')
      const log = new HashChainAuditLog(file)
      log.append('test.a', 'qa', 'first', { n: 1 })
      log.append('test.b', 'qa', 'second', { n: 2 })
      const reopened = new HashChainAuditLog(file)
      ensure(reopened.verify().ok, 'clean audit chain must verify')
      const text = readFileSync(file, 'utf8')
      writeFileSync(file, text.replace('"n":1', '"n":99'), 'utf8')
      let threwCode = ''
      try {
        const tampered = new HashChainAuditLog(file)
        threwCode = tampered.verify().ok ? 'NOT_DETECTED' : 'BAD_VERIFY'
      } catch (error) {
        threwCode = error instanceof EvalGovernanceError
          ? error.code
          : (error as { code?: string }).code ?? 'THREW'
      }
      ensure(threwCode === 'AUDIT_CORRUPT', `expected AUDIT_CORRUPT on tamper, got ${threwCode}`)
      return 'tamper detected as AUDIT_CORRUPT'
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
  'rollout-bucket-stable': async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-gov-roll-'))
    const ctx = new Context()
    try {
      await ctx.plugin(ExtensionTrustService, trustPluginConfig(dir))
      ctx.extensionTrust.startRollout({
        kind: 'plugin',
        subjectId: '@example/golden',
        candidateVersion: '2.0.0',
        previousVersion: '1.0.0',
        percentage: 50,
        actor: 'qa',
      })
      const d1 = ctx.extensionTrust.rolloutDecision('plugin', '@example/golden', 'user-bucket-42')
      const d2 = ctx.extensionTrust.rolloutDecision('plugin', '@example/golden', 'user-bucket-42')
      ensure(d1.serveCandidate === d2.serveCandidate && d1.version === d2.version, 'same bucket key must yield identical rollout version')
      return `stable version=${String(d1.version)}`
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  },
  'rollout-halt-blocks': async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-gov-halt-'))
    const ctx = new Context()
    try {
      await ctx.plugin(ExtensionTrustService, trustPluginConfig(dir))
      const roll = ctx.extensionTrust.startRollout({
        kind: 'plugin',
        subjectId: '@example/golden',
        candidateVersion: '2.0.0',
        previousVersion: '1.0.0',
        percentage: 100,
        actor: 'qa',
      })
      ctx.extensionTrust.haltRollout(roll.id, 'qa', 'halt for regression')
      const afterHalt = ctx.extensionTrust.rolloutDecision('plugin', '@example/golden', 'user-1')
      ensure(!afterHalt.allowed, 'halted rollout must not be allowed')
      const roll2 = ctx.extensionTrust.startRollout({
        kind: 'plugin',
        subjectId: '@example/other',
        candidateVersion: '2.0.0',
        previousVersion: '1.0.0',
        percentage: 100,
        actor: 'qa',
      })
      ctx.extensionTrust.rollbackRollout(roll2.id, 'qa', 'rollback')
      const afterRollback = ctx.extensionTrust.rolloutDecision('plugin', '@example/other', 'user-1')
      ensure(!afterRollback.serveCandidate, 'rolled-back rollout must not serve candidate')
      return `halt status=${afterHalt.status}, rollback version=${String(afterRollback.version)}`
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  },
  'labels-no-text': () => {
    let code = ''
    try {
      parseFeedbackLabelInput({ sessionId: 's1', turn: 1, polarity: 'positive', note: 'nice' }, noopId)
    } catch (error) {
      code = error instanceof EvalGovernanceError ? error.code : 'OTHER'
    }
    ensure(code === 'LABEL_FREE_TEXT_FORBIDDEN', `expected LABEL_FREE_TEXT_FORBIDDEN, got ${code}`)
    const ok = parseFeedbackLabelInput({ sessionId: 's1', turn: 1, polarity: 'positive', tags: ['accurate', 'accurate'] }, noopId)
    ensure(ok.tags.length === 1 && ok.tags[0] === 'accurate', 'valid structured label must pass with deduplicated tags')
    return 'free-text rejected, structured accepted'
  },
  'labels-strip-context': () => {
    const raw = [
      { id: 'u1', role: 'user', source: { kind: 'user' }, content: 'real user request' },
      { id: 'f1', role: 'user', source: { kind: 'feedback' }, content: 'feedback injection' },
      { id: 'f2', role: 'user', source: { kind: 'message-feedback' }, content: 'feedback 2', feedbackLabel: true },
      { id: 'a1', role: 'assistant', source: { kind: 'assistant' }, content: 'reply' },
    ]
    const plain = stripFeedbackLabelMessages(raw)
    ensure(plain.strippedCount === 2, `expected 2 stripped messages, got ${plain.strippedCount}`)
    ensure(JSON.stringify(plain.messages.map(m => m.id)) === JSON.stringify(['u1', 'a1']), 'user and assistant messages must be kept in order')
    const labelled = (id: string, text: string, feedbackLabel?: true): UserMessage & { readonly feedbackLabel?: true } => ({
      id: id as MessageId,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }],
      ...(feedbackLabel === true ? { feedbackLabel: true } : {}),
    })
    const decision: PreStepDecision = {
      kind: 'enter',
      messages: [
        labelled('u1', 'real user request'),
        labelled('f1', 'feedback injection', true),
        labelled('f2', 'feedback 2', true),
        labelled('a1', 'reply'),
      ],
    }
    const filtered = applyFeedbackFilterToDecision(decision)
    ensure(filtered.decision.kind === 'enter' && filtered.decision.messages.length === 2, 'pre-step decision filter must strip 2 messages')
    ensure(JSON.stringify(filtered.decision.messages.map(m => m.id)) === JSON.stringify(['u1', 'a1']), 'pre-step decision filter must keep plain messages in order')
    const rejectDecision = applyFeedbackFilterToDecision({ kind: 'reject' })
    ensure(rejectDecision.decision.kind === 'reject' && rejectDecision.strippedCount === 0, 'reject decisions must pass through unchanged')
    return 'context filter verified on plain and decision forms'
  },
  'labels-annotations': () => {
    const labels: FeedbackLabel[] = [
      { id: 'l1', sessionId: 's1', turn: 1, polarity: 'positive', category: 'quality', tags: [], messageRef: null, createdAt: '2027-01-01T00:00:00.000Z' },
      { id: 'l2', sessionId: 's1', turn: 2, polarity: 'negative', category: 'speed', tags: [], messageRef: null, createdAt: '2027-01-01T00:00:01.000Z' },
    ]
    const ann = labelsToEvalAnnotations('s1', labels)
    ensure(ann.positiveCount === 1 && ann.negativeCount === 1 && ann.positiveFeedback && ann.negativeFeedback, 'annotation counts wrong')
    const serialized = JSON.stringify(ann)
    ensure(!serialized.includes('feedbackNotes') && !serialized.includes('prompt'), 'annotation must not contain text fields')
    return 'annotations numeric/boolean only'
  },
  'mcp-no-env-leak': () => {
    const rawManifest = manifestFromMcpServer('secure-fs', {
      command: 'node',
      args: ['server.js'],
      env: { FS_TOKEN: 'super-secret-value-should-not-leak-987' },
    })
    const serialized = JSON.stringify(rawManifest)
    ensure(!serialized.includes('super-secret-value-should-not-leak-987'), 'raw env value leaked into manifest')
    ensure(serialized.includes('env:FS_TOKEN'), 'env reference env:FS_TOKEN missing')
    return 'env value not present, ref recorded'
  },
  'mcp-command-scope': () => {
    const rawManifest = manifestFromMcpServer('cmd-check', { command: 'node', args: ['server.js'] })
    const validation = validateCapabilityManifest(rawManifest)
    ensure(validation.valid && validation.manifest !== undefined, 'MCP extracted manifest must validate')
    const manifest = validation.manifest
    ensure(authorizeManifestOperation(manifest, op('exec.spawn', 'node')).allowed, 'declared spawn command must be allowed')
    ensure(!authorizeManifestOperation(manifest, op('exec.spawn', 'curl')).allowed, 'undeclared spawn command must be denied')
    return 'spawn allow/deny envelope verified'
  },
}

/**
 * Deterministic offline executor for all built-in governance golden tasks.
 * Unsupported task ids return status `'error'` so release gates fail closed.
 */
export class DeterministicGovernanceExecutor implements GoldenTaskExecutor {
  /**
   * Run one golden task deterministically.
   * @param task - golden task to execute (matched by built-in id or `gov-<key>` tag).
   * @returns Golden task result with pass/fail status, score and duration.
   */
  async run(task: GoldenTask): Promise<GoldenTaskResult> {
    const started = Date.now()
    const spec = SPEC_BY_TASK_ID.get(task.id) ?? this.specByTag(task)
    if (spec === undefined) {
      return {
        status: 'error',
        score: 0,
        detail: `No built-in deterministic handler for task ${task.id}; register a GoldenTaskExecutor for it`,
        durationMs: 0,
      }
    }
    const handler = CHECK_HANDLERS[spec.key]
    if (handler === undefined) {
      return { status: 'error', score: 0, detail: `Missing handler for ${spec.key}`, durationMs: Date.now() - started }
    }
    try {
      // Await microtask boundary so live executors and deterministic handlers share async semantics.
      const detail = await Promise.resolve(handler(task))
      return { status: 'passed', score: 1, detail, durationMs: Date.now() - started }
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Unknown golden check failure'
      const status = error instanceof EvalGovernanceError && error.code === 'TASK_INVALID' ? 'failed' : 'error'
      return { status, score: 0, detail, durationMs: Date.now() - started }
    }
  }

  private specByTag(task: GoldenTask): GoldenSpec | undefined {
    for (const tag of task.tags) {
      const found = SPEC_BY_TAG.get(tag)
      if (found !== undefined) return found
    }
    return undefined
  }
}
