/**
 * Entry point for `@deepseek-ai/dsh-integration-seams` (`ctx.integrationSeams`).
 *
 * @module @deepseek-ai/dsh-integration-seams
 */

import IntegrationSeamsService from './service.ts'

export { IntegrationSeamsService, IntegrationSeamsService as default }
export type { AttachToBrokerOptions, BrokerAttachTarget, LayerFsBackendFactoryOptions, LayerFsBridgeFactoryOptions } from './service.ts'

export {
  Im2aNetworkSeam,
  isTargetAllowed,
  W2mNetworkSeam,
  type Im2aHttpInit,
  type Im2aHttpResponse,
  type Im2aInboundMessage,
  type Im2aPollResult,
  type Im2aSeamOptions,
  type Im2aTransport,
  type NetworkHealthResult,
  type NetworkSeam,
  type NetworkSendInput,
  type NetworkSendResult,
  type W2mAdapterPort,
  type W2mBridgePort,
  type W2mChatPortInput,
  type W2mSeamOptions,
} from './network-seam.ts'

export {
  LayerFsCheckpointBridgeAdapter,
  LayerFsWorkspaceBackend,
  sanitizeLayerName,
  toLayerProject,
  type LayerFsBackendOptions,
  type LayerFsBridgeOptions,
  type LayerFsPort,
  type LayerFsPortResult,
  type LayerFsWorkspaceState,
} from './layerfs-seam.ts'

export {
  RattleVerificationSeam,
  type RattleBundleVerification,
  type RattleProveOutcome,
  type RattleSeamOptions,
  type RattleVerifierPort,
} from './rattle-seam.ts'

export { IntegrationSeamsError } from './types.ts'
export type {
  AttachBrokerSummary,
  IntegrationSeamsConfig,
  IntegrationSeamsErrorCode,
  NetworkSeamInfo,
} from './types.ts'
