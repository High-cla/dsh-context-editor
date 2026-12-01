#!/usr/bin/env node
// Cost model: retained prefix priced apart from the removed suffix, prices injected.
import assert from 'node:assert/strict'
import { estimateCutCost } from '../src/cache/cost-model.ts'

const prices = { inputPerMTok: 15, cacheReadPerMTok: 1.5, cacheWritePerMTok: 18.75 }

// 1. Warm cache with full coverage: reads are cheap, nothing billed as new input.
const warm = estimateCutCost({ retainedTokens: 100_000, retainedCachedTokens: 100_000, removedTokens: 20_000, removedCachedTokens: 20_000, prices, cacheState: 'warm' })
assert.equal(warm.cacheReadTokens, 100_000)
assert.equal(warm.cacheWriteTokens, 0)
assert.equal(warm.confidence, 'measured')
assert.ok(Math.abs(warm.estimatedExtraCostUsd - 0.15) < 1e-9)
assert.ok(Math.abs(warm.estimatedSavedUsd - 0.03) < 1e-9)

// 2. Warm cache with partial coverage: the uncovered prefix is re-written at cache-write price.
const partial = estimateCutCost({ retainedTokens: 100_000, retainedCachedTokens: 40_000, removedTokens: 0, removedCachedTokens: 0, prices, cacheState: 'warm' })
assert.equal(partial.cacheWriteTokens, 60_000)
assert.ok(Math.abs(partial.estimatedExtraCostUsd - (0.06 + 1.125)) < 1e-9)

// 3. Cold cache: the whole retained prefix is billed as new input.
const cold = estimateCutCost({ retainedTokens: 50_000, removedTokens: 10_000, prices, cacheState: 'cold' })
assert.ok(Math.abs(cold.estimatedExtraCostUsd - 0.75) < 1e-9)
assert.ok(Math.abs(cold.estimatedSavedUsd - 0.15) < 1e-9)
assert.equal(cold.confidence, 'assumed')
assert.match(cold.assumptions.join(' '), /cache is cold/)

// 4. Unknown state is priced as warm and says so.
const unknown = estimateCutCost({ retainedTokens: 10_000, retainedCachedTokens: 5_000, removedTokens: 1_000, prices, cacheState: 'unknown' })
assert.match(unknown.assumptions.join(' '), /unknown; the retained prefix is priced as if it were warm/)
assert.equal(unknown.confidence, 'assumed')

// 5. Missing cached counts never invent coverage.
const bare = estimateCutCost({ retainedTokens: 1_000, removedTokens: 1_000, prices, cacheState: 'warm' })
assert.equal(bare.cacheReadTokens, 0)
assert.match(bare.assumptions.join(' '), /coverage assumed 0/)

// 6. Removed cached tokens are saved at the cache-read price, not the input price.
const mixed = estimateCutCost({ retainedTokens: 0, removedTokens: 100_000, removedCachedTokens: 100_000, prices, cacheState: 'cold' })
assert.ok(Math.abs(mixed.estimatedSavedUsd - 0.15) < 1e-9)

// 7. Negative input is clamped, not trusted.
const clamped = estimateCutCost({ retainedTokens: -5, removedTokens: -5, prices, cacheState: 'cold' })
assert.equal(clamped.retainedTokens, 0)
assert.equal(clamped.removedTokens, 0)
assert.equal(clamped.netSavedUsd, 0)

console.log('COST MODEL OK')
