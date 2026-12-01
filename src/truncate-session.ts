/**
 * Truncate the model-visible Session surface after one completed Assistant turn.
 *
 * The Session log remains append-only. A single empty system/message replaces
 * the current surface suffix, leaving the selected turn and its prefix in place.
 * The visible transcript is therefore retained; only subsequent model requests
 * omit the replaced suffix.
 *
 * Everything here is bounded: a cut walks replacement lineage, so an unbounded
 * chain, a huge surface, or a pathological log could stall the host. Limits are
 * injectable so tests can prove each refusal without building a huge log.
 */
import { createHash, randomUUID } from 'node:crypto'
import { assessSpineBoundary, findSpineCheckpoints } from './adapters/spine-readonly.ts'
import { measureContent, surfaceRevision } from './surface.ts'
import type { CutSession } from './surface.ts'

interface LogRecord {
  readonly seq: number
  readonly type: string
  readonly data?: unknown
}

interface RuntimeEvent extends LogRecord {
  readonly surfaceOp?: unknown
  readonly sourceEventSeqs?: unknown
}

/** Resource bounds for one cut; every field is injectable for tests. */
export interface CutLimits {
  /** Maximum replacement-lineage recursion depth. */
  readonly maxLineageDepth: number
  /** Maximum current surface nodes walked. */
  readonly maxSurfaceNodes: number
  /** Wall-clock budget for the whole decision, in milliseconds. */
  readonly maxElapsedMs: number
}

/** Shipped defaults: generous for a long session, small against a pathological one. */
export const DEFAULT_CUT_LIMITS: CutLimits = { maxLineageDepth: 32, maxSurfaceNodes: 20000, maxElapsedMs: 750 }

/** What a pre-write planner may read: sizes, boundary and the surface revision. */
export interface CutPlanFacts {
  readonly turn: number
  readonly boundarySeq: number
  readonly keptNodes: number
  readonly keptChars: number
  readonly removedNodes: number
  readonly removedMessages: number
  readonly removedChars: number
  readonly revision: string
}

/** A planner's verdict; `apply` is the only value that lets the write proceed. */
export interface CutPlanDecision {
  readonly decision: 'apply' | 'defer' | 'refuse'
  readonly reason: string
}

export type CutPlanHook = (facts: CutPlanFacts) => CutPlanDecision | undefined

/** Bounds plus the optional pre-write planner (docs/10, P3). */
export type CutOverrides = Partial<CutLimits> & { readonly plan?: CutPlanHook }

export interface TruncateContextResult {
  readonly truncated: boolean
  readonly turn: number
  readonly boundarySeq: number
  readonly removedNodes: number
  readonly removedMessages: number
  readonly removedChars: number
  readonly replacementSeq?: number
  /** Stable receipt for this boundary: same inputs, same id. */
  readonly operationId: string
  /** True when an earlier cut already ends the surface at this boundary. */
  readonly alreadyCut: boolean
  /** True when a planner deferred or refused the cut before any write. */
  readonly deferred?: boolean
  /** The planner's verdict, when one was supplied. */
  readonly decision?: 'apply' | 'defer' | 'refuse'
  readonly decisionReason?: string
  /** Code points and surface nodes kept on the model-visible surface. */
  readonly keptChars?: number
  readonly keptNodes?: number
}

/** Stable operation receipt, so a repeated click maps to one auditable id. */
function operationId(parts: readonly (string | number)[]): string {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(String(part)).update('\u0000')
  return hash.digest('hex').slice(0, 16)
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Thrown when a bound is exhausted; the message names the bound for the report. */
class CutLimitError extends Error {}

/** Enforce the wall-clock budget between expensive steps. */
function checkDeadline(deadline: number, maxElapsedMs: number): void {
  if (Date.now() >= deadline) {
    throw new CutLimitError('the cut exceeded its time budget (' + maxElapsedMs + ' ms) before writing anything.')
  }
}

/**
 * Resolve the original log positions represented by one current surface node.
 * Replacement lineage is followed recursively because replacement event seqs
 * are appended to the log while their surface positions remain earlier.
 */
function sourceRoots(
  session: CutSession,
  seq: number,
  memo: Map<number, readonly number[]>,
  visiting: Set<number>,
  depth: number,
  limits: CutLimits,
  deadline: number,
): readonly number[] {
  const cached = memo.get(seq)
  if (cached !== undefined) return cached
  if (depth > limits.maxLineageDepth) {
    throw new CutLimitError(
      'surface replacement lineage depth exceeds ' + limits.maxLineageDepth + ' (node ' + seq + '); refusing to walk it.',
    )
  }
  checkDeadline(deadline, limits.maxElapsedMs)
  if (visiting.has(seq)) throw new Error('surface replacement lineage contains a cycle.')
  const event = session.eventAt(seq) as RuntimeEvent | undefined
  if (event === undefined) throw new Error(`surface node ${seq} is missing from the Session log.`)

  const operation = event.surfaceOp
  if (operation === undefined || operation === 'append') {
    const roots = [seq]
    memo.set(seq, roots)
    return roots
  }
  const replace = record(operation)
  if (replace?.op !== 'replace') {
    throw new Error(`surface node ${seq} has an unrecognized replacement operation.`)
  }
  const sources = event.sourceEventSeqs
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new Error(`surface replacement ${seq} has no source-event lineage.`)
  }

  visiting.add(seq)
  const roots = new Set<number>()
  try {
    for (const source of sources) {
      if (typeof source !== 'number' || !Number.isSafeInteger(source) || source < 0 || source >= seq) {
        throw new Error(`surface replacement ${seq} has an invalid source seq.`)
      }
      for (const root of sourceRoots(session, source, memo, visiting, depth + 1, limits, deadline)) roots.add(root)
    }
  } finally {
    visiting.delete(seq)
  }
  if (roots.size === 0) throw new Error(`surface replacement ${seq} has an empty source lineage.`)
  const result = [...roots]
  memo.set(seq, result)
  return result
}

/** Whether a suffix node is the empty tombstone an earlier cut wrote. */
function isCutTombstone(session: CutSession, seq: number): boolean {
  const event = session.eventAt(seq) as RuntimeEvent | undefined
  if (event === undefined) return false
  if (event.type !== 'system/message' && event.type !== 'developer/message') return false
  if (record(event.surfaceOp)?.op !== 'replace') return false
  const message = session.deriveEventMessage(event)
  return message === null || message === undefined || (Array.isArray(message.content) && message.content.length === 0)
}

/** Where a surface replacement may legally be written: an open turn and step. */
type WriteBracket =
  | { readonly kind: 'open'; readonly turn: number; readonly step: number }
  | { readonly kind: 'opened'; readonly turn: number; readonly step: number }
  | { readonly kind: 'closed' }

/**
 * Find the bracket a replacement can be written into.
 *
 * Replays turn/step boundaries: an open turn plus open step is reused (a resumed
 * unfinished tail), nothing open means a maintenance turn can be opened, and an
 * open turn without a step has nowhere legal for a `system/message`.
 * @param session - session whose log is replayed; never mutated.
 */
function resolveBracket(session: CutSession): WriteBracket {
  let turn: number | null = null
  let step: number | null = null
  let lastTurn = 0
  for (const event of session.log) {
    const data = record(event.data)
    if (event.type === 'turn/start') {
      step = null
      turn = typeof data?.turn === 'number' && Number.isSafeInteger(data.turn) ? data.turn : null
      if (turn !== null && turn > lastTurn) lastTurn = turn
    } else if (event.type === 'turn/end') {
      const closed = typeof data?.turn === 'number' && Number.isSafeInteger(data.turn) ? data.turn : null
      if (closed !== null && closed > lastTurn) lastTurn = closed
      turn = null
      step = null
    } else if (event.type === 'step/start') {
      step = typeof data?.step === 'number' && Number.isSafeInteger(data.step) ? data.step : null
    } else if (event.type === 'step/end') {
      step = null
    }
  }
  if (turn !== null && step !== null) return { kind: 'open', turn, step }
  if (turn !== null) return { kind: 'closed' }
  return { kind: 'opened', turn: lastTurn + 1, step: 1 }
}
/**
 * Cut the current surface after the completed turn containing messageId.
 *
 * Any replacement that mixes source nodes from both sides of the requested
 * boundary is refused: the aggregate cannot be split without inventing content.
 * @param session - current Session (read + one append).
 * @param messageId - id of the completed Assistant message that ends the kept prefix.
 * @param overrides - bounded-resource overrides for tests.
 */
export function truncateContextAfterMessage(
  session: CutSession,
  messageId: string,
  overrides: CutOverrides = {},
): TruncateContextResult {
  const { plan, ...limitOverrides } = overrides
  const limits: CutLimits = { ...DEFAULT_CUT_LIMITS, ...limitOverrides }
  const deadline = Date.now() + limits.maxElapsedMs
  if (typeof messageId !== 'string' || messageId.trim() === '') {
    throw new Error('a completed Assistant message id is required.')
  }
  if (session.surface.nodes.length > limits.maxSurfaceNodes) {
    throw new CutLimitError(
      'too many surface nodes (' + session.surface.nodes.length + ' > ' + limits.maxSurfaceNodes + '); refusing to walk the lineage.',
    )
  }

  const matches = session.log.filter((event) => {
    if (event.type !== 'assistant/message') return false
    const data = record(event.data)
    const message = record(data?.message)
    return message?.id === messageId
  })
  if (matches.length !== 1) {
    throw new Error(matches.length === 0
      ? 'the selected Assistant message is not present in this Session.'
      : 'the selected Assistant message id is ambiguous in this Session.')
  }

  const assistant = matches[0] as LogRecord
  const assistantData = record(assistant.data)
  const turn = assistantData?.turn
  const step = assistantData?.step
  if (typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 0
    || typeof step !== 'number' || !Number.isSafeInteger(step) || step < 0) {
    throw new Error('the selected Assistant message has invalid turn metadata.')
  }

  const turnEnd = session.log.find((event) => {
    if (event.type !== 'turn/end' || event.seq <= assistant.seq) return false
    return record(event.data)?.turn === turn
  })
  if (turnEnd === undefined) {
    throw new Error('the selected Assistant turn has no completed turn/end event.')
  }

  // Live Compact checkpoints are protected: a card from a later turn would be
  // stranded on the removed side, and a boundary inside an opaque span cannot be
  // split. Both are refused here, before anything is written (docs/10, P2).
  const spineBlock = assessSpineBoundary(findSpineCheckpoints(session.log), { turn, boundarySeq: turnEnd.seq })
  if (spineBlock !== undefined) throw new Error(spineBlock)

  const nodes = [...session.surface.nodes]
  const memo = new Map<number, readonly number[]>()
  let suffixStart = -1
  let suffixStarted = false
  let selectedMessageIsRepresented = false

  for (let index = 0; index < nodes.length; index++) {
    checkDeadline(deadline, limits.maxElapsedMs)
    const roots = sourceRoots(session, nodes[index], memo, new Set(), 0, limits, deadline)
    if (roots.includes(assistant.seq)) selectedMessageIsRepresented = true
    const hasPrefixSource = roots.some((source) => source <= turnEnd.seq)
    const hasSuffixSource = roots.some((source) => source > turnEnd.seq)
    if (hasPrefixSource && hasSuffixSource) {
      throw new Error(
        'a compacted surface node crosses the selected turn boundary; refusing to split it and risk removing retained context.',
      )
    }
    if (!hasPrefixSource && !hasSuffixSource) {
      throw new Error(`surface node ${nodes[index]} cannot be placed relative to the selected turn.`)
    }
    if (hasSuffixSource) {
      if (!suffixStarted) suffixStart = index
      suffixStarted = true
    } else if (suffixStarted) {
      throw new Error(
        'the current surface is not a contiguous prefix followed by a suffix at this turn boundary; nothing was changed.',
      )
    }
  }

  if (!selectedMessageIsRepresented) {
    throw new Error('the selected Assistant message is no longer represented on the current model-visible surface; refusing to truncate a context that cannot preserve it.')
  }

  const boundaryReceipt = [messageId, turnEnd.seq, assistant.seq, nodes.length]

  if (suffixStart < 0) {
    return {
      truncated: false, turn, boundarySeq: turnEnd.seq,
      removedNodes: 0, removedMessages: 0, removedChars: 0,
      operationId: operationId(['end', ...boundaryReceipt]), alreadyCut: false,
    }
  }

  const suffix = nodes.slice(suffixStart)
  const tombstones = suffix.filter((seq) => isCutTombstone(session, seq))
  if (tombstones.length === suffix.length) {
    // A previous cut already replaced this whole suffix: report the existing
    // receipt instead of appending a second, semantically identical replacement.
    return {
      truncated: false, turn, boundarySeq: turnEnd.seq,
      removedNodes: 0, removedMessages: 0, removedChars: 0,
      replacementSeq: tombstones[0], alreadyCut: true,
      operationId: operationId(['cut', ...boundaryReceipt, tombstones[0]]),
    }
  }

  let removedMessages = 0
  let removedChars = 0
  for (const seq of suffix) {
    checkDeadline(deadline, limits.maxElapsedMs)
    const event = session.eventAt(seq)
    if (event === undefined) throw new Error(`surface node ${seq} is missing from the Session log.`)
    const message = session.deriveEventMessage(event)
    if (message === null || message === undefined) continue
    removedMessages += 1
    if (Array.isArray(message.content)) removedChars += measureContent(message.content)
  }

  // A provider-side history owner (Billion Context native mode) restores an
  // emptied view from its own store (recoverEvictedView in dist/agent/dsh-native.js).
  // Keeping at least one model-visible message keeps the cut inside the accepted
  // "client-side history rewrite" path instead.
  let keptVisible = 0
  let keptChars = 0
  for (const seq of nodes.slice(0, suffixStart)) {
    checkDeadline(deadline, limits.maxElapsedMs)
    const event = session.eventAt(seq)
    if (event === undefined) continue
    const message = session.deriveEventMessage(event)
    if (message === null || message === undefined) continue
    keptVisible += 1
    if (Array.isArray(message.content)) keptChars += measureContent(message.content)
  }
  if (keptVisible === 0) {
    throw new Error(
      'truncating would leave no model-visible message in this Session; refusing so a provider-side history owner cannot restore the removed suffix.',
    )
  }

  if (removedMessages === 0) {
    return {
      truncated: false, turn, boundarySeq: turnEnd.seq,
      removedNodes: 0, removedMessages: 0, removedChars: 0,
      operationId: operationId(['empty', ...boundaryReceipt]), alreadyCut: false,
    }
  }

  // A planner runs before the first append and can defer or refuse the cut; the
  // click stays bound to the revision it was made on (docs/10, P3 item 3).
  const revisionBefore = surfaceRevision(session)
  if (plan !== undefined) {
    const decision = plan({
      turn,
      boundarySeq: turnEnd.seq,
      keptNodes: suffixStart,
      keptChars,
      removedNodes: suffix.length,
      removedMessages,
      removedChars,
      revision: revisionBefore,
    })
    if (decision !== undefined && decision.decision !== 'apply') {
      return {
        truncated: false, turn, boundarySeq: turnEnd.seq,
        removedNodes: 0, removedMessages: 0, removedChars: 0,
        keptChars, keptNodes: suffixStart,
        deferred: true, decision: decision.decision, decisionReason: decision.reason,
        operationId: operationId(['plan', ...boundaryReceipt, revisionBefore]),
        alreadyCut: false,
      }
    }
  }

  // A native `system/message` replacement is only legal inside an OPEN turn and
  // step (dsh-session-format-v3-to-v4/src/relationships.ts:87). Writing it while
  // idle - between turns - corrupts the stored log: the runtime accepts the
  // append, then every later start fails with
  //   SessionFormatError: system/message does not match an open turn and step
  // so the tombstone is written inside a bracket: the open one when a resumed
  // tail left it open, otherwise a maintenance turn opened and closed here.
  const bracket = resolveBracket(session)
  if (bracket.kind === 'closed') {
    throw new Error('a turn is open without an open step; refusing to write a surface replacement into it.')
  }
  if (bracket.kind === 'opened') {
    session.append('turn/start', { turn: bracket.turn })
    session.append('step/start', { turn: bracket.turn, step: bracket.step })
  }
  const replacement = session.append('system/message', {
    turn: bracket.turn,
    step: bracket.step,
    message: {
      id: randomUUID(),
      role: 'system',
      content: [],
      source: { kind: 'system-prompt' },
    },
  }, {
    surfaceOp: {
      op: 'replace',
      startSeq: suffix[0],
      endSeq: suffix[suffix.length - 1],
    },
    sourceEventSeqs: suffix,
  })
  if (bracket.kind === 'opened') {
    session.append('step/end', { turn: bracket.turn, step: bracket.step })
    session.append('turn/end', { turn: bracket.turn, reason: { kind: 'completed' } })
  }

  return {
    truncated: true,
    turn,
    boundarySeq: turnEnd.seq,
    removedNodes: suffix.length,
    removedMessages,
    removedChars,
    replacementSeq: replacement.seq,
    keptChars,
    keptNodes: suffixStart,
    alreadyCut: false,
    operationId: operationId(['cut', ...boundaryReceipt, replacement.seq, revisionBefore]),
  }
}
