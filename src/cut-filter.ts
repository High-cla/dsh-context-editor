/**
 * Request-side cut: drop every model-visible message after one boundary message.
 *
 * DSH derives each provider request from \`Session.deriveMessages()\` (its only
 * caller is the agent loop's request builder). Patching that one method per Session
 * keeps the stored log untouched while every later request in this Session carries
 * the kept prefix only. See docs/09-manual-prune-button.md for why nothing is written.
 */

/** The slice of a message the cut needs. */
export interface MessageLike {
  readonly id?: unknown
  readonly role?: unknown
}

/** One application of a cut. */
export interface CutApplication<T> {
  readonly messages: readonly T[]
  readonly applied: boolean
  /** absent: the boundary message is gone; already: nothing followed it. */
  readonly reason?: 'absent' | 'already'
  readonly kept: number
  readonly dropped: number
}

/**
 * Trim a message list after the boundary message, inclusive of that message.
 * @param messages - the derived model-visible history, oldest first.
 * @param afterMessageId - id of the last message to keep.
 * @returns the trimmed list and what happened.
 */
export function applyCut<T extends MessageLike>(messages: readonly T[], afterMessageId: string): CutApplication<T> {
  const index = messages.findIndex((message) => message !== null && typeof message === 'object' && (message as MessageLike).id === afterMessageId)
  if (index < 0) return { messages, applied: false, reason: 'absent', kept: messages.length, dropped: 0 }
  if (index === messages.length - 1) return { messages, applied: false, reason: 'already', kept: messages.length, dropped: 0 }
  return { messages: messages.slice(0, index + 1), applied: true, kept: index + 1, dropped: messages.length - index - 1 }
}

/** What the installed filter has done so far. */
export interface CutFilterStats {
  applications: number
  lastKept: number
  lastDropped: number
  staleReads: number
}

/** State of the filter installed on one Session. */
export interface CutFilterState {
  afterMessageId: string
  readonly stats: CutFilterStats
}

interface Installed {
  state: CutFilterState
  original: () => readonly unknown[]
  dispose: () => void
}

const installed = new WeakMap<object, Installed>()

/**
 * Install (or move) the cut filter on one live Session.
 * @param session - object whose \`deriveMessages\` the agent loop calls.
 * @param afterMessageId - id of the last message each request keeps.
 * @returns the mutable state, whose stats the receipt reads.
 */
export function installCutFilter(session: object, afterMessageId: string): CutFilterState {
  const target = session as { deriveMessages?: () => readonly unknown[] }
  if (typeof target.deriveMessages !== 'function') throw new Error('this Session exposes no deriveMessages(); the cut filter cannot be installed.')
  const existing = installed.get(session)
  if (existing !== undefined) {
    existing.state.afterMessageId = afterMessageId
    return existing.state
  }
  const original = target.deriveMessages.bind(session)
  const state: CutFilterState = { afterMessageId, stats: { applications: 0, lastKept: 0, lastDropped: 0, staleReads: 0 } }
  const patched = (): readonly unknown[] => {
    const all = original()
    if (!Array.isArray(all)) return all
    const result = applyCut(all as readonly MessageLike[], state.afterMessageId)
    state.stats.lastKept = result.kept
    state.stats.lastDropped = result.dropped
    if (result.applied) state.stats.applications += 1
    else if (result.reason === 'absent') state.stats.staleReads += 1
    return result.messages as readonly unknown[]
  }
  target.deriveMessages = patched
  const dispose = (): void => {
    if (target.deriveMessages === patched) target.deriveMessages = original
    installed.delete(session)
  }
  installed.set(session, { state, original, dispose })
  return state
}

/** The filter state of one Session, when a filter is installed. */
export function cutFilterState(session: object): CutFilterState | undefined {
  return installed.get(session)?.state
}

/**
 * Remove the filter, restoring the Session's own method.
 * @param session - object the filter was installed on.
 * @returns whether a filter was installed.
 */
export function removeCutFilter(session: object): boolean {
  const existing = installed.get(session)
  if (existing === undefined) return false
  existing.dispose()
  return true
}
