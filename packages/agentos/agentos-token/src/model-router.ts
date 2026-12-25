import {
  AgentOsError,
  DEFAULT_MODEL_NAME,
  DEFAULT_MODEL_PROVIDER,
} from '@deepseek-ai/dsh-agentos-core'

/**
 * Model target selected by the router.
 */
export interface ModelTarget {
  readonly provider: string
  readonly model: string
}

/**
 * Model selection result with routing explanation.
 */
export interface ModelRouteDecision extends ModelTarget {
  readonly upgraded: boolean
  readonly reason: string
}

/**
  * Deterministic model router: DeepSeek Flash by default, upgrade only when the user explicitly enabled `allowModelUpgrade` and
  * benefit/headroom rules pass. Never silently upgrades on failure.
 */
export class ModelRouter {
  /**
   * Return the pinned default model (`deepseek-official` / `deepseek-flash`).
   * @returns default model target.
   */
  defaultTarget(): ModelTarget {
    return { provider: DEFAULT_MODEL_PROVIDER, model: DEFAULT_MODEL_NAME }
  }

  /**
   * Choose the model for one call after budget checks.
   * @param input - candidate requested model and policy rules.
   * @returns chosen model target and routing reason.
   */
  route(input: {
    allowModelUpgrade: boolean
    requestedProvider?: string | undefined
    requestedModel?: string | undefined
    benefitScore?: number | undefined
    escalationMinBenefit: number
    estimatedCall: number
    remainingTask: number
  }): ModelRouteDecision {
    const requestedProvider = input.requestedProvider ?? DEFAULT_MODEL_PROVIDER
    const requestedModel = input.requestedModel ?? DEFAULT_MODEL_NAME
    if (!input.allowModelUpgrade) {
      return {
        provider: DEFAULT_MODEL_PROVIDER,
        model: DEFAULT_MODEL_NAME,
        upgraded: false,
        reason: 'allowModelUpgrade=false: 默认固定 deepseek-flash，拒绝升级更强模型',
      }
    }
    const isNonFlash = requestedModel !== DEFAULT_MODEL_NAME
    const benefit = input.benefitScore ?? 0
    const benefitOk = benefit >= input.escalationMinBenefit
    const fits = input.estimatedCall <= input.remainingTask
    if (isNonFlash && benefitOk && fits) {
      return {
        provider: requestedProvider,
        model: requestedModel,
        upgraded: true,
        reason: '用户已显式开启模型升级且收益比与预算条件满足',
      }
    }
    return {
      provider: DEFAULT_MODEL_PROVIDER,
      model: DEFAULT_MODEL_NAME,
      upgraded: false,
      reason: '不满足升级条件，回落到 deepseek-flash',
    }
  }

  /**
    * Handle Flash unavailability / authentication failure. Never switches to a more expensive model unless the caller supplies an
    * explicit user-confirmed fallback (`confirmationId` from user interaction). Otherwise throws.
   * @param reason - provider error description (already free of credentials).
   * @param approvedFallback - explicit user-approved fallback model and confirmation id.
   * @returns model target to use when a valid user-approved fallback exists.
   * @throws `AgentOsError` with code `AGENTOS_FLASH_UNAVAILABLE_CONFIRM_REQUIRED`.
   */
  resolveFlashUnavailable(
    reason: string,
    approvedFallback?: { provider: string; model: string; confirmationId: string },
  ): ModelTarget & { fallbackConfirmed: boolean; reason: string } {
    if (
      approvedFallback !== undefined
      && approvedFallback.confirmationId.trim().length > 0
      && approvedFallback.provider.trim().length > 0
      && approvedFallback.model.trim().length > 0
    ) {
      return {
        provider: approvedFallback.provider,
        model: approvedFallback.model,
        fallbackConfirmed: true,
        reason: `Flash 不可用；按用户确认（${approvedFallback.confirmationId}）降级到 ${approvedFallback.provider}/${approvedFallback.model}`,
      }
    }
    throw new AgentOsError(
      'AGENTOS_FLASH_UNAVAILABLE_CONFIRM_REQUIRED',
      `DeepSeek Flash 当前不可用（${reason}）。禁止静默切换到更贵模型；请确认重试 Flash 或显式批准降级模型。`,
      { silentSwitchBlocked: true },
    )
  }
}
