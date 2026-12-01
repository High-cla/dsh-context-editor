/**
 * Cut scheduling: apply now, defer to a cheaper moment, or refuse.
 *
 * The click is the only write intent; this decides *when* to honour it and always
 * binds the decision to the surface revision it was made on, so a revision change
 * discards a stale plan instead of reusing an old boundary (docs/10, P3).
 */
import type { CutCostEstimate } from './cost-model.ts'

export type CutDecision = 'apply' | 'defer' | 'refuse'

export interface CutScheduleInput {
  readonly estimate: CutCostEstimate
  /** Current context usage divided by the model window. */
  readonly pressureRatio: number
  readonly msSinceLastRequest: number
  /** How long the provider keeps a prefix cache alive. */
  readonly cacheTtlMs: number
  /** Surface revision the decision is bound to. */
  readonly revision: string
}

export interface CutScheduleDecision {
  readonly decision: CutDecision
  readonly reason: string
  readonly bindRevision: string
  readonly retryAfterMs?: number
}

/** Decide when to honour the click, and say why in one line. */
export function decideCutSchedule(input: CutScheduleInput): CutScheduleDecision {
  const revision = typeof input.revision === 'string' ? input.revision.trim() : ''
  if (revision === '') {
    return { decision: 'refuse', reason: 'the surface revision is unknown; a cut must be bound to the revision it was chosen on', bindRevision: '' }
  }
  if (input.pressureRatio >= 0.8) {
    return { decision: 'apply', reason: 'context pressure is ' + Math.round(input.pressureRatio * 100) + '% of the window; dropping the suffix outweighs any cache cost', bindRevision: revision }
  }
  if (input.estimate.confidence !== 'measured') {
    return { decision: 'defer', reason: 'provider cache usage is unknown, so the cut cannot be priced; the suffix is kept until usage is reported', bindRevision: revision }
  }
  const warm = input.estimate.cacheState === 'warm'
  if (warm && input.msSinceLastRequest < input.cacheTtlMs && input.estimate.netSavedUsd <= 0) {
    const retryAfterMs = Math.max(0, input.cacheTtlMs - input.msSinceLastRequest)
    return {
      decision: 'defer',
      reason: 'the retained prefix still sits in a warm cache and the cut would save nothing; waiting for the cache to expire costs less',
      bindRevision: revision,
      retryAfterMs,
    }
  }
  return { decision: 'apply', reason: 'the cut saves more than it costs at the current cache state', bindRevision: revision }
}