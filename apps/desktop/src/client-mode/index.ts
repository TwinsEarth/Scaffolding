/** Client-owned DSH mode controller: no Fang plugin route or profile helper required. */

import { app } from 'electron'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createDshModeController } from './dsh-mode.ts'
import { parseLauncherInvocation, describeLauncherInvocation, shouldApplyStartupMode } from './launcher-contract.ts'

export interface ClientModeStatus {
  readonly ok: boolean
  readonly supported: boolean
  readonly platform: string
  readonly role: string
  readonly available: boolean
  readonly administrator: boolean
  readonly mode: string
  readonly phase: string
  readonly pendingMode: string | null
  readonly lastError: string | null
  readonly progress?: { done?: number; total?: number }
  readonly [key: string]: unknown
}

export interface ClientModeBaseController {
  status(): ClientModeStatus
  initialize(): Promise<unknown>
  setMode(mode: string): Promise<ClientModeStatus>
  beginMode(intent: unknown): Promise<unknown>
  subscribeProgress(listener: (event: unknown) => void): () => void
  cancel(): Promise<ClientModeStatus>
  undoLast(): Promise<unknown>
  dispose(): Promise<unknown>
}

export interface ClientModeController extends ClientModeBaseController {
  applyStartupMode(): Promise<ClientModeStatus>
}

export interface ClientModeRuntime {
  readonly controller: ClientModeController
  readonly dataDir: string
  readonly helperPath: string
}

function helperPath(): string {
  // The mode helper is owned by the Weng client, not by the bundled Fang
  // plugin. Shipping it under client-mode keeps the plugin package pristine
  // and lets the client keep three-state control when Fang is updated or
  // replaced from the plugin market.
  const root = app.isPackaged
    ? join(process.resourcesPath, 'client-mode', 'native')
    : join(app.getAppPath(), 'src', 'client-mode', 'native')
  return join(root, process.platform, process.platform === 'win32' ? 'weng-mode-helper.exe' : 'weng-mode-helper')
}

/**
 * Create the mode controller once per desktop process.
 * The helper and journal are client-owned resources, so replacing the Fang
 * plugin in the DSH profile cannot remove the mode backend.
 */
export function createClientModeRuntime(profile: string): ClientModeRuntime {
  const dataDir = join(app.getPath('userData'), 'client-mode')
  mkdirSync(dataDir, { recursive: true })
  const executable = helperPath()
  const controller = createDshModeController({
    platform: process.platform,
    role: 'mother',
    dataDir,
    helperPath: executable,
    selfOptimize: true,
    enableV22Probe: true,
    // oxlint-disable-next-line typescript/require-await -- controller contract is async; stopping managed workloads resolves immediately.
    stopManagedWorkloads: async () => ({
      ok: true,
      stopped: [],
      managedProfiles: [profile],
    }),
    audit: (event: string, detail: unknown) => {
      try {
        appendFileSync(join(dataDir, 'audit.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), event, detail })}\n`)
      } catch (_auditWriteFailed) { /* auditing must never block a mode change */ }
    },
  }) as ClientModeBaseController
  const startupIntent = parseLauncherInvocation(process.argv, process.env)
  const startupMode: string = startupIntent.ok && typeof startupIntent.mode === 'string' ? startupIntent.mode : ''
  const startupDescription = describeLauncherInvocation(startupIntent)
  const controllerWithStartup: ClientModeController = {
    status: () => controller.status(),
    initialize: () => controller.initialize(),
    applyStartupMode: async () => {
      const current = controller.status()
      if (!shouldApplyStartupMode(current, startupMode)) {
        return { ...current, startup: { ...startupIntent, description: startupDescription } }
      }
      const applied = await controller.setMode(startupMode)
      return { ...applied, startup: { ...startupIntent, description: startupDescription } }
    },
    setMode: (mode: string) => controller.setMode(mode),
    beginMode: (intent: unknown) => controller.beginMode(intent),
    subscribeProgress: (listener: (event: unknown) => void) => controller.subscribeProgress(listener),
    cancel: () => controller.cancel(),
    undoLast: () => controller.undoLast(),
    dispose: () => controller.dispose(),
  }
  return { controller: controllerWithStartup, dataDir, helperPath: executable }
}

export function unsupportedClientModeStatus(): ClientModeStatus {
  return {
    ok: true,
    supported: false,
    platform: process.platform,
    role: 'mother',
    available: false,
    administrator: false,
    mode: 'standard',
    phase: 'idle',
    pendingMode: null,
    lastError: null,
  }
}

export function clientModeHelperExists(path: string): boolean {
  return existsSync(path)
}
