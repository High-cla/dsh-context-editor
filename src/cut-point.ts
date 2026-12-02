/**
 * Pure cut-point selection: from a derived history and a boundary id to the exact ids
 * that later requests must omit.
 *
 * Kept out of the command handler so the decision table is testable without a host:
 * every refusal here is a named case, and none of them writes anything
 * (docs/12-follow-up-development-roadmap.md, P2-B).
 */
import type { CutPoint } from './cut-store.ts'
import type { MessageLike } from './cut-filter.ts'

/** The Session slice a cut reads; every host-shaped value stays `unknown` until guarded. */
export interface CutSurface {
  readonly id?: string
  readonly log: readonly { readonly seq: number; readonly type: string; readonly data?: unknown }[]
  readonly surface: { readonly nodes: readonly number[] }
  readonly header?: { readonly id?: string }
  eventAt(seq: number): unknown
  deriveEventMessage(event: unknown): unknown
  deriveMessages(): readonly unknown[]
}

/** The selection a successful cut records. */
export interface SelectedCut {
  readonly boundaryMessageId: string
  readonly kept: readonly MessageLike[]
  readonly dropped: readonly MessageLike[]
  readonly droppedIds: readonly string[]
  readonly turn?: number
  readonly cut: CutPoint
}

/** Either the selection or the reason it was refused. */
export type CutSelection =
  | { readonly ok: true; readonly selection: SelectedCut }
  | { readonly ok: false; readonly reason: string }

/** Refusal text for a boundary that is not on the wire. */
export function unknownBoundary(boundaryId: string): string {
  return 'no model-visible message with id ' + boundaryId + ' is in this Session; nothing was changed.'
}

/** Refusal text for a boundary that is already the newest message. */
export const BOUNDARY_IS_LAST = 'that message is already the last model-visible message in this Session; nothing was changed.'

/** Refusal text for a suffix message without a stable id. */
export const SUFFIX_HAS_NO_ID = 'a message after the boundary carries no id, so the cut could not be made exact; nothing was changed.'

/** Guard the Session slice the command receives; anything else is refused before a read. */
export function asCutSurface(value: unknown): CutSurface | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const candidate = value as { deriveMessages?: unknown; log?: unknown; surface?: unknown }
  if (typeof candidate.deriveMessages !== 'function') return undefined
  if (!Array.isArray(candidate.log) || candidate.surface === null || typeof candidate.surface !== 'object') return undefined
  return value as CutSurface
}

/** Guard one derived message. */
export function asMessage(value: unknown): MessageLike | undefined {
  return value !== null && typeof value === 'object' ? value as MessageLike : undefined
}

/** Guard one message id. */
export function messageIdOf(value: unknown): string | undefined {
  const id = asMessage(value)?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * Locate one message in the derived history.
 * @param messages - derived model-visible history, oldest first.
 * @param messageId - the id the user picked.
 * @returns the index, or -1.
 */
export function indexOfMessage(messages: readonly unknown[], messageId: string): number {
  for (let index = 0; index < messages.length; index += 1) {
    if (messageIdOf(messages[index]) === messageId) return index
  }
  return -1
}

/**
 * Read the derived history defensively.
 * @param session - the Session.
 * @returns the messages, or the reason the history is unusable.
 */
export function deriveHistory(session: CutSurface): { readonly ok: true; readonly messages: readonly unknown[] } | { readonly ok: false; readonly reason: string } {
  let derived: unknown
  try {
    derived = session.deriveMessages()
  } catch (error) {
    return { ok: false, reason: 'this Session could not derive its messages: ' + (error instanceof Error ? error.message : String(error)) }
  }
  if (!Array.isArray(derived)) return { ok: false, reason: 'this Session derived a non-array history; refusing to cut it.' }
  return { ok: true, messages: derived }
}

/**
 * Decide the cut for one boundary id.
 * @param session - Session whose turn is recorded on the cut point.
 * @param messages - derived model-visible history.
 * @param boundaryId - the id the user clicked.
 * @param createdAt - ISO timestamp of the click.
 * @returns the selection, or the refusal text.
 */
export function selectCut(session: CutSurface, messages: readonly unknown[], boundaryId: string, createdAt: string): CutSelection {
  const index = indexOfMessage(messages, boundaryId)
  if (index < 0) return { ok: false, reason: unknownBoundary(boundaryId) }
  const kept = messages.slice(0, index + 1)
  const dropped = messages.slice(index + 1)
  if (dropped.length === 0) return { ok: false, reason: BOUNDARY_IS_LAST }
  const droppedIds: string[] = []
  for (const message of dropped) {
    const id = messageIdOf(message)
    if (id === undefined) return { ok: false, reason: SUFFIX_HAS_NO_ID }
    droppedIds.push(id)
  }
  const turn = turnOfMessage(session, boundaryId)
  const cut: CutPoint = {
    afterMessageId: boundaryId,
    droppedIds,
    ...(turn === undefined ? {} : { turn }),
    keptMessages: kept.length,
    droppedMessages: dropped.length,
    createdAt,
  }
  return {
    ok: true,
    selection: {
      boundaryMessageId: boundaryId,
      kept: kept as readonly MessageLike[],
      dropped: dropped as readonly MessageLike[],
      droppedIds,
      ...(turn === undefined ? {} : { turn }),
      cut,
    },
  }
}

/**
 * Turn that owns one model-visible message, when the log still resolves it.
 * Tolerant by design: a projection that throws only costs the turn number in the receipt.
 * @param session - the Session.
 * @param messageId - the boundary message id.
 * @returns the turn number, or undefined.
 */
export function turnOfMessage(session: CutSurface, messageId: string): number | undefined {
  let boundarySeq: number | undefined
  for (const seq of session.surface.nodes) {
    let message: unknown = undefined
    try {
      message = session.deriveEventMessage(session.eventAt(seq))
    } catch {
      message = undefined
    }
    if (messageIdOf(message) === messageId) {
      boundarySeq = seq
      break
    }
  }
  if (boundarySeq === undefined) return undefined
  let turn: number | undefined
  for (const event of session.log) {
    if (event.seq > boundarySeq) break
    const owned = event.type === 'turn/start' && event.data !== null && typeof event.data === 'object'
      ? (event.data as { turn?: unknown }).turn
      : undefined
    if (typeof owned === 'number' && Number.isFinite(owned)) turn = owned
  }
  return turn
}
