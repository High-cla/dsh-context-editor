/**
 * Atomic idle gate for the manual turn cut.
 *
 * The click is a user intent, not a lock: the write must claim the agent's
 * true-idle phase atomically. `Agent.runMaintenance` does that — it claims the
 * phase synchronously and throws when a turn or another maintenance task
 * already owns the agent (dsh-agent/lib/types/runtime-types.d.ts:193-202).
 *
 * Two cheaper predicates run first so the refusal explains itself: a non-idle
 * status, and queued inbox work that would race the cut.
 */

/** The slice of `Agent` this gate needs; kept structural so tests need no host. */
export interface IdleAgentLike {
  readonly status?: string
  readonly inbox?: {
    readonly nextTurn?: readonly unknown[]
    readonly nextStep?: readonly unknown[]
  }
  readonly runMaintenance?: (task: (signal: AbortSignal) => Promise<unknown>) => Promise<unknown>
}

/** Queued messages that have not started a turn yet. */
export function pendingInboxCount(agent: IdleAgentLike): number {
  return (agent.inbox?.nextTurn?.length ?? 0) + (agent.inbox?.nextStep?.length ?? 0)
}

/**
 * Run one write inside the agent's atomically-claimed idle phase.
 * @param agent - the invoking Agent (structural subset).
 * @param task - the write; receives a signal aborted by host cancellation.
 * @throws when the agent is busy, has queued input, or offers no atomic gate.
 */
export async function runIdleWriteGate<T>(
  agent: unknown,
  task: (signal: AbortSignal) => T | Promise<T>,
): Promise<T> {
  const target = (agent ?? {}) as IdleAgentLike
  if (target.status !== 'idle') {
    throw new Error('the Session is not idle (status: ' + String(target.status ?? 'unknown') + '); refusing to write.')
  }
  const pending = pendingInboxCount(target)
  if (pending > 0) {
    throw new Error('the Session has ' + pending + ' pending inbox item(s); a cut would race queued work.')
  }
  if (typeof target.runMaintenance !== 'function') {
    throw new Error('the host exposes no atomic idle gate (Agent.runMaintenance); refusing to write.')
  }
  return await target.runMaintenance(async (signal: AbortSignal) => await task(signal)) as T
}
