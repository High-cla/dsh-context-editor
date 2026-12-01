// P3 contract: retained-prefix cost model, schedule decisions, reconciliation, usage normalization.
import assert from 'node:assert/strict'
import { estimateCutCost } from '../src/cache/cost-model.ts'
import { decideCutSchedule } from '../src/cache/scheduler.ts'
import { reconcileCut } from '../src/cache/reconciliation.ts'
import { normalizeUsage } from '../src/adapters/provider-usage.ts'
import { createBreakerState, recordFailure, recordSuccess, breakerBlockReason } from '../src/cache/breaker.ts'

const PRICES = { inputPerMTok: 1, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1.25 }
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`)

// 1. Warm prefix, uncached suffix: the suffix was going to be paid at input price.
{
  const e = estimateCutCost({
    retainedTokens: 1000, retainedCachedTokens: 1000,
    removedTokens: 500_000, removedCachedTokens: 0,
    prices: PRICES, cacheState: 'warm',
  })
  assert.equal(e.cacheState, 'warm')
  assert.equal(e.confidence, 'measured')
  near(e.estimatedSavedUsd, 0.5)
  near(e.estimatedExtraCostUsd, 0.0001)
  near(e.netSavedUsd, 0.4999)
}

// 2. A cold cache re-sends the whole retained prefix: that is the real extra cost.
{
  const e = estimateCutCost({
    retainedTokens: 100_000, retainedCachedTokens: 100_000,
    removedTokens: 10_000, removedCachedTokens: 0,
    prices: PRICES, cacheState: 'cold',
  })
  near(e.estimatedExtraCostUsd, 0.1)
  near(e.estimatedSavedUsd, 0.01)
  assert.ok(e.netSavedUsd < 0)
}

// 3. Removed nodes that were themselves cached only save the cache-read price.
{
  const e = estimateCutCost({
    retainedTokens: 100, retainedCachedTokens: 100,
    removedTokens: 1_000_000, removedCachedTokens: 1_000_000,
    prices: PRICES, cacheState: 'warm',
  })
  near(e.estimatedSavedUsd, 0.1)
}

// 4. Unknown usage is reported as assumed, never as measured.
{
  const e = estimateCutCost({
    retainedTokens: 1000, removedTokens: 1000,
    prices: PRICES, cacheState: 'unknown',
  })
  assert.equal(e.confidence, 'assumed')
  assert.equal(e.cacheState, 'unknown')
  assert.ok(e.assumptions.some((a) => /cache state unknown/.test(a)))
}

// 5. Prices come from the caller, not from a hard-coded model ratio.
{
  const cheap = estimateCutCost({ retainedTokens: 1000, retainedCachedTokens: 1000, removedTokens: 1_000_000, removedCachedTokens: 0, prices: PRICES, cacheState: 'warm' })
  const dear = estimateCutCost({ retainedTokens: 1000, retainedCachedTokens: 1000, removedTokens: 1_000_000, removedCachedTokens: 0, prices: { ...PRICES, inputPerMTok: 15 }, cacheState: 'warm' })
  near(cheap.estimatedSavedUsd, 1)
  near(dear.estimatedSavedUsd, 15)
}

// --- scheduler -------------------------------------------------------------
const warmNegative = () => estimateCutCost({ retainedTokens: 100_000, retainedCachedTokens: 100_000, removedTokens: 100, removedCachedTokens: 0, prices: PRICES, cacheState: 'warm' })

// 6. Context pressure wins over cache economics.
{
  const d = decideCutSchedule({ estimate: warmNegative(), pressureRatio: 0.9, msSinceLastRequest: 1000, cacheTtlMs: 300_000, revision: 'r1' })
  assert.equal(d.decision, 'apply')
  assert.equal(d.bindRevision, 'r1')
  assert.match(d.reason, /pressure/)
}

// 7. A warm cache worth more than the cut: defer until it expires, bound to the revision.
{
  const d = decideCutSchedule({ estimate: warmNegative(), pressureRatio: 0.3, msSinceLastRequest: 60_000, cacheTtlMs: 300_000, revision: 'r2' })
  assert.equal(d.decision, 'defer')
  assert.equal(d.retryAfterMs, 240_000)
  assert.equal(d.bindRevision, 'r2')
}

// 8. Unknown usage at low pressure: defer, and say why instead of inventing a number.
{
  const e = estimateCutCost({ retainedTokens: 1000, removedTokens: 1000, prices: PRICES, cacheState: 'unknown' })
  const d = decideCutSchedule({ estimate: e, pressureRatio: 0.2, msSinceLastRequest: 10_000, cacheTtlMs: 300_000, revision: 'r3' })
  assert.equal(d.decision, 'defer')
  assert.match(d.reason, /usage|unknown/i)
}

// 9. Cold cache with real savings: apply now.
{
  const e = estimateCutCost({ retainedTokens: 1000, retainedCachedTokens: 0, removedTokens: 500_000, removedCachedTokens: 0, prices: PRICES, cacheState: 'cold' })
  const d = decideCutSchedule({ estimate: e, pressureRatio: 0.4, msSinceLastRequest: 400_000, cacheTtlMs: 300_000, revision: 'r4' })
  assert.equal(d.decision, 'apply')
}

// --- reconciliation --------------------------------------------------------
// 10. A real after-sample reconciles the estimate.
{
  const e = estimateCutCost({ retainedTokens: 1000, retainedCachedTokens: 1000, removedTokens: 500_000, removedCachedTokens: 0, prices: PRICES, cacheState: 'warm' })
  const r = reconcileCut({ estimate: e, prices: PRICES, before: { inputTokens: 600_000, cachedTokens: 0 }, after: { inputTokens: 1_000, cachedTokens: 0 } })
  assert.equal(r.status, 'known')
  near(r.actualSavedUsd, 0.599)
  assert.ok(r.deviationPct !== undefined)
}

// 11. No after-sample: unknown, with no fabricated saving.
{
  const e = estimateCutCost({ retainedTokens: 1000, retainedCachedTokens: 1000, removedTokens: 500_000, removedCachedTokens: 0, prices: PRICES, cacheState: 'warm' })
  const r = reconcileCut({ estimate: e, prices: PRICES, before: { inputTokens: 600_000, cachedTokens: 0 } })
  assert.equal(r.status, 'unknown')
  assert.equal(r.actualSavedUsd, undefined)
}

// --- provider usage normalization ------------------------------------------
// 12. Anthropic, DeepSeek/OpenAI and cache-hit shapes all normalize.
{
  assert.deepEqual(normalizeUsage({ input_tokens: 10, cache_read_input_tokens: 4, cache_creation_input_tokens: 2, output_tokens: 3 }),
    { inputTokens: 10, cachedTokens: 4, cacheWriteTokens: 2, outputTokens: 3, shape: 'anthropic' })
  assert.deepEqual(normalizeUsage({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 40 }, completion_tokens: 7 }),
    { inputTokens: 100, cachedTokens: 40, cacheWriteTokens: 0, outputTokens: 7, shape: 'openai' })
  assert.deepEqual(normalizeUsage({ input: 100, cached: 90, output: 5 }),
    { inputTokens: 100, cachedTokens: 90, cacheWriteTokens: 0, outputTokens: 5, shape: 'compact' })
  assert.equal(normalizeUsage({}), undefined)
  assert.equal(normalizeUsage(null), undefined)
  assert.doesNotThrow(() => normalizeUsage({ input: 'many' }))
  assert.equal(normalizeUsage({ input: 'many' }), undefined)
}

// --- circuit breaker -------------------------------------------------------
// 13. Three attributable failures suspend writes; one success resets it.
{
  const state = createBreakerState()
  assert.equal(breakerBlockReason(state), undefined)
  recordFailure(state, 'append')
  recordFailure(state, 'append')
  assert.equal(breakerBlockReason(state), undefined, 'below the threshold writes stay allowed')
  recordFailure(state, 'append')
  assert.match(breakerBlockReason(state) ?? '', /3 consecutive.*append/)
  recordSuccess(state)
  assert.equal(breakerBlockReason(state), undefined, 'a success closes the breaker')
}

// 14. A non-fixed cache block: the same cut priced per real cached coverage.
{
  const partial = estimateCutCost({ retainedTokens: 1000, retainedCachedTokens: 600, removedTokens: 2000, removedCachedTokens: 0, prices: PRICES, cacheState: 'warm' })
  const full = estimateCutCost({ retainedTokens: 1000, retainedCachedTokens: 1000, removedTokens: 2000, removedCachedTokens: 0, prices: PRICES, cacheState: 'warm' })
  near(partial.estimatedExtraCostUsd, 600 * 0.1 / 1e6 + 400 * 1.25 / 1e6)
  near(full.estimatedExtraCostUsd, 1000 * 0.1 / 1e6)
  assert.ok(partial.estimatedExtraCostUsd > full.estimatedExtraCostUsd, 'uncached prefix tokens cost more than cached ones')
}

console.log('P3 CACHE OK')