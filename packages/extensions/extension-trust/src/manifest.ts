/**
 * Unified capability manifest validation, source extractors for plugins, MCP
 * servers, connectors and skills, and operation-level permission matching.
 *
 * @module @deepseek-ai/dsh-extension-trust/manifest
 */

import semver from 'semver'
import { matchesGlob, matchesNetworkEntry } from './canonical.ts'
import type {
  CapabilityManifest,
  CapabilityPermissionSet,
  CapabilitySubjectKind,
  ExecutionPermission,
  ExecutionSandboxMode,
  ManifestIssue,
  ManifestPolicyLimits,
  ManifestValidationResult,
  OperationAuthorization,
  PermissionOperation,
} from './types.ts'

const SUBJECT_KINDS: readonly CapabilitySubjectKind[] = ['plugin', 'mcp', 'connector', 'skill']
const SANDBOX_MODES: readonly ExecutionSandboxMode[] = ['required', 'workspace', 'trusted', 'none']
const CREDENTIAL_REF_PATTERN = /^(?:env|credential|oauth|keychain):[A-Za-z0-9_.\/-]{1,128}$/u
const SECRET_PREFIX_PATTERN = /^(?:sk|pk|rk|ghp|gho|github_pat|xox[baprs])[-_]/iu
const SPAWN_PATTERN = /^[A-Za-z0-9_.\/@+-]+$/u
const TOOL_PATTERN = /^[A-Za-z0-9_.:*\/-]+$/u

/** Default policy limits (fail-closed on broad, absolute or unsandboxed permissions). */
export const DEFAULT_MANIFEST_LIMITS: ManifestPolicyLimits = {
  allowAbsolutePaths: false,
  allowBroadFilesystem: false,
  allowBroadNetwork: false,
  allowUnsandboxedExec: false,
  allowHighRiskCombinations: false,
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function issue(severity: 'error' | 'warning', code: string, path: string, message: string): ManifestIssue {
  return { severity, code, path, message }
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b))
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') return undefined
    out.push(item)
  }
  return out
}

/**
 * Normalize one filesystem glob to slash form without `.` segments, rejecting
 * traversal `..` segments so a manifest cannot declare a path outside root.
 * @param raw - Raw path pattern from a manifest.
 * @returns Normalized pattern, or undefined when invalid or traversing.
 */
export function normalizeFsPattern(raw: string): string | undefined {
  const trimmed = raw.trim().replaceAll('\\', '/')
  if (trimmed === '' || trimmed.length > 512 || /[\u0000\n\r]/u.test(trimmed)) return undefined
  const replaced = trimmed.replace(/^(?:\$WORKSPACE|<workspace>)(?=\/|$)/u, '<workspace>')
  const segments = replaced.split('/')
  if (segments.includes('..')) return undefined
  const kept = segments.filter((segment, index) => !(segment === '.' && index < segments.length - 1))
  const joined = kept.join('/')
  return joined.replace(/^\.\//u, '') || '.'
}

function isBroadFsPattern(pattern: string): boolean {
  return pattern === '*' || pattern === '**' || pattern === '/**' || pattern === '/'
}

function isLocalHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.startsWith('192.168.')
    || host.startsWith('10.') || /^172\.(?:1[6-9]|2\d|3[01])\./u.test(host)
}

function validateFsList(
  values: readonly string[],
  pathLabel: string,
  limits: ManifestPolicyLimits,
  errors: ManifestIssue[],
  warnings: ManifestIssue[],
): string[] {
  const normalized: string[] = []
  for (const raw of values) {
    const item = normalizeFsPattern(raw)
    if (item === undefined) {
      errors.push(issue('error', 'PATH_INVALID', pathLabel, `Invalid or traversing filesystem pattern: ${raw}`))
      continue
    }
    if (item.startsWith('/') && !limits.allowAbsolutePaths) {
      errors.push(issue('error', 'ABSOLUTE_PATH_DENIED', pathLabel, `Absolute path requires allowAbsolutePaths: ${item}`))
    }
    if (isBroadFsPattern(item)) {
      if (limits.allowBroadFilesystem) {
        warnings.push(issue('warning', 'BROAD_FILESYSTEM', pathLabel, `Broad filesystem grant: ${item}`))
      } else {
        errors.push(issue('error', 'BROAD_FILESYSTEM_DENIED', pathLabel, `Broad filesystem wildcard requires allowBroadFilesystem: ${item}`))
      }
    }
    normalized.push(item)
  }
  return sortedUnique(normalized)
}

function validateNetworkList(
  values: readonly string[],
  limits: ManifestPolicyLimits,
  errors: ManifestIssue[],
  warnings: ManifestIssue[],
): string[] {
  const normalized: string[] = []
  for (const raw of values) {
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed.length > 256) {
      errors.push(issue('error', 'NETWORK_INVALID', 'permissions.network.allow', `Invalid network entry: ${raw}`))
      continue
    }
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)
    try {
      const parsed = new URL(hasScheme ? trimmed : `https://${trimmed}`)
      if (!['https:', 'http:', 'wss:'].includes(parsed.protocol)) {
        errors.push(issue('error', 'NETWORK_SCHEME_DENIED', 'permissions.network.allow', `Scheme not allowed: ${parsed.protocol}`))
        continue
      }
      if (parsed.username !== '' || parsed.password !== '' || trimmed.includes('@')) {
        errors.push(issue('error', 'NETWORK_URL_CREDENTIALS', 'permissions.network.allow', `URLs with embedded credentials are forbidden: ${trimmed}`))
        continue
      }
      if (parsed.hostname === '') {
        errors.push(issue('error', 'NETWORK_INVALID', 'permissions.network.allow', `Network entry has no host: ${trimmed}`))
        continue
      }
      if ((trimmed === '*' || trimmed === '0.0.0.0' || trimmed === '0.0.0.0/0') && !limits.allowBroadNetwork) {
        errors.push(issue('error', 'BROAD_NETWORK_DENIED', 'permissions.network.allow', 'Wildcard network egress requires allowBroadNetwork'))
        continue
      }
      if (isLocalHost(parsed.hostname.toLowerCase())) {
        warnings.push(issue('warning', 'LOCAL_NETWORK', 'permissions.network.allow', `Local network target declared: ${trimmed}`))
      }
      normalized.push(trimmed)
    } catch {
      errors.push(issue('error', 'NETWORK_INVALID', 'permissions.network.allow', `Unparseable network target: ${trimmed}`))
    }
  }
  return sortedUnique(normalized)
}

function validateCredentialRefs(values: readonly string[], errors: ManifestIssue[]): string[] {
  const normalized: string[] = []
  for (const ref of values) {
    const trimmed = ref.trim()
    const secretPart = trimmed.includes(':') ? trimmed.slice(trimmed.indexOf(':') + 1) : trimmed
    if (!CREDENTIAL_REF_PATTERN.test(trimmed) || SECRET_PREFIX_PATTERN.test(secretPart)) {
      errors.push(issue(
        'error',
        'CREDENTIAL_REF_INVALID',
        'permissions.credentials.refs',
        'Credential references must use env:/credential:/oauth:/keychain: symbolic handles, never literal secrets',
      ))
    } else {
      normalized.push(trimmed)
    }
  }
  return sortedUnique(normalized)
}

function normalizeExecution(
  raw: unknown,
  limits: ManifestPolicyLimits,
  errors: ManifestIssue[],
  warnings: ManifestIssue[],
): ExecutionPermission {
  const record = raw === undefined ? {} : asRecord(raw)
  if (record === undefined) {
    errors.push(issue('error', 'EXECUTION_INVALID', 'permissions.execution', 'permissions.execution must be an object'))
    return { shell: false, spawn: [], tools: [], sandbox: 'required' }
  }
  if (record['shell'] !== undefined && typeof record['shell'] !== 'boolean') {
    errors.push(issue('error', 'EXECUTION_INVALID', 'permissions.execution.shell', 'execution.shell must be a boolean'))
  }
  const shell = record['shell'] === true
  const rawSpawn = record['spawn'] === undefined ? [] : stringArray(record['spawn'])
  const rawTools = record['tools'] === undefined ? [] : stringArray(record['tools'])
  if (rawSpawn === undefined) {
    errors.push(issue('error', 'EXECUTION_INVALID', 'permissions.execution.spawn', 'execution.spawn must be a string array'))
  }
  if (rawTools === undefined) {
    errors.push(issue('error', 'EXECUTION_INVALID', 'permissions.execution.tools', 'execution.tools must be a string array'))
  }
  const spawn: string[] = []
  for (const item of rawSpawn ?? []) {
    if (!SPAWN_PATTERN.test(item) || item.split('/').includes('..')) {
      errors.push(issue('error', 'SPAWN_INVALID', 'permissions.execution.spawn', `Unsafe executable token (no shell metacharacters): ${item}`))
    } else {
      spawn.push(item)
    }
  }
  const tools: string[] = []
  for (const item of rawTools ?? []) {
    if (!TOOL_PATTERN.test(item)) {
      errors.push(issue('error', 'TOOL_INVALID', 'permissions.execution.tools', `Invalid tool pattern: ${item}`))
    } else {
      tools.push(item)
    }
  }
  const rawSandbox = record['sandbox']
  let sandbox: ExecutionSandboxMode = 'required'
  if (rawSandbox !== undefined) {
    if (typeof rawSandbox === 'string' && (SANDBOX_MODES as readonly string[]).includes(rawSandbox)) {
      sandbox = rawSandbox as ExecutionSandboxMode
    } else {
      errors.push(issue('error', 'SANDBOX_MODE_INVALID', 'permissions.execution.sandbox', `sandbox must be one of ${SANDBOX_MODES.join(', ')}`))
    }
  }
  if (sandbox === 'none' && (shell || spawn.length > 0) && !limits.allowUnsandboxedExec) {
    errors.push(issue('error', 'UNSANDBOXED_EXEC_DENIED', 'permissions.execution.sandbox', 'Unsandboxed shell/spawn requires allowUnsandboxedExec'))
  }
  if (shell) warnings.push(issue('warning', 'SHELL_ENABLED', 'permissions.execution.shell', 'Shell execution is enabled'))
  return { shell, spawn: sortedUnique(spawn), tools: sortedUnique(tools), sandbox }
}

function looseList(value: unknown): unknown {
  if (Array.isArray(value)) return value
  const record = asRecord(value)
  return record
}

function pickField(value: unknown, key: string): unknown {
  if (Array.isArray(value)) return value
  return asRecord(value)?.[key]
}

/**
 * Validate and normalize an unknown payload into a canonical CapabilityManifest.
 * Undeclared permission sub-domains default to empty (deny-all). Returns errors
 * instead of throwing; a manifest is only returned when `valid` is true.
 * @param input - Untrusted manifest candidate.
 * @param policyLimits - Optional host limits overriding the strict defaults.
 * @returns Validation result with normalized manifest on success.
 */
export function validateCapabilityManifest(
  input: unknown,
  policyLimits: Partial<ManifestPolicyLimits> = {},
): ManifestValidationResult {
  const limits: ManifestPolicyLimits = { ...DEFAULT_MANIFEST_LIMITS, ...policyLimits }
  const errors: ManifestIssue[] = []
  const warnings: ManifestIssue[] = []
  const record = asRecord(input)
  if (record === undefined) {
    return {
      valid: false,
      errors: [issue('error', 'MANIFEST_NOT_OBJECT', '', 'Capability manifest must be a plain object')],
      warnings: [],
    }
  }
  if (record['manifestVersion'] !== undefined && record['manifestVersion'] !== 1) {
    errors.push(issue('error', 'MANIFEST_VERSION_UNSUPPORTED', 'manifestVersion', 'Only manifestVersion 1 is supported'))
  }
  const subjectRaw = asRecord(record['subject'])
  if (subjectRaw === undefined) {
    errors.push(issue('error', 'SUBJECT_REQUIRED', 'subject', 'subject { kind, id, version } is required'))
  }
  const kindValue = subjectRaw?.['kind']
  const kind = (SUBJECT_KINDS as readonly string[]).includes(String(kindValue)) ? kindValue as CapabilitySubjectKind : undefined
  if (kind === undefined) {
    errors.push(issue('error', 'SUBJECT_KIND_INVALID', 'subject.kind', `subject.kind must be one of ${SUBJECT_KINDS.join(', ')}`))
  }
  const idValue = subjectRaw?.['id']
  const id = typeof idValue === 'string' && idValue.trim() !== '' && idValue.length <= 214 && !/\s/u.test(idValue)
    ? idValue.trim()
    : undefined
  if (id === undefined) {
    errors.push(issue('error', 'SUBJECT_ID_INVALID', 'subject.id', 'subject.id must be a non-empty token without whitespace'))
  }
  const versionValue = subjectRaw?.['version']
  const version = typeof versionValue === 'string' ? versionValue.trim() : ''
  if (semver.valid(version) === null) {
    errors.push(issue('error', 'SUBJECT_VERSION_INVALID', 'subject.version', `subject.version must be valid semver: ${version || '(empty)'}`))
  }

  const permissionsRaw = record['permissions']
  const permRecord = asRecord(permissionsRaw)
  if (permRecord === undefined) {
    errors.push(issue('error', 'PERMISSIONS_REQUIRED', 'permissions', 'permissions object is required (declare domains explicitly)'))
  }

  const fsRecord = asRecord(permRecord?.['filesystem'])
  const fsRaw = permRecord?.['filesystem']
  let readRaw: unknown = []
  let writeRaw: unknown = []
  if (fsRaw !== undefined) {
    if (fsRecord === undefined) {
      readRaw = pickField(fsRecord, 'read')
      writeRaw = pickField(fsRecord, 'write')
    } else {
      readRaw = fsRecord['read'] ?? []
      writeRaw = fsRecord['write'] ?? []
    }
  }
  const fsReadList = stringArray(readRaw ?? [])
  const fsWriteList = stringArray(writeRaw ?? [])
  if (fsRaw !== undefined && fsRecord === undefined) {
    errors.push(issue('error', 'FILESYSTEM_INVALID', 'permissions.filesystem', 'permissions.filesystem must be { read, write }'))
  }
  if (fsReadList === undefined) {
    errors.push(issue('error', 'FILESYSTEM_INVALID', 'permissions.filesystem.read', 'filesystem.read must be a string array'))
  }
  if (fsWriteList === undefined) {
    errors.push(issue('error', 'FILESYSTEM_INVALID', 'permissions.filesystem.write', 'filesystem.write must be a string array'))
  }
  const readPaths = validateFsList(fsReadList ?? [], 'permissions.filesystem.read', limits, errors, warnings)
  const writePaths = validateFsList(fsWriteList ?? [], 'permissions.filesystem.write', limits, errors, warnings)

  const netRaw = permRecord?.['network']
  const netList = stringArray(looseList(netRaw) !== undefined && !Array.isArray(netRaw) ? asRecord(netRaw)?.['allow'] ?? [] : (netRaw ?? []))
  if (netList === undefined) {
    errors.push(issue('error', 'NETWORK_INVALID', 'permissions.network', 'network.allow must be a string array'))
  }
  const networkAllow = validateNetworkList(netList ?? [], limits, errors, warnings)

  const credRaw = permRecord?.['credentials']
  const credList = stringArray(!Array.isArray(credRaw) && credRaw !== undefined ? asRecord(credRaw)?.['refs'] ?? [] : (credRaw ?? []))
  if (credList === undefined) {
    errors.push(issue('error', 'CREDENTIALS_INVALID', 'permissions.credentials', 'credentials.refs must be a string array'))
  }
  const credentialRefs = validateCredentialRefs(credList ?? [], errors)

  const execution = normalizeExecution(permRecord?.['execution'], limits, errors, warnings)
  const permissions: CapabilityPermissionSet = {
    filesystem: { read: readPaths, write: writePaths },
    network: { allow: networkAllow },
    credentials: { refs: credentialRefs },
    execution,
  }

  const rawBroadNet = (netList ?? []).some((entry) => {
    const trimmed = entry.trim()
    return trimmed === '*' || trimmed === '0.0.0.0' || trimmed === '0.0.0.0/0'
  })
  if (rawBroadNet && (credentialRefs.length > 0 || execution.shell)) {
    if (limits.allowHighRiskCombinations) {
      warnings.push(issue('warning', 'HIGH_RISK_COMBINATION', 'permissions', 'Wildcard egress combined with credentials or shell'))
    } else {
      errors.push(issue('error', 'HIGH_RISK_COMBINATION', 'permissions', 'Wildcard network egress cannot combine with credentials or shell'))
    }
  }
  if (credentialRefs.length > 0 && execution.shell && networkAllow.length > 0 && !rawBroadNet) {
    warnings.push(issue('warning', 'CREDENTIAL_SHELL_NETWORK', 'permissions', 'Credentials, shell and network are all declared together'))
  }

  const enginesRaw = asRecord(record['engines'])
  const enginesDsh = enginesRaw?.['dsh']
  let engines: { readonly dsh?: string } | undefined
  if (enginesRaw !== undefined) {
    if (enginesDsh !== undefined && (typeof enginesDsh !== 'string' || semver.validRange(enginesDsh) === null)) {
      errors.push(issue('error', 'ENGINE_RANGE_INVALID', 'engines.dsh', 'engines.dsh must be a valid semver range'))
    } else if (typeof enginesDsh === 'string') {
      engines = { dsh: enginesDsh }
    }
  }

  const integrityRaw = asRecord(record['integrity'])
  const sha = integrityRaw?.['sha256']
  let integrity: { readonly sha256?: string } | undefined
  if (integrityRaw !== undefined) {
    if (sha !== undefined && (typeof sha !== 'string' || !/^[0-9a-f]{64}$/iu.test(sha))) {
      errors.push(issue('error', 'INTEGRITY_HASH_INVALID', 'integrity.sha256', 'integrity.sha256 must be 64 hex characters'))
    } else if (typeof sha === 'string') {
      integrity = { sha256: sha.toLowerCase() }
    }
  }

  const metadataRaw = asRecord(record['metadata'])
  let metadata: Readonly<Record<string, string>> | undefined
  if (metadataRaw !== undefined) {
    const entries: [string, string][] = []
    for (const [key, value] of Object.entries(metadataRaw)) {
      if (typeof value !== 'string' || value.length > 512) {
        errors.push(issue('error', 'METADATA_INVALID', `metadata.${key}`, 'metadata values must be strings up to 512 chars'))
      } else {
        entries.push([key, value])
      }
    }
    metadata = Object.fromEntries(sortedUnique(entries.map(([key]) => key)).flatMap((key) => {
      const found = entries.find(([candidate]) => candidate === key)
      return found === undefined ? [] : [[key, found[1]] as [string, string]]
    }))
  }

  if (errors.length > 0 || kind === undefined || id === undefined) {
    return { valid: false, errors, warnings }
  }
  const manifest: CapabilityManifest = {
    manifestVersion: 1,
    subject: { kind, id, version },
    permissions,
    ...(engines === undefined ? {} : { engines }),
    ...(integrity === undefined ? {} : { integrity }),
    ...(metadata === undefined ? {} : { metadata }),
  }
  return { valid: true, errors, warnings, manifest }
}

/**
 * Build a signed/trusted subject key (`<kind>:<id>`) for allowlists, blocklists and rollouts.
 * @param subject - Subject descriptor or manifest subject.
 * @returns Canonical subject key string.
 */
export function subjectKeyOf(subject: { readonly kind: CapabilitySubjectKind; readonly id: string }): string {
  return `${subject.kind}:${subject.id}`
}

/**
 * Authorize one concrete operation against a validated manifest's permissions.
 * Write paths imply read on matching globs; exec.shell respects `spawn` prefix
 * allowlists when non-empty; credentials and tools require explicit matches.
 * @param manifest - Validated capability manifest.
 * @param operation - Operation kind and target being requested.
 * @returns Allow/deny decision with machine code and explanation.
 */
export function authorizeManifestOperation(
  manifest: CapabilityManifest,
  operation: PermissionOperation,
): OperationAuthorization {
  const { kind, target } = operation
  const perms = manifest.permissions
  const deny = (code: string, reason: string): OperationAuthorization => ({ allowed: false, code, reason })
  const allow = (reason: string): OperationAuthorization => ({ allowed: true, code: 'PERMISSION_GRANTED', reason })

  if (target.trim() === '' || /[\u0000\n\r]/u.test(target)) return deny('OPERATION_TARGET_INVALID', 'Operation target is empty or contains control characters')

  switch (kind) {
    case 'fs.read':
    case 'fs.write': {
      const normalized = normalizeFsPattern(target)
      if (normalized === undefined) return deny('PATH_TRAVERSAL_DENIED', `Target path traverses or is invalid: ${target}`)
      const pool = kind === 'fs.read' ? [...perms.filesystem.read, ...perms.filesystem.write] : perms.filesystem.write
      const matches = pool.some(pattern => matchesGlob(pattern, normalized))
      if (matches) {
        const grantScope = kind === 'fs.read' ? 'read/write' : 'write'
        return allow(`${kind} matches manifest ${grantScope} grant`)
      }
      return deny('FS_PERMISSION_DENIED', `No manifest filesystem grant matches ${normalized}`)
    }
    case 'network': {
      const ok = perms.network.allow.some(entry => matchesNetworkEntry(entry, target))
      return ok ? allow('Network destination matches network.allow') : deny('NETWORK_PERMISSION_DENIED', `Destination ${target} not in network.allow`)
    }
    case 'credential': {
      const ok = perms.credentials.refs.some(ref => ref === target || matchesGlob(ref, target))
      return ok ? allow('Credential handle declared in credentials.refs') : deny('CREDENTIAL_PERMISSION_DENIED', `Credential ${target} is not declared in credentials.refs`)
    }
    case 'exec.spawn': {
      const base = target.replaceAll('\\', '/').split('/').filter(Boolean).pop() ?? ''
      const ok = perms.execution.spawn.some(sp => matchesGlob(sp, base))
      return ok ? allow('Executable matches execution.spawn') : deny('SPAWN_PERMISSION_DENIED', `Executable ${base} not in execution.spawn`)
    }
    case 'exec.shell': {
      if (!perms.execution.shell) return deny('SHELL_DISABLED', 'execution.shell is false')
      if (perms.execution.spawn.length > 0) {
        const firstToken = target.trim().split(/\s+/u)[0] ?? ''
        const base = firstToken.replaceAll('\\', '/').split('/').pop() ?? ''
        if (!perms.execution.spawn.some(sp => matchesGlob(sp, base))) {
          return deny('SHELL_COMMAND_NOT_IN_SPAWN', `Shell command ${base} is not covered by declared spawn executables`)
        }
      }
      return allow('Shell execution allowed by execution.shell')
    }
    case 'tool': {
      const ok = perms.execution.tools.some(pattern => matchesGlob(pattern, target))
      return ok ? allow('Tool matches execution.tools') : deny('TOOL_PERMISSION_DENIED', `Tool ${target} not in execution.tools`)
    }
    default:
      return deny('OPERATION_KIND_UNKNOWN', `Unsupported operation kind ${String(kind)}`)
  }
}

function normalizeSemverOrZero(value: unknown): string {
  return typeof value === 'string' && semver.valid(value.trim()) !== null ? value.trim() : '0.0.0'
}

/**
 * Derive a capability manifest from a plugin's package.json metadata.
 * Reads `capabilities` (or `dsh.capabilities`) and `engines.dsh` if declared.
 * @param packageJson - Parsed plugin `package.json` object.
 * @returns Manifest candidate (pass through `validateCapabilityManifest` before trusting).
 */
export function manifestFromPluginPackage(packageJson: unknown): Record<string, unknown> {
  const record = asRecord(packageJson) ?? {}
  const dshField = asRecord(record['dsh'])
  const capabilities = asRecord(record['capabilities']) ?? asRecord(dshField?.['capabilities']) ?? {}
  const engines = asRecord(record['engines'])
  const name = typeof record['name'] === 'string' ? record['name'] : 'unknown-plugin'
  return {
    manifestVersion: 1,
    subject: { kind: 'plugin', id: name, version: normalizeSemverOrZero(record['version']) },
    permissions: capabilities,
    ...(typeof engines?.['dsh'] === 'string' ? { engines: { dsh: engines['dsh'] } } : {}),
  }
}

function mcpToolName(serverName: string, tool: string): string {
  return tool.startsWith('mcp__') ? tool : `mcp__${serverName}__${tool}`
}

/**
 * Derive a capability manifest from an MCP server config entry (stdio or HTTP).
 * Records `command` in `execution.spawn`, credential *names* (never values) from
 * `env` and secret-like `headers`, and URL origins in `network.allow`.
 * @param serverName - MCP server name used to namespace `mcp__<server>__*` tools.
 * @param serverConfig - MCP server configuration object.
 * @param version - Optional manifest version (defaults to `0.0.0`).
 * @returns Manifest candidate for `validateCapabilityManifest`.
 */
export function manifestFromMcpServer(serverName: string, serverConfig: unknown, version = '0.0.0'): Record<string, unknown> {
  const config = asRecord(serverConfig) ?? {}
  const spawn: string[] = []
  const network: string[] = []
  const credentials: string[] = []
  let sandbox: ExecutionSandboxMode = 'trusted'

  if (typeof config['command'] === 'string' && config['command'].trim() !== '') {
    spawn.push(config['command'].trim())
    sandbox = 'required'
  }
  const env = asRecord(config['env'])
  if (env !== undefined) {
    for (const key of Object.keys(env)) credentials.push(`env:${key}`)
  }
  const headers = asRecord(config['headers'])
  if (headers !== undefined) {
    for (const key of Object.keys(headers)) {
      if (/authorization|token|secret|api[-_]?key|cookie/iu.test(key)) credentials.push(`credential:header/${key}`)
    }
  }
  const urlValue = config['url']
  if (typeof urlValue === 'string' && urlValue.trim() !== '') {
    try {
      network.push(new URL(urlValue).origin)
    } catch {
      network.push(urlValue)
    }
  }
  const allowed = stringArray(config['allowedTools']) ?? stringArray(config['tools'])
  const tools = allowed !== undefined && allowed.length > 0
    ? allowed.map(tool => mcpToolName(serverName, tool))
    : [`mcp__${serverName}__*`]

  return {
    manifestVersion: 1,
    subject: { kind: 'mcp', id: serverName, version: normalizeSemverOrZero(version) },
    permissions: {
      filesystem: { read: [], write: [] },
      network: { allow: network },
      credentials: { refs: credentials },
      execution: { shell: false, spawn, tools, sandbox },
    },
  }
}

/**
 * Derive a capability manifest from a connector descriptor.
 * @param connector - Connector descriptor carrying `id`/`name`, optional
 * `version`, `domains`/`network` hosts or URLs, `tools`, `oauthScopes` and `credentialRef`.
 * @returns Manifest candidate for `validateCapabilityManifest`.
 */
export function manifestFromConnector(connector: unknown): Record<string, unknown> {
  const record = asRecord(connector) ?? {}
  let rawId = 'connector'
  if (typeof record['id'] === 'string') rawId = record['id']
  else if (typeof record['name'] === 'string') rawId = record['name']
  const domains = stringArray(record['domains']) ?? stringArray(record['network']) ?? []
  const network = domains.map((domain) => {
    const trimmed = domain.trim()
    return /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`
  })
  const tools = stringArray(record['tools']) ?? []
  const credentials: string[] = []
  if (typeof record['credentialRef'] === 'string') {
    credentials.push(record['credentialRef'])
  } else if (record['oauth'] === true || record['auth'] === true) {
    credentials.push(`oauth:connector/${rawId}`)
  }
  const scopes = stringArray(record['oauthScopes']) ?? stringArray(record['scopes']) ?? []
  return {
    manifestVersion: 1,
    subject: { kind: 'connector', id: rawId, version: normalizeSemverOrZero(record['version']) },
    permissions: {
      filesystem: { read: [], write: [] },
      network: { allow: network },
      credentials: { refs: credentials },
      execution: { shell: false, spawn: [], tools, sandbox: 'trusted' },
    },
    ...(scopes.length > 0 ? { metadata: { oauthScopes: scopes.join(',') } } : {}),
  }
}

interface SkillToolParts {
  readonly tools: string[]
  readonly spawn: string[]
  readonly network: string[]
  readonly fsRead: string[]
  readonly fsWrite: string[]
  shell: boolean
}

function parseSkillToolToken(token: string, into: SkillToolParts): void {
  const match = /^([A-Za-z0-9_:-]+)(?:\((.*)\))?$/su.exec(token.trim())
  if (match === null) return
  const name = match[1] ?? ''
  const arg = (match[2] ?? '').trim()
  if (name === 'Bash' || name === 'bash') {
    if (arg === '') {
      into.shell = true
      return
    }
    const commandSpec = arg.replace(/:\*$/u, '').replace(/\s+\*$/u, '').split(/\s+/u)[0] ?? ''
    if (commandSpec !== '') into.spawn.push(commandSpec)
    return
  }
  if (name === 'WebFetch' || name === 'WebSearch' || name === 'Fetch') {
    const domain = arg.replace(/^domain:/u, '').trim()
    if (domain !== '') into.network.push(domain)
    else into.tools.push(name)
    return
  }
  if (name === 'Read') {
    into.fsRead.push(arg === '' || arg === '*' ? '<workspace>/**' : arg)
    return
  }
  if (name === 'Write' || name === 'Edit' || name === 'MultiEdit') {
    into.fsWrite.push(arg === '' || arg === '*' ? '<workspace>/**' : arg)
    into.fsRead.push(arg === '' || arg === '*' ? '<workspace>/**' : arg)
    return
  }
  into.tools.push(name)
}

function collectSkillAllowedTools(raw: unknown): SkillToolParts {
  const parts: SkillToolParts = { tools: [], spawn: [], network: [], fsRead: [], fsWrite: [], shell: false }
  const entries: string[] = []
  if (typeof raw === 'string') {
    // Split top-level entries on commas or whitespace outside parentheses.
    const tokens = raw.match(/[A-Za-z0-9_:-]+(?:\([^)]*\))?/gu) ?? []
    entries.push(...tokens)
  } else {
    const arr = stringArray(raw) ?? []
    for (const item of arr) {
      entries.push(...(item.match(/[A-Za-z0-9_:-]+(?:\([^)]*\))?/gu) ?? []))
    }
  }
  for (const entry of entries) parseSkillToolToken(entry, parts)
  return parts
}

/**
 * Derive a capability manifest from SKILL.md frontmatter.
 * Supports structured `capabilities` (or `metadata.capabilities`) and Claude-style
 * `allowed-tools` strings such as `Bash(git:*) Read(./src/**) WebFetch(domain:example.com)`.
 * @param frontmatter - Parsed SKILL.md frontmatter object.
 * @param bodySha256 - Optional SHA-256 hex of the skill body bound into `integrity`.
 * @returns Manifest candidate for `validateCapabilityManifest`.
 */
export function manifestFromSkill(frontmatter: unknown, bodySha256?: string): Record<string, unknown> {
  const record = asRecord(frontmatter) ?? {}
  const metadata = asRecord(record['metadata'])
  const capRecord = asRecord(record['capabilities']) ?? asRecord(metadata?.['capabilities']) ?? {}
  const allowed = collectSkillAllowedTools(record['allowed-tools'] ?? record['allowedTools'])
  const capFs = asRecord(capRecord['filesystem'])
  const capNet = capRecord['network']
  const capCred = capRecord['credentials']
  const capExec = asRecord(capRecord['execution'])
  const name = typeof record['name'] === 'string' ? record['name'] : 'skill'
  let sandboxMode = 'required'
  const execSandbox = capExec?.['sandbox']
  if (typeof execSandbox === 'string') sandboxMode = execSandbox
  else if (allowed.spawn.length > 0) sandboxMode = 'workspace'
  return {
    manifestVersion: 1,
    subject: { kind: 'skill', id: name, version: normalizeSemverOrZero(record['version']) },
    permissions: {
      filesystem: {
        read: [...(stringArray(capFs?.['read']) ?? []), ...allowed.fsRead],
        write: [...(stringArray(capFs?.['write']) ?? []), ...allowed.fsWrite],
      },
      network: {
        allow: [
          ...(stringArray(Array.isArray(capNet) ? capNet : asRecord(capNet)?.['allow']) ?? []),
          ...allowed.network,
        ],
      },
      credentials: {
        refs: stringArray(Array.isArray(capCred) ? capCred : asRecord(capCred)?.['refs']) ?? [],
      },
      execution: {
        shell: allowed.shell || capExec?.['shell'] === true,
        spawn: [...(stringArray(capExec?.['spawn']) ?? []), ...allowed.spawn],
        tools: [...(stringArray(capExec?.['tools']) ?? []), ...allowed.tools],
        sandbox: sandboxMode,
      },
    },
    ...(bodySha256 === undefined ? {} : { integrity: { sha256: bodySha256 } }),
  }
}
