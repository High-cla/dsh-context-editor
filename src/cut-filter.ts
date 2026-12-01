/**
 * Request-side cut: drop the messages the user cut away, keep everything else.
 *
 * DSH derives each provider request from `Session.deriveMessages()` (its only
 * caller is the agent loop's request builder). Patching that one method per Session
 * keeps the stored log untouched. The cut is an explicit **id set**, not a slice:
 * a slice would also drop the messages the user sends after clicking, which is how
 * 0.3.0-rc.1 answered questions with canned lines — see docs/09-manual-prune-button.md.
 */

/** The slice of a message the cut needs. */
export interface MessageLike {
  readonly id?: unknown
  readonly role?: unknown
}

/** The recorded cut: boundary for reporting, dropped ids for behaviour. */
export interface CutSelection {
  /** Boundary message the user clicked; only used to explain and to detect drift. */
  readonly afterMessageId: string
  /** Ids of the model-visible messages removed from every later request. */
  readonly droppedIds: readonly string[]
}

/** One application of a cut. */
export interface CutApplication<T> {
  readonly messages: readonly T[]
  readonly applied: boolean
  /** nothing: no ids recorded; stale: none of them is on the wire any more. */
  readonly reason?: 'nothing' | 'stale'
  readonly kept: number
  readonly dropped: number
}

/**
 * Drop exactly the recorded message ids; every other message stays.
 * @param messages - the derived model-visible history, oldest first.
 * @param droppedIds - ids recorded when the user cut.
 * @returns the filtered list and what happened.
 */
export function applyCut<T extends MessageLike>(messages: readonly T[], droppedIds: readonly string[]): CutApplication<T> {
  if (droppedIds.length === 0) return { messages, applied: false, reason: 'nothing', kept: messages.length, dropped: 0 }
  const drop = new Set(droppedIds)
  const kept: T[] = []
  let dropped = 0
  for (const message of messages) {
    const id = message !== null && typeof message === 'object' ? (message as MessageLike).id : undefined
    if (typeof id === 'string' && drop.has(id)) {
      dropped += 1
      continue
    }
    kept.push(message)
  }
  if (dropped === 0) return { messages, applied: false, reason: 'stale', kept: messages.length, dropped: 0 }
  return { messages: kept, applied: true, kept: kept.length, dropped }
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
  readonly afterMessageId: string
  readonly droppedIds: readonly string[]
  readonly stats: CutFilterStats
}

interface Installed {
  state: { afterMessageId: string; droppedIds: readonly string[]; stats: CutFilterStats }
  original: () => readonly unknown[]
  dispose: () => void
}

const installed = new WeakMap<object, Installed>()

/**
 * Install (or retarget) the cut filter on one live Session.
 * @param session - object whose `deriveMessages` the agent loop calls.
 * @param selection - boundary id plus the ids to drop.
 * @returns the mutable state, whose stats the receipt reads.
 */
export function installCutFilter(session: object, selection: CutSelection): CutFilterState {
  const target = session as { deriveMessages?: () => readonly unknown[] }
  if (typeof target.deriveMessages !== 'function') throw new Error('this Session exposes no deriveMessages(); the cut filter cannot be installed.')
  const existing = installed.get(session)
  if (existing !== undefined) {
    existing.state.afterMessageId = selection.afterMessageId
    existing.state.droppedIds = [...selection.droppedIds]
    return existing.state
  }
  const original = target.deriveMessages.bind(session)
  const state: Installed['state'] = {
    afterMessageId: selection.afterMessageId,
    droppedIds: [...selection.droppedIds],
    stats: { applications: 0, lastKept: 0, lastDropped: 0, staleReads: 0 },
  }
  const patched = (): readonly unknown[] => {
    const all = original()
    if (!Array.isArray(all)) return all
    const result = applyCut(all as readonly MessageLike[], state.droppedIds)
    state.stats.lastKept = result.kept
    state.stats.lastDropped = result.dropped
    if (result.applied) state.stats.applications += 1
    else if (result.reason === 'stale') state.stats.staleReads += 1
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
