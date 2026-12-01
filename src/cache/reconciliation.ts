/**
 * Reconcile the cut estimate against the next real provider request.
 *
 * Providers that report no usage leave the result `unknown`; this module never
 * fabricates a saving from local token estimates (docs/10, P3 item 4).
 */
import type { CutCostEstimate, ProviderPrices } from './cost-model.ts'

export interface UsageSample {
  readonly inputTokens: number
  readonly cachedTokens?: number
}

export interface CutReconciliation {
  readonly status: 'known' | 'unknown'
  readonly estimatedSavedUsd: number
  readonly actualSavedUsd?: number
  readonly deviationUsd?: number
  readonly deviationPct?: number
  readonly bias?: 'over' | 'under' | 'even'
  readonly note: string
}

function price(inputTokens: number, cachedTokens: number, prices: ProviderPrices): number {
  const cached = Math.min(Math.max(cachedTokens, 0), Math.max(inputTokens, 0))
  return ((inputTokens - cached) / 1_000_000) * prices.inputPerMTok + (cached / 1_000_000) * prices.cacheReadPerMTok
}

/** Compare the pre-cut estimate with the first post-cut usage sample. */
export function reconcileCut(input: {
  readonly estimate: CutCostEstimate
  readonly prices: ProviderPrices
  readonly before: UsageSample
  readonly after?: UsageSample
}): CutReconciliation {
  const estimated = input.estimate.estimatedSavedUsd
  if (input.after === undefined) {
    return { status: 'unknown', estimatedSavedUsd: estimated, note: 'no post-cut usage sample yet; the next provider request has not been accounted' }
  }
  const beforeCost = price(input.before.inputTokens, input.before.cachedTokens ?? 0, input.prices)
  const afterCost = price(input.after.inputTokens, input.after.cachedTokens ?? 0, input.prices)
  const actual = beforeCost - afterCost
  const deviation = actual - estimated
  const deviationPct = estimated === 0 ? undefined : (deviation / Math.abs(estimated)) * 100
  return {
    status: 'known',
    estimatedSavedUsd: estimated,
    actualSavedUsd: actual,
    deviationUsd: deviation,
    ...(deviationPct === undefined ? {} : { deviationPct }),
    bias: Math.abs(deviation) < 1e-9 ? 'even' : deviation > 0 ? 'under' : 'over',
    note: 'measured against the first post-cut provider usage sample',
  }
}