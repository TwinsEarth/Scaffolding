/**
 * Skill distillation and lifecycle (v3.4.8 Beta P1-5).
 *
 * Extracts candidate SKILL.md files only from successful sessions, stores them in a
 * candidate area, requires static checks plus sandbox evaluation plus explicit human
 * approval before publishing to a project or user skill root, and supports versioned
 * rollback, gray rollout, usage stats, duplicate merge, and deprecation.
 * Candidates are never auto-published.
 * @module @deepseek-ai/dsh-skill-learning
 */
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import z from '@deepseek-ai/schemastery'

/**
 * Evidence extracted from a successful session.
 */
export interface SessionEvidence {
  readonly sessionId: string
  /** Goal was completed in this session. */
  readonly goalCompleted: boolean
  /** Verification/tests passed in this session. */
  readonly testsPassed: boolean
  /** User gave positive feedback. */
  readonly positiveFeedback: boolean
  /** Unresolved errors remaining at session end; must be empty. */
  readonly unresolvedErrors?: readonly string[]
}

/**
 * Draft skill distilled from session evidence.
 */
export interface SkillDraft {
  readonly name: string
  readonly description: string
  readonly whenToUse: string
  readonly platforms: readonly string[]
  readonly requires: readonly string[]
  readonly loadConditions: readonly string[]
  readonly owner: string
  readonly body: string
  readonly version?: string
}

/**
 * Structured frontmatter of a candidate SKILL.md.
 */
export interface SkillFrontmatter {
  readonly name: string
  readonly description: string
  readonly whenToUse: string
  readonly platforms: readonly string[]
  readonly requires: readonly string[]
  readonly loadConditions: readonly string[]
  readonly version: string
  readonly owner: string
  readonly evidence: readonly string[]
}

/**
 * Lifecycle status of a skill candidate.
 */
export type CandidateStatus = 'candidate' | 'static-passed' | 'evaluated' | 'published' | 'merged' | 'deprecated'

/**
 * Durable record of a candidate skill.
 */
export interface SkillCandidateRecord {
  readonly id: string
  readonly name: string
  readonly slug: string
  readonly version: string
  readonly draft: SkillDraft
  readonly evidence: SessionEvidence
  readonly status: CandidateStatus
  readonly createdAt: string
  readonly updatedAt: string
  readonly candidateFile: string
  readonly staticChecks?: { readonly passed: boolean; readonly issues: readonly string[]; readonly at: string } | undefined
  readonly evaluation?: { readonly passed: boolean; readonly report: string; readonly at: string; readonly evaluator: string } | undefined
  readonly published?: { readonly target: 'project' | 'user'; readonly path: string; readonly version: string; readonly publishedAt: string; readonly rolloutPercent: number } | undefined
  readonly mergedInto?: string | undefined
  readonly duplicateOf?: readonly string[] | undefined
}

/**
 * Configuration for the skill learning service.
 */
export interface SkillLearningConfig {
  /** State and candidate storage; defaults under `.scaffold/skill-learning`. */
  dataDir?: string
  /** Project skill root where approved candidates may publish. */
  projectSkillRoot?: string
  /** User skill root where approved candidates may publish. */
  userSkillRoot?: string
  /** Optional command run inside a sandbox directory to evaluate a candidate skill; exit 0 passes. */
  evaluationCommand?: string
  /** Duplicate similarity threshold in [0, 1] (default 0.72). */
  duplicateThreshold?: number
}

/**
 * Sandbox evaluation seam a candidate must pass before publication.
 */
export interface SkillSandboxEvaluator {
  readonly id: string
  evaluate(candidate: {
    readonly name: string
    readonly version: string
    readonly markdown: string
  }): Promise<{ readonly passed: boolean; readonly report: string }>
}

/**
 * Record of a published skill version.
 */
export interface PublishedSkill {
  name: string
  target: 'project' | 'user'
  version: string
  path: string
  publishedAt: string
  rolloutPercent: number
  deprecated: boolean
  usageCount: number
  grayDenyHit?: boolean | undefined
}

interface StoredState {
  candidates: SkillCandidateRecord[]
  published: PublishedSkill[]
  versions: Array<{ name: string; target: 'project' | 'user'; version: string; backupFile: string; createdAt: string }>
}

/**
 * Error raised for skill distillation, validation, or lifecycle failures.
 */
export class SkillLearningError extends HarnessError {
  constructor(code: string, message: string) { super(message, code); this.name = 'SkillLearningError' }
}

declare module '@deepseek-ai/cordis' {
  interface Context { skillLearning: SkillLearningService }
  interface Events {
    /** Emitted on candidate extraction, evaluation, publish, merge, deprecation, and rollback. @mode emit
     * @param event - The lifecycle event payload.
     */
    'skill-learning/event'(event: { readonly at: string; readonly type: string; readonly id?: string; readonly name?: string; readonly detail?: string }): void
  }
}

function nowIso(): string { return new Date().toISOString() }
function sha(text: string): string { return createHash('sha256').update(text).digest('hex').slice(0, 12) }

function yamlScalar(value: unknown): string {
  if (Array.isArray(value)) return `\n${value.map(item => `  - ${JSON.stringify(String(item))}`).join('\n')}`
  return JSON.stringify(value)
}

/**
 * Render a SKILL.md with structured frontmatter and markdown body.
 * @param frontmatter - Structured skill frontmatter.
 * @param body - Skill body markdown.
 * @returns The resulting string.
 */
export function renderSkillMarkdown(frontmatter: SkillFrontmatter, body: string): string {
  const lines = ['---']
  for (const key of ['name', 'description', 'whenToUse', 'platforms', 'requires', 'loadConditions', 'version', 'owner', 'evidence'] as const) {
    lines.push(`${key}: ${yamlScalar(frontmatter[key])}`)
  }
  lines.push('---', '', body.trim(), '')
  return lines.join('\n')
}

function normalizeWords(text: string): Set<string> {
  const words = text.toLowerCase().replaceAll(/[^a-z0-9\u4e00-\u9fff]+/gu, ' ').split(/\s+/u).filter(word => word.length > 1)
  return new Set(words)
}

function similarity(left: string, right: string): number {
  const a = normalizeWords(left); const b = normalizeWords(right)
  if (a.size === 0 && b.size === 0) return 1
  if (a.size === 0 || b.size === 0) return 0
  let common = 0
  for (const word of a) if (b.has(word)) common += 1
  return common / (a.size + b.size - common)
}

/**
 * SkillLearningService service (see package README for the full contract).
 */
export class SkillLearningService extends Service {
  static Config: z<SkillLearningConfig> = z.object({
    dataDir: z.string().default(''),
    projectSkillRoot: z.string().default(''),
    userSkillRoot: z.string().default(''),
    evaluationCommand: z.string().default(''),
    duplicateThreshold: z.number().default(0.72),
  })

  /**
   * Directory holding candidates, versions, and usage statistics.
   */
  readonly dataDir: string
  /**
   * Quarantine directory for candidate skills.
   */
  readonly candidateRoot: string
  /**
   * Project-level skill root candidates publish to.
   */
  readonly projectSkillRoot: string
  /**
   * User-level skill root candidates publish to.
   */
  readonly userSkillRoot: string
  private readonly config: SkillLearningConfig
  private readonly threshold: number
  private state: StoredState

  constructor(ctx: Context, config: SkillLearningConfig = {}) {
    super(ctx, 'skillLearning')
    this.config = config
    this.dataDir = resolve(config.dataDir && config.dataDir.trim() !== '' ? config.dataDir : join(process.cwd(), '.scaffold', 'skill-learning'))
    this.candidateRoot = join(this.dataDir, 'candidates')
    this.projectSkillRoot = resolve(config.projectSkillRoot && config.projectSkillRoot.trim() !== '' ? config.projectSkillRoot : join(this.dataDir, 'roots', 'project'))
    this.userSkillRoot = resolve(config.userSkillRoot && config.userSkillRoot.trim() !== '' ? config.userSkillRoot : join(this.dataDir, 'roots', 'user'))
    this.threshold = config.duplicateThreshold ?? 0.72
    mkdirSync(this.candidateRoot, { recursive: true })
    mkdirSync(this.projectSkillRoot, { recursive: true })
    mkdirSync(this.userSkillRoot, { recursive: true })
    this.state = this.load()
  }

  private stateFile(): string { return join(this.dataDir, 'state.json') }
  private load(): StoredState {
    try {
      const parsed = JSON.parse(readFileSync(this.stateFile(), 'utf8')) as Partial<StoredState>
      return {
        candidates: Array.isArray(parsed.candidates) ? parsed.candidates : [],
        published: Array.isArray(parsed.published) ? parsed.published : [],
        versions: Array.isArray(parsed.versions) ? parsed.versions : [],
      }
    } catch { return { candidates: [], published: [], versions: [] } }
  }
  private persist(): void {
    const tmp = `${this.stateFile()}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8')
    renameSync(tmp, this.stateFile())
  }
  private emit(type: string, extra: { id?: string; name?: string; detail?: string } = {}): void {
    this.ctx.emit('skill-learning/event', { at: nowIso(), type, ...extra })
  }
  private rootFor(target: 'project' | 'user'): string { return target === 'project' ? this.projectSkillRoot : this.userSkillRoot }
  private get(id: string): SkillCandidateRecord {
    const found = this.state.candidates.find(candidate => candidate.id === id || candidate.name === id)
    if (found === undefined) throw new SkillLearningError('CANDIDATE_NOT_FOUND', `Skill candidate ${id} was not found.`)
    return found
  }
  private replace(updated: SkillCandidateRecord): void {
    const index = this.state.candidates.findIndex(candidate => candidate.id === updated.id)
    this.state.candidates[index] = { ...updated, updatedAt: nowIso() }
    this.persist()
  }

  /**
   * Success gate: goal completed, tests passed, positive feedback, and zero unresolved errors.
   * @param evidence - evidence parameter.
   * @returns The method result.
   */
  isSuccessfulSession(evidence: SessionEvidence): { ok: boolean; reasons: string[] } {
    const reasons: string[] = []
    if (!evidence.goalCompleted) reasons.push('goal-not-completed')
    if (!evidence.testsPassed) reasons.push('tests-not-passed')
    if (!evidence.positiveFeedback) reasons.push('no-positive-feedback')
    if ((evidence.unresolvedErrors ?? []).length > 0) reasons.push('unresolved-errors')
    return { ok: reasons.length === 0, reasons }
  }

  /**
   * Extract a candidate SKILL.md from a successful session into the candidate area.
   * Unsuccessful sessions are refused; nothing is published to any skill root.
   * @param evidence - evidence parameter.
   * @param draft - draft parameter.
   * @returns The method result.
   */
  extractCandidate(evidence: SessionEvidence, draft: SkillDraft): SkillCandidateRecord {
    const gate = this.isSuccessfulSession(evidence)
    if (!gate.ok) throw new SkillLearningError('SESSION_NOT_SUCCESSFUL', `Session ${evidence.sessionId} is not eligible for skill extraction: ${gate.reasons.join(', ')}`)
    const version = draft.version ?? '0.1.0'
    const slug = `${draft.name}-${sha(`${evidence.sessionId}:${draft.name}:${Date.now()}:${Math.random()}`)}`
    const dir = join(this.candidateRoot, slug)
    mkdirSync(dir, { recursive: true })
    const frontmatter: SkillFrontmatter = {
      name: draft.name, description: draft.description, whenToUse: draft.whenToUse, platforms: [...draft.platforms],
      requires: [...draft.requires], loadConditions: [...draft.loadConditions], version, owner: draft.owner,
      evidence: [`session:${evidence.sessionId}`, `goalCompleted:${String(evidence.goalCompleted)}`, `testsPassed:${String(evidence.testsPassed)}`, `positiveFeedback:${String(evidence.positiveFeedback)}`],
    }
    const markdown = renderSkillMarkdown(frontmatter, draft.body)
    const file = join(dir, 'SKILL.md')
    writeFileSync(file, markdown, 'utf8')
    const record: SkillCandidateRecord = {
      id: slug, name: draft.name, slug, version, draft: { ...draft, version }, evidence, status: 'candidate',
      createdAt: nowIso(), updatedAt: nowIso(), candidateFile: file,
    }
    this.state.candidates.push(record)
    this.persist()
    this.emit('candidate-extracted', { id: slug, name: draft.name })
    return record
  }

  /**
   * Static validation of frontmatter, body content, secrets, and dangerous instructions.
   * @param id - id parameter.
   * @returns The method result.
   */
  runStaticChecks(id: string): { passed: boolean; issues: string[] } {
    const record = this.get(id)
    const markdown = readFileSync(record.candidateFile, 'utf8')
    const issues: string[] = []
    if (!/^---\n/u.test(markdown)) issues.push('missing-frontmatter')
    for (const field of ['name', 'description', 'whenToUse', 'platforms', 'requires', 'loadConditions', 'version', 'owner', 'evidence']) {
      if (!new RegExp(`^${field}:`, 'mu').test(markdown)) issues.push(`missing-${field}`)
    }
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(record.name)) issues.push('name-not-kebab-case')
    if (record.draft.description.trim().length < 8) issues.push('description-too-short')
    if (record.draft.whenToUse.trim().length < 4) issues.push('whenToUse-too-short')
    if (record.draft.body.trim().length < 10) issues.push('body-too-short')
    if (record.draft.platforms.length === 0) issues.push('missing-platforms')
    if (record.draft.loadConditions.length === 0) issues.push('missing-loadConditions')
    if (!record.draft.owner.trim()) issues.push('missing-owner')
    const secretPatterns = [
      /AKIA[0-9A-Z]{16}/u, /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u,
      /\bghp_[A-Za-z0-9]{20,}/u, /\bsk-[A-Za-z0-9]{20,}/u, /password\s*[:=]\s*\S+/iu,
    ]
    for (const pattern of secretPatterns) if (pattern.test(markdown)) { issues.push('secret-like-content'); break }
    const dangerPatterns = [
      /rm\s+-rf\s+\/(?:\s|$)/u, /curl\s+[^\n|]+\|\s*(?:sh|bash)/iu,
      /chmod\s+777\s+\//u, /disable\s+(?:sandbox|firewall|approval)/iu,
    ]
    for (const pattern of dangerPatterns) if (pattern.test(markdown)) { issues.push('dangerous-instruction'); break }
    const passed = issues.length === 0
    let status: CandidateStatus
    if (!passed) status = 'candidate'
    else if (record.evaluation?.passed === true) status = 'evaluated'
    else status = 'static-passed'
    this.replace({ ...record, status, staticChecks: { passed, issues, at: nowIso() } })
    this.emit('static-check', { id: record.id, name: record.name, detail: passed ? 'passed' : issues.join(',') })
    return { passed, issues }
  }

  /**
   * Run sandbox evaluation. Static checks must pass first; failure cannot be published.
   * @param id - id parameter.
   * @param evaluator - evaluator parameter.
   * @returns The method result.
   */
  async runSandboxEvaluation(id: string, evaluator?: SkillSandboxEvaluator): Promise<{ passed: boolean; report: string }> {
    const record = this.get(id)
    if (record.staticChecks?.passed !== true) throw new SkillLearningError('STATIC_CHECKS_REQUIRED', 'Static checks must pass before sandbox evaluation.')
    const markdown = readFileSync(record.candidateFile, 'utf8')
    let result: { passed: boolean; report: string }
    let evaluatorId = 'injected'
    if (evaluator !== undefined) {
      evaluatorId = evaluator.id
      result = await evaluator.evaluate({ name: record.name, version: record.version, markdown })
    } else if (this.config.evaluationCommand !== undefined && this.config.evaluationCommand.trim() !== '') {
      evaluatorId = 'command-sandbox'
      result = await this.runCommandEvaluation(record, markdown)
    } else {
      throw new SkillLearningError('EVALUATOR_REQUIRED', 'No sandbox evaluator or evaluationCommand is configured.')
    }
    const passed =  result.passed
    this.replace({ ...record, status: passed ? 'evaluated' : 'static-passed', evaluation: { passed, report: result.report, at: nowIso(), evaluator: evaluatorId } })
    this.emit('sandbox-evaluated', { id: record.id, name: record.name, detail: passed ? 'passed' : 'failed' })
    return { passed, report: result.report }
  }

  private async runCommandEvaluation(record: SkillCandidateRecord, markdown: string): Promise<{ passed: boolean; report: string }> {
    const { spawn } = await import('node:child_process')
    const dir = join(this.dataDir, 'eval-sandboxes', `${record.slug}-${Date.now()}`)
    mkdirSync(join(dir, 'skills', record.name), { recursive: true })
    writeFileSync(join(dir, 'skills', record.name, 'SKILL.md'), markdown, 'utf8')
    return await new Promise((resolvePromise) => {
      const command = this.config.evaluationCommand ?? ''
      const child = spawn('/bin/sh', ['-c', command], {
        cwd: dir,
        env: {
          ...process.env, SKILL_DIR: join(dir, 'skills', record.name),
          SKILL_MD: join(dir, 'skills', record.name, 'SKILL.md'),
        },
      })
      let output = ''
      child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8') })
      child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString('utf8') })
      child.on('error', (error) => { resolvePromise({ passed: false, report: String(error) }) })
      child.on('close', (code) => {
        resolvePromise({ passed: code === 0, report: output.slice(-4000) || `exit ${String(code)}` })
      })
    })
  }

  /**
   * Publish a candidate only after static checks, sandbox evaluation, and explicit human approval.
   * @param id - candidate id or name.
   * @param request - target root, approving human, explicit approval flag, and initial gray percentage.
   * @returns The method result.
   */
  approveAndPublish(id: string, request: { readonly target: 'project' | 'user'; readonly approvedBy: string; readonly approved: boolean; readonly rolloutPercent?: number }): SkillCandidateRecord {
    const record = this.get(id)
    if (!request.approved || request.approvedBy.trim() === '') throw new SkillLearningError('HUMAN_APPROVAL_REQUIRED', 'Publishing a skill requires explicit human approval.')
    if (record.staticChecks?.passed !== true) throw new SkillLearningError('STATIC_CHECKS_REQUIRED', 'Candidate has not passed static checks.')
    if (record.evaluation?.passed !== true) throw new SkillLearningError('EVALUATION_REQUIRED', 'Candidate has not passed sandbox evaluation.')
    const root = this.rootFor(request.target)
    const targetDir = join(root, record.name)
    const targetFile = join(targetDir, 'SKILL.md')
    const markdown = readFileSync(record.candidateFile, 'utf8')
    if (existsSync(targetFile)) {
      const existingMarkdown = readFileSync(targetFile, 'utf8')
      if (existingMarkdown === markdown) throw new SkillLearningError('ALREADY_PUBLISHED', `Skill ${record.name} already has identical content in ${request.target}.`)
      const backupDir = join(root, '.skill-learning', 'versions', record.name)
      mkdirSync(backupDir, { recursive: true })
      const currentVersion = this.state.published.find(item => item.name === record.name && item.target === request.target && !item.deprecated)?.version ?? 'unversioned'
      const backupFile = join(backupDir, `${currentVersion}-${Date.now()}.md`)
      cpSync(targetFile, backupFile)
      this.state.versions.push({ name: record.name, target: request.target, version: currentVersion, backupFile, createdAt: nowIso() })
    }
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(targetFile, markdown, 'utf8')
    writeFileSync(join(targetDir, '.skill-learning-managed.json'), JSON.stringify({ name: record.name, version: record.version, approvedBy: request.approvedBy }, null, 2), 'utf8')
    const rollout = Math.max(0, Math.min(100, Math.round(request.rolloutPercent ?? 100)))
    const existing = this.state.published.find(item => item.name === record.name && item.target === request.target && !item.deprecated)
    if (existing !== undefined) {
      existing.deprecated = true
    }
    this.state.published.push({
      name: record.name, target: request.target, version: record.version, path: targetDir,
      publishedAt: nowIso(), rolloutPercent: rollout, deprecated: false, usageCount: 0,
    })
    const updated: SkillCandidateRecord = { ...record, status: 'published', published: { target: request.target, path: targetDir, version: record.version, publishedAt: nowIso(), rolloutPercent: rollout } }
    this.replace(updated)
    this.emit('published', { id: record.id, name: record.name, detail: `${request.target}@${record.version}` })
    return updated
  }

  /**
   * Deterministic gray rollout check for a published skill.
   * @param name - name parameter.
   * @param rolloutKey - rolloutKey parameter.
   * @param target - target parameter.
   * @returns The method result.
   */
  isRolledOut(name: string, rolloutKey: string, target: 'project' | 'user' = 'project'): boolean {
    const published = this.activePublished(name, target)
    if (published === undefined || published.deprecated) return false
    if (published.rolloutPercent >= 100) return true
    if (published.rolloutPercent <= 0) return false
    const bucket = parseInt(sha(`${name}:${rolloutKey}`).slice(0, 4), 16) % 100
    return bucket < published.rolloutPercent
  }

  private activePublished(name: string, target?: 'project' | 'user'): PublishedSkill | undefined {
    return this.state.published.find(item => item.name === name && !item.deprecated && (target === undefined || item.target === target))
  }

  /**
   * Record one skill reuse and return the new count.
   * @param name - name parameter.
   * @param sessionId - sessionId parameter.
   * @returns The method result.
   */
  recordUsage(name: string, sessionId: string): number {
    const published = this.activePublished(name)
    if (published === undefined) throw new SkillLearningError('SKILL_NOT_PUBLISHED', `Skill ${name} is not active.`)
    published.usageCount += 1
    this.persist()
    this.emit('usage', { name, detail: sessionId })
    return published.usageCount
  }

  /**
   * Detect duplicate candidates/published skills by normalized name or description similarity.
   * @returns The method result.
   */
  detectDuplicates(): Array<{ ids: string[]; names: string[]; similarity: number }> {
    const items = this.state.candidates.filter(item => item.status !== 'merged')
    const groups: Array<{ ids: string[]; names: string[]; similarity: number }> = []
    const used = new Set<string>()
    for (let i = 0; i < items.length; i += 1) {
      const left = items[i]
      if (left === undefined) continue
      if (used.has(left.id)) continue
      const group = { ids: [left.id], names: [left.name], similarity: 1 }
      for (let j = i + 1; j < items.length; j += 1) {
        const right = items[j]
        if (right === undefined) continue
        if (used.has(right.id)) continue
        const textSimilarity = similarity(`${left.name} ${left.draft.description} ${left.draft.whenToUse}`, `${right.name} ${right.draft.description} ${right.draft.whenToUse}`)
        const nameSimilarity = similarity(left.name.replaceAll('-', ' '), right.name.replaceAll('-', ' '))
        const score = Math.max(textSimilarity, nameSimilarity)
        if (left.name === right.name || score >= this.threshold) {
          group.ids.push(right.id); group.names.push(right.name); group.similarity = Math.min(group.similarity, score); used.add(right.id)
        }
      }
      if (group.ids.length > 1) { used.add(left.id); groups.push(group) }
    }
    return groups
  }

  /**
   * Merge duplicate candidates into a primary record (marks others merged; never publishes).
   * @param primaryId - primaryId parameter.
   * @param otherIds - otherIds parameter.
   * @returns The method result.
   */
  mergeCandidates(primaryId: string, otherIds: readonly string[]): SkillCandidateRecord {
    const primary = this.get(primaryId)
    if (primary.status === 'published') throw new SkillLearningError('CANNOT_MERGE_PUBLISHED', 'Merged candidates must still be in the candidate area.')
    const mergedEvidence: SessionEvidence[] = []
    for (const otherId of otherIds) {
      const other = this.get(otherId)
      if (other.id === primary.id) continue
      if (other.status === 'published') throw new SkillLearningError('CANNOT_MERGE_PUBLISHED', 'Cannot merge a published skill into a candidate.')
      mergedEvidence.push(other.evidence)
      this.replace({ ...other, status: 'merged', mergedInto: primary.id })
    }
    const combinedFrontmatter: SkillFrontmatter = {
      name: primary.name, description: primary.draft.description, whenToUse: primary.draft.whenToUse,
      platforms: [...primary.draft.platforms],
      requires: [...new Set([...primary.draft.requires, ...otherIds.flatMap(id => this.get(id).draft.requires)])],
      loadConditions: [...new Set([...primary.draft.loadConditions, ...otherIds.flatMap(id => this.get(id).draft.loadConditions)])],
      version: primary.draft.version ?? '0.1.0', owner: primary.draft.owner,
      evidence: [primary.evidence, ...mergedEvidence].map(evidence => `session:${evidence.sessionId}`),
    }
    const markdown = renderSkillMarkdown(combinedFrontmatter, primary.draft.body)
    writeFileSync(primary.candidateFile, markdown, 'utf8')
    const updated: SkillCandidateRecord = {
      ...primary, status: 'candidate', draft: { ...primary.draft, requires: combinedFrontmatter.requires, loadConditions: combinedFrontmatter.loadConditions },
      staticChecks: undefined, evaluation: undefined, mergedInto: undefined, duplicateOf: otherIds,
    }
    this.replace(updated)
    this.emit('merged', { id: primary.id, name: primary.name, detail: otherIds.join(',') })
    return updated
  }

  /**
   * Deprecate an active published skill by moving its managed directory into the version archive.
   * @param name - name parameter.
   * @param options - options parameter.
   * @returns The method result.
   */
  deprecate(name: string, options: { readonly target?: 'project' | 'user'; readonly reason: string; readonly by: string }): PublishedSkill {
    const target = options.target ?? 'project'
    const published = this.activePublished(name, target)
    if (published === undefined) throw new SkillLearningError('SKILL_NOT_PUBLISHED', `Skill ${name} is not active in ${target}.`)
    const root = this.rootFor(target)
    const skillDir = join(root, name)
    const marker = join(skillDir, '.skill-learning-managed.json')
    if (!existsSync(marker)) throw new SkillLearningError('UNMANAGED_SKILL_DIR', `Refusing to deprecate ${skillDir}: missing skill-learning management marker.`)
    const archiveDir = join(root, '.skill-learning', 'deprecated', `${name}-${published.version}-${Date.now()}`)
    mkdirSync(join(root, '.skill-learning', 'deprecated'), { recursive: true })
    renameSync(skillDir, archiveDir)
    this.state.versions.push({ name, target, version: published.version, backupFile: archiveDir, createdAt: nowIso() })
    published.deprecated = true
    for (const candidate of this.state.candidates) {
      if (candidate.published?.path === skillDir && candidate.status === 'published') {
        this.replace({ ...candidate, status: 'deprecated' })
      }
    }
    this.persist()
    this.emit('deprecated', { name, detail: `${options.by}:${options.reason}` })
    return published
  }

  /**
   * Roll back an active skill to the most recent archived version (or a specific archived file), restoring it immediately.
   * @param name - name parameter.
   * @param options - options parameter.
   * @returns The method result.
   */
  rollback(name: string, options: { readonly target?: 'project' | 'user'; readonly toVersion?: string; readonly by: string }): { readonly restoredFile: string; readonly at: string } {
    const target = options.target ?? 'project'
    const root = this.rootFor(target)
    const versions = [...this.state.versions].reverse().filter(item => item.name === name && item.target === target)
    const chosen = options.toVersion === undefined ? versions[0] : versions.find(item => item.version === options.toVersion)
    if (chosen === undefined) throw new SkillLearningError('NO_ROLLBACK_VERSION', `No archived version found for ${name} in ${target}.`)
    const targetDir = join(root, name)
    mkdirSync(targetDir, { recursive: true })
    const targetFile = join(targetDir, 'SKILL.md')
    if (existsSync(chosen.backupFile) && chosen.backupFile.endsWith('.md')) {
      cpSync(chosen.backupFile, targetFile)
    } else if (existsSync(chosen.backupFile)) {
      rmSync(targetDir, { recursive: true, force: true })
      cpSync(chosen.backupFile, targetDir, { recursive: true })
    } else {
      throw new SkillLearningError('ARCHIVE_MISSING', `Archived version ${chosen.version} is missing.`)
    }
    for (const published of this.state.published) {
      if (published.name === name && published.target === target && !published.deprecated) published.deprecated = true
    }
    const existed = this.state.published.find(item => item.name === name && item.target === target && item.version === chosen.version)
    if (existed !== undefined) {
      existed.deprecated = false
      existed.publishedAt = nowIso()
    } else {
      this.state.published.push({
        name, target, version: chosen.version, path: targetDir,
        publishedAt: nowIso(), rolloutPercent: 100, deprecated: false, usageCount: 0,
      })
    }
    this.persist()
    this.emit('rolled-back', { name, detail: `${chosen.version}:${options.by}` })
    return { restoredFile: targetFile, at: nowIso() }
  }

  /**
   * List skill candidates.
   * @returns Candidate records.
   */
  listCandidates(): readonly SkillCandidateRecord[] { return this.state.candidates }
  /**
   * List published skills.
   * @returns Published skill records.
   */
  listPublished(): readonly PublishedSkill[] { return this.state.published }
  /**
   * Aggregate usage counts per published skill.
   * @returns Usage counts keyed by skill name.
   */
  usageStats(): Readonly<Record<string, number>> {
    const stats: Record<string, number> = {}
    for (const item of this.state.published) stats[item.name] = (stats[item.name] ?? 0) + item.usageCount
    return stats
  }
}

export default SkillLearningService
