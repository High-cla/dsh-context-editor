/**
 * Cut circuit breaker (docs/10, P3 item 5).
 *
 * Consecutive failures that are attributable to this plugin's own path — an
 * append/format rejection, a provider-mapping refusal, a reconciliation error —
 * suspend further writes and leave read-only diagnostics. A success resets it.
 * The state is a plain object so the host can keep one per process and a test
 * can drive it without touching the filesystem.
 */

export type FailureKind = 'append' | 'mapping' | 'reconcile'

export interface BreakerState {
  /** Consecutive attributable failures. */
  failures: number
  /** Kind of the latest failure, for the diagnostic line. */
  kind?: FailureKind
}

export interface BreakerPolicy {
  /** Failures that open the breaker (default 3). */
  readonly threshold?: number
}

const DEFAULT_THRESHOLD = 3

/** A fresh, closed breaker. */
export function createBreakerState(): BreakerState {
  return { failures: 0 }
}

/** Record one attributable failure; returns the same state for chaining. */
export function recordFailure(state: BreakerState, kind: FailureKind, policy: BreakerPolicy = {}): BreakerState {
  state.failures += 1
  state.kind = kind
  void (policy.threshold ?? DEFAULT_THRESHOLD)
  return state
}

/** A success closes the breaker again. */
export function recordSuccess(state: BreakerState): BreakerState {
  state.failures = 0
  delete state.kind
  return state
}

/**
 * Why writes are suspended, or undefined while the breaker is closed.
 * @param state - breaker state owned by the host.
 * @param policy - optional threshold override.
 */
export function breakerBlockReason(state: BreakerState, policy: BreakerPolicy = {}): string | undefined {
  const threshold = policy.threshold ?? DEFAULT_THRESHOLD
  if (state.failures < threshold) return undefined
  return state.failures + ' consecutive cut failures (' + (state.kind ?? 'unknown')
    + ') were attributable to this plugin, so writes are suspended; only read-only diagnostics are allowed until a restart or a manual reset.'
}