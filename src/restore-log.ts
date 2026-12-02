/**
 * The last restore failure per Session.
 *
 * Restoring a stored cut happens on the request path (agent/pre-step). When it fails
 * the request must still go through, so the failure is recorded here instead of
 * thrown: /context-prune status reads it back and the host logger gets one warning.
 * Bounded on purpose — this is diagnostics, not a history.
 */

/** What the command and the status command share. */
export interface RestoreLog {
  /** Remember why one Session's stored cut could not be installed. */
  noteFailure(sessionId: string, reason: string): void
  /** Forget a Session's failure (a later restore succeeded, or the cut was cleared). */
  forget(sessionId: string): void
  /** The most recent failure for one Session. */
  failure(sessionId: string): string | undefined
  /** Sessions with a recorded failure, newest first. */
  failures(): readonly { readonly sessionId: string; readonly reason: string }[]
}

/** Default cap on remembered failures. */
export const RESTORE_LOG_LIMIT = 32

/**
 * Create a bounded restore log.
 * @param limit - how many Sessions to remember.
 * @returns the log.
 */
export function createRestoreLog(limit: number = RESTORE_LOG_LIMIT): RestoreLog {
  const entries = new Map<string, string>()
  return {
    noteFailure(sessionId: string, reason: string): void {
      // Re-inserting keeps the newest failure last in insertion order.
      entries.delete(sessionId)
      entries.set(sessionId, reason)
      while (entries.size > Math.max(1, limit)) {
        const oldest = entries.keys().next()
        if (oldest.done === true) break
        entries.delete(oldest.value)
      }
    },
    forget(sessionId: string): void {
      entries.delete(sessionId)
    },
    failure(sessionId: string): string | undefined {
      return entries.get(sessionId)
    },
    failures(): readonly { readonly sessionId: string; readonly reason: string }[] {
      return [...entries].reverse().map(([sessionId, reason]) => ({ sessionId, reason }))
    },
  }
}
