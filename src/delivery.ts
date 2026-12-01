/**
 * Delivery-boundary classification for the current session surface.
 *
 * DSH keeps no explicit "delivered" marker. The only evidence that a surface
 * node already reached the model is log-only: a `request/header` snapshot is
 * appended inside the step before dispatch, and an `assistant/message` proves a
 * request completed. Both are strictly ordered against the surface nodes, so the
 * highest of the two seqs is the last point known to be behind the model.
 *
 * Everything above that boundary is still undelivered and therefore safe to
 * rewrite; everything at or below it is preserved, because rewriting a delivered
 * node invalidates the provider prefix cache from the first changed token.
 */

/** Which log event established the boundary. */
export type DeliverySource = 'assistant/message' | 'request/header' | 'none'

/** Result of {@link deliveredBoundary}. */
export interface DeliveryBoundary {
  /** Highest seq known to be behind the model; 0 when nothing has been dispatched. */
  readonly seq: number
  /** Which event produced that seq. */
  readonly source: DeliverySource
  /**
   * True when the log ends mid-flight (an `assistant/attempt` with no landed
   * message), so the boundary cannot be trusted: callers must fail closed.
   */
  readonly unknown: boolean
}

/** Minimal log surface this module reads. */
export interface LoggedEvent {
  readonly seq: number
  readonly type: string
}

/**
 * Classify the delivered prefix of one session.
 * @param session - object exposing the append-only log (`session.log`).
 * @returns the boundary and whether it is trustworthy.
 */
export function deliveredBoundary(session: { readonly log: readonly LoggedEvent[] }): DeliveryBoundary {
  let seq = 0
  let source: DeliverySource = 'none'
  for (const event of session.log) {
    if (event.type !== 'assistant/message' && event.type !== 'request/header') continue
    if (event.seq <= seq) continue
    seq = event.seq
    source = event.type
  }
  const last = session.log.at(-1)
  return { seq, source, unknown: last?.type === 'assistant/attempt' }
}
