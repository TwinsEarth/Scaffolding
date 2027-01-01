/**
 * Public types and typed errors for integration seams (W2M, IM2A, LayerFS, Rattle).
 *
 * @module @deepseek-ai/dsh-integration-seams/types
 */

import { HarnessError } from '@deepseek-ai/dsh-error'

/** Machine-readable error codes for integration seam operations. */
export type IntegrationSeamsErrorCode =
  | 'INVALID_SEAM_CONFIG'
  | 'SEAM_NOT_FOUND'
  | 'SEAM_CLOSED'
  | 'LAYERFS_UNAVAILABLE'
  | 'LAYERFS_MOUNT_FAILED'
  | 'LAYERFS_SNAPSHOT_FAILED'
  | 'LAYERFS_SNAPSHOT_NOT_FOUND'
  | 'LAYERFS_SNAPSHOT_HASH_MISMATCH'
  | 'LAYERFS_COMMIT_MISSING'
  | 'LAYERFS_PROMOTE_FAILED'
  | 'LAYERFS_PROMOTION_DENIED'
  | 'LAYERFS_HANDLE_INVALID'
  | 'RATTLE_VERIFIER_MISSING'
  | 'BROKER_UNAVAILABLE'

/** Typed error for integration seam configuration and lifecycle failures. */
export class IntegrationSeamsError extends HarnessError {
  /** Stable machine code. */
  override readonly code: IntegrationSeamsErrorCode

  /**
   * Construct an integration seam error.
   * @param message - human-readable message.
   * @param code - stable error code.
   */
  constructor(message: string, code: IntegrationSeamsErrorCode) {
    super(message, code)
    this.name = 'IntegrationSeamsError'
    this.code = code
  }
}

/** Service configuration for `ctx.integrationSeams`. */
export interface IntegrationSeamsConfig {
  readonly dataDir: string
  readonly defaultStore: string
  readonly layerfsSandbox: string
  readonly layerfsHostWorkspace: string
  readonly layerfsIsolation: string
}

/** Summary entry for a registered network seam. */
export interface NetworkSeamInfo {
  readonly id: string
  readonly family: 'w2m' | 'im2a'
  readonly allowedTargetCount: number
  readonly closed: boolean
}

/** Result of attaching selected seams to `ctx.executionBroker`. */
export interface AttachBrokerSummary {
  readonly backendRegistered: boolean
  readonly checkpointBridgeAttached: boolean
  readonly promotionGateAttached: boolean
}
