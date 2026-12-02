/**
 * Request-side cut: drop the messages the user cut away, keep everything else.
 *
 * DSH derives each provider request from `Session.deriveMessages()` (its only caller is
 * the agent loop's request builder). Patching that one method per Session keeps the
 * stored log untouched. The cut is an explicit **id set**, not a slice: a slice would
 * also drop the messages the user sends after clicking, which is how 0.3.0-rc.1
 * answered questions with canned lines — see docs/09-manual-prune-button.md.
 *
 * Every install is owned by a registry: the default one backs the module-level
 * helpers, and the plugin disposes it with its own fiber so an unload or HMR reload
 * leaves no wrapper behind (docs/12-follow-up-development-roadmap.md, P0-A).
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
  /** Recorded ids that were not on the wire in this derivation. */
  readonly missing: number
}

/**
 * Drop exactly the recorded message ids; every other message stays.
 * @param messages - the derived model-visible history, oldest first.
 * @param droppedIds - ids recorded when the user cut.
 * @returns the filtered list and what happened.
 */
export function applyCut<T extends MessageLike>(messages: readonly T[], droppedIds: readonly string[]): CutApplication<T> {
  if (droppedIds.length === 0) return { messages, applied: false, reason: 'nothing', kept: messages.length, dropped: 0, missing: 0 }
  const drop = new Set(droppedIds)
  return applyCutWithSet(messages, droppedIds.length, drop)
}

/**
 * The scanning half of applyCut, with a caller-owned id set.
 * @param messages - derived history.
 * @param recorded - how many ids the cut records (for the missing count).
 * @param drop - the same ids as a set, rebuilt only when the selection changes.
 */
function applyCutWithSet<T extends MessageLike>(messages: readonly T[], recorded: number, drop: ReadonlySet<string>): CutApplication<T> {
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
  const missing = Math.max(0, recorded - dropped)
  if (dropped === 0) return { messages, applied: false, reason: 'stale', kept: messages.length, dropped: 0, missing }
  return { messages: kept, applied: true, kept: kept.length, dropped, missing }
}

/** What the installed filter has done so far. */
export interface CutFilterStats {
  /** Derivations that actually removed at least one message. */
  applications: number
  lastKept: number
  lastDropped: number
  /** Recorded ids absent from the most recent derivation. */
  lastMissing: number
  /** Derivations where none of the recorded ids was on the wire. */
  staleReads: number
  /** Derivations where some, but not all, recorded ids were on the wire. */
  partialStaleReads: number
}

/** State of the filter installed on one Session. */
export interface CutFilterState {
  readonly afterMessageId: string
  /** Frozen copy of the ids the filter drops. */
  readonly droppedIds: readonly string[]
  readonly stats: CutFilterStats
}

interface MutableState {
  afterMessageId: string
  droppedIds: readonly string[]
  drop: ReadonlySet<string>
  stats: CutFilterStats
}

interface Installed {
  readonly state: MutableState
  readonly original: () => readonly unknown[]
  readonly patched: () => readonly unknown[]
  readonly ref: WeakRef<object>
  readonly dispose: () => boolean
}

/** The owner of every request filter this plugin installs. */
export interface CutFilterRegistry {
  /** Install on one Session, or move an existing installation to a new selection. */
  install(session: object, selection: CutSelection): CutFilterState
  /** The state of one Session's filter, when installed. */
  get(session: object): CutFilterState | undefined
  /** Restore one Session's own method; false when nothing was installed. */
  remove(session: object): boolean
  /** Restore every live Session; returns how many wrappers were removed. */
  disposeAll(): number
  /** How many live targets still carry a wrapper (dead refs are pruned). */
  liveCount(): number
}

function blankStats(): CutFilterStats {
  return { applications: 0, lastKept: 0, lastDropped: 0, lastMissing: 0, staleReads: 0, partialStaleReads: 0 }
}

/**
 * Create one independent registry. Each plugin instance owns exactly one.
 * @returns the registry.
 */
export function createFilterRegistry(): CutFilterRegistry {
  const installed = new WeakMap<object, Installed>()
  const targets = new Set<WeakRef<object>>()

  const select = (state: MutableState, selection: CutSelection): void => {
    const ids = Object.freeze([...selection.droppedIds])
    state.afterMessageId = selection.afterMessageId
    state.droppedIds = ids
    state.drop = new Set(ids)
  }

  return {
    install(session: object, selection: CutSelection): CutFilterState {
      const target = session as { deriveMessages?: () => readonly unknown[] }
      if (typeof target.deriveMessages !== 'function') {
        throw new Error('this Session exposes no deriveMessages(); the cut filter cannot be installed.')
      }
      const existing = installed.get(session)
      if (existing !== undefined) {
        // Moving the selection never adds a second wrapper.
        select(existing.state, selection)
        return existing.state
      }
      // Keep the exact method object so dispose restores the Session, not a wrapper.
      const original = target.deriveMessages as (this: object) => readonly unknown[]
      const hadOwnMethod = Object.prototype.hasOwnProperty.call(session, 'deriveMessages')
      const state: MutableState = { afterMessageId: '', droppedIds: Object.freeze([]), drop: new Set<string>(), stats: blankStats() }
      select(state, selection)
      const patched = (): readonly unknown[] => {
        const all = original.call(session)
        if (!Array.isArray(all)) {
          // Fail closed: an unfiltered history must never reach the provider silently.
          throw new Error('Session.deriveMessages() returned a non-array value; the cut filter refuses to pass an unfiltered history to the provider.')
        }
        const result = applyCutWithSet(all as readonly MessageLike[], state.droppedIds.length, state.drop)
        state.stats.lastKept = result.kept
        state.stats.lastDropped = result.dropped
        state.stats.lastMissing = result.missing
        if (result.applied) {
          state.stats.applications += 1
          if (result.missing > 0) state.stats.partialStaleReads += 1
        } else if (result.reason === 'stale') {
          state.stats.staleReads += 1
        }
        return result.messages as readonly unknown[]
      }
      target.deriveMessages = patched
      const ref = new WeakRef(session)
      const dispose = (): boolean => {
        // Only restore our own wrapper: a later plugin edit must survive.
        if (target.deriveMessages === patched) {
          if (hadOwnMethod) target.deriveMessages = original
          // A prototype method is never shadowed for longer than the filter lives.
          else delete (target as { deriveMessages?: unknown }).deriveMessages
        }
        installed.delete(session)
        targets.delete(ref)
        return true
      }
      installed.set(session, { state, original, patched, ref, dispose })
      targets.add(ref)
      return state
    },
    get(session: object): CutFilterState | undefined {
      return installed.get(session)?.state
    },
    remove(session: object): boolean {
      const entry = installed.get(session)
      if (entry === undefined) return false
      return entry.dispose()
    },
    disposeAll(): number {
      let removed = 0
      for (const ref of [...targets]) {
        const target = ref.deref()
        targets.delete(ref)
        if (target === undefined) continue
        const entry = installed.get(target)
        if (entry === undefined) continue
        if (entry.dispose()) removed += 1
      }
      return removed
    },
    liveCount(): number {
      let live = 0
      for (const ref of [...targets]) {
        if (ref.deref() === undefined) targets.delete(ref)
        else live += 1
      }
      return live
    },
  }
}

/** The registry behind the module-level helpers, and the default owner. */
export const defaultFilterRegistry = createFilterRegistry()

/**
 * Install (or retarget) the cut filter on one live Session, in the default registry.
 * @param session - object whose `deriveMessages` the agent loop calls.
 * @param selection - boundary id plus the ids to drop.
 * @returns the mutable state, whose stats the receipt reads.
 */
export function installCutFilter(session: object, selection: CutSelection): CutFilterState {
  return defaultFilterRegistry.install(session, selection)
}

/** The filter state of one Session, when a filter is installed. */
export function cutFilterState(session: object): CutFilterState | undefined {
  return defaultFilterRegistry.get(session)
}

/**
 * Remove the filter, restoring the Session's own method.
 * @param session - object the filter was installed on.
 * @returns whether a filter was installed.
 */
export function removeCutFilter(session: object): boolean {
  return defaultFilterRegistry.remove(session)
}

/**
 * Restore every Session the default registry patched, e.g. on plugin unload.
 * @returns how many wrappers were removed.
 */
export function disposeAllCutFilters(): number {
  return defaultFilterRegistry.disposeAll()
}

