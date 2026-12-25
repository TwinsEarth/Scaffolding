/**
 * Pure desktop adapter from the client-mode priority controller to the
 * Personal Agent Mesh priority-mode port shape.
 *
 * This module deliberately imports no Electron and no AgentOS packages: the
 * desktop app does not depend on `@deepseek-ai/dsh-agentos`, so the exported
 * types are structurally compatible with `MeshPriorityModePort` in
 * `packages/agentos/agentos/src/mesh-priority-mode.ts`.
 */

/**
 * Priority modes accepted by the desktop client-mode controller.
 */
export type DesktopMeshPriorityMode = 'standard' | 'performance' | 'hibernate'

/**
 * Structural priority-mode status consumed by the mesh coordinator.
 */
export interface DesktopMeshPriorityStatus {
  readonly supported: boolean
  readonly mode?: string
  readonly phase?: string
  readonly reason?: string
}

/**
 * Structural priority-mode port consumed by the mesh coordinator.
 */
export interface DesktopMeshPriorityPort {
  status(): Promise<DesktopMeshPriorityStatus> | DesktopMeshPriorityStatus
  begin(input: { mode: DesktopMeshPriorityMode; requestId: string }): Promise<unknown>
  cancel?(): Promise<unknown>
}

/**
 * Minimal controller status surface returned by `createDshModeController`.
 */
export interface DesktopPriorityControllerStatus {
  readonly supported?: boolean
  readonly mode?: string
  readonly phase?: string
  readonly lastError?: string | null
  readonly [key: string]: unknown
}

/**
 * Minimal controller surface required by {@link createDesktopMeshPriorityPort}.
 */
export interface DesktopPriorityController {
  status(): DesktopPriorityControllerStatus
  beginMode?(intent: { mode: DesktopMeshPriorityMode; requestId: string }): unknown
  setMode?(mode: DesktopMeshPriorityMode): unknown
  cancel?(): unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertAccepted(result: unknown): unknown {
  if (isRecord(result) && (result['ok'] === false || result['accepted'] === false)) {
    const code = typeof result['error'] === 'string' && result['error'] !== ''
      ? result['error']
      : 'priority-mode-rejected'
    const issues = result['issues']
    throw Object.assign(
      /* plain-error: client-mode process control reports this string at its runtime/UI boundary; the desktop renderer does not bundle HarnessError. */ new Error(`priority mode controller rejected request: ${code}`),
      { code, ...(Array.isArray(issues) ? { issues } : {}) },
    )
  }
  return result
}

/**
 * Build a structural {@link DesktopMeshPriorityPort} over the desktop priority controller.
 * @param controller - client-mode controller exposing `status`, `beginMode`/`setMode` and optional `cancel`.
 * @returns adapter that propagates controller errors and never calls `undoLast`.
 */
export function createDesktopMeshPriorityPort(
  controller: DesktopPriorityController,
): DesktopMeshPriorityPort {
  const status = (): DesktopMeshPriorityStatus => {
    const raw = controller.status()
    const hasBeginMode = typeof controller.beginMode === 'function'
    const supported = raw.supported === undefined ? hasBeginMode : raw.supported && hasBeginMode
    const lastError = typeof raw.lastError === 'string' && raw.lastError !== '' ? raw.lastError : undefined
    return {
      supported,
      ...(typeof raw.mode === 'string' ? { mode: raw.mode } : {}),
      ...(typeof raw.phase === 'string' ? { phase: raw.phase } : {}),
      ...(lastError !== undefined ? { reason: lastError } : {}),
    }
  }

  const begin = async (input: { mode: DesktopMeshPriorityMode; requestId: string }): Promise<unknown> => {
    let result: unknown
    if (typeof controller.beginMode === 'function') {
      result = await controller.beginMode({ mode: input.mode, requestId: input.requestId })
    } else if (typeof controller.setMode === 'function') {
      result = await controller.setMode(input.mode)
    } else {
      throw Object.assign(/* plain-error: client-mode process control reports this string at its runtime/UI boundary; the desktop renderer does not bundle HarnessError. */ new Error('priority mode controller unavailable'), {
        code: 'AGENTOS_MESH_CAPABILITY_UNAVAILABLE',
      })
    }
    return assertAccepted(result)
  }

  const hasCancel = typeof controller.cancel === 'function'
  return {
    status,
    begin,
    ...(hasCancel
      ? { cancel: async (): Promise<unknown> => await controller.cancel?.() }
      : {}),
  }
}
