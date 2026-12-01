/**
 * Retained-prefix cache cost model.
 *
 * After a cut at turn B in A → B → C → D, the next request is A → B → new input.
 * C/D are never sent again, so their input cost is genuinely saved; the retained
 * prefix keeps (or loses) whatever provider cache coverage it already had. Prices
 * come from the caller — no model-specific ratio is hard-coded here (docs/11-release-acceptance.md).
 */

export interface ProviderPrices {
  readonly inputPerMTok: number
  readonly cacheReadPerMTok: number
  readonly cacheWritePerMTok: number
}

export type CacheState = 'warm' | 'cold' | 'unknown'

export interface CutCostInput {
  /** Tokens that stay on the wire (the selected turn and its prefix). */
  readonly retainedTokens: number
  /** Of those, how many the provider already caches. */
  readonly retainedCachedTokens?: number
  /** Tokens the cut removes from every later request. */
  readonly removedTokens: number
  readonly removedCachedTokens?: number
  readonly prices: ProviderPrices
  readonly cacheState: CacheState
}

export interface CutCostEstimate {
  readonly cacheState: CacheState
  /** `measured` only when cached-token counts came from real usage. */
  readonly confidence: 'measured' | 'assumed'
  readonly retainedTokens: number
  readonly removedTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly estimatedExtraCostUsd: number
  readonly estimatedSavedUsd: number
  readonly netSavedUsd: number
  readonly assumptions: readonly string[]
}

function clamp(value: number | undefined, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.min(value, max)
}

function usd(tokens: number, perMTok: number): number {
  return (tokens / 1_000_000) * perMTok
}

/** Estimate the cache cost of one cut, separating retained-prefix cost from saved suffix. */
export function estimateCutCost(input: CutCostInput): CutCostEstimate {
  const retained = Math.max(0, input.retainedTokens)
  const removed = Math.max(0, input.removedTokens)
  const cached = clamp(input.retainedCachedTokens, retained)
  const removedCached = clamp(input.removedCachedTokens, removed)
  const assumptions: string[] = []

  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let extraCost = 0
  if (input.cacheState === 'warm') {
    cacheReadTokens = cached
    cacheWriteTokens = Math.max(0, retained - cached)
    extraCost = usd(cacheReadTokens, input.prices.cacheReadPerMTok) + usd(cacheWriteTokens, input.prices.cacheWritePerMTok)
    assumptions.push('the retained prefix keeps its cache coverage up to ' + cached + ' token(s)')
  } else if (input.cacheState === 'cold') {
    extraCost = usd(retained, input.prices.inputPerMTok)
    assumptions.push('the provider cache is cold, so the retained prefix is billed as new input')
  } else {
    cacheReadTokens = cached
    extraCost = usd(cached, input.prices.cacheReadPerMTok) + usd(retained - cached, input.prices.inputPerMTok)
    assumptions.push('cache state unknown; the retained prefix is priced as if it were warm')
  }
  if (input.retainedCachedTokens === undefined) {
    assumptions.push('retained cached-token count missing; coverage assumed 0')
  }

  const saved = usd(removed - removedCached, input.prices.inputPerMTok) + usd(removedCached, input.prices.cacheReadPerMTok)
  const measured = input.cacheState !== 'unknown' && input.retainedCachedTokens !== undefined && input.removedCachedTokens !== undefined
  return {
    cacheState: input.cacheState,
    confidence: measured ? 'measured' : 'assumed',
    retainedTokens: retained,
    removedTokens: removed,
    cacheReadTokens,
    cacheWriteTokens,
    estimatedExtraCostUsd: extraCost,
    estimatedSavedUsd: saved,
    netSavedUsd: saved - extraCost,
    assumptions,
  }
}