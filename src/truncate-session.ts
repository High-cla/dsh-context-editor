/**
 * Truncate the model-visible Session surface after one completed Assistant turn.
 *
 * The Session log remains append-only. A single empty system/message replaces
 * the current surface suffix, leaving the selected turn and its prefix in place.
 * The visible transcript is therefore retained; only subsequent model requests
 * omit the replaced suffix.
 */
import { randomUUID } from 'node:crypto'
import { measureContent } from './truncate.ts'
import type { PrunableSession } from './session-view.ts'

interface LogRecord {
  readonly seq: number
  readonly type: string
  readonly data?: unknown
}

interface RuntimeEvent extends LogRecord {
  readonly surfaceOp?: unknown
  readonly sourceEventSeqs?: unknown
}

export interface TruncateContextResult {
  readonly truncated: boolean
  readonly turn: number
  readonly boundarySeq: number
  readonly removedNodes: number
  readonly removedMessages: number
  readonly removedChars: number
  readonly replacementSeq?: number
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * Resolve the original log positions represented by one current surface node.
 * Replacement lineage is followed recursively because replacement event seqs
 * are appended to the log while their surface positions remain earlier.
 */
function sourceRoots(
  session: PrunableSession,
  seq: number,
  memo: Map<number, readonly number[]>,
  visiting: Set<number>,
): readonly number[] {
  const cached = memo.get(seq)
  if (cached !== undefined) return cached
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
      for (const root of sourceRoots(session, source, memo, visiting)) roots.add(root)
    }
  } finally {
    visiting.delete(seq)
  }
  if (roots.size === 0) throw new Error(`surface replacement ${seq} has an empty source lineage.`)
  const result = [...roots]
  memo.set(seq, result)
  return result
}

/**
 * Cut the current surface after the completed turn containing messageId.
 *
 * Any replacement that mixes source nodes from both sides of the requested
 * boundary is refused: the aggregate cannot be split without inventing content.
 */
export function truncateContextAfterMessage(
  session: PrunableSession,
  messageId: string,
): TruncateContextResult {
  if (typeof messageId !== 'string' || messageId.trim() === '') {
    throw new Error('a completed Assistant message id is required.')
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

  const nodes = [...session.surface.nodes]
  const memo = new Map<number, readonly number[]>()
  let suffixStart = -1
  let suffixStarted = false
  let selectedMessageIsRepresented = false

  for (let index = 0; index < nodes.length; index++) {
    const roots = sourceRoots(session, nodes[index], memo, new Set())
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

  if (suffixStart < 0) {
    return {
      truncated: false, turn, boundarySeq: turnEnd.seq,
      removedNodes: 0, removedMessages: 0, removedChars: 0,
    }
  }

  const suffix = nodes.slice(suffixStart)
  let removedMessages = 0
  let removedChars = 0
  for (const seq of suffix) {
    const event = session.eventAt(seq)
    if (event === undefined) throw new Error(`surface node ${seq} is missing from the Session log.`)
    const message = session.deriveEventMessage(event)
    if (message === null || message === undefined) continue
    removedMessages += 1
    if (Array.isArray(message.content)) removedChars += measureContent(message.content)
  }

  // Replacing the suffix with an empty system node is a legal native surface
  // replacement. Empty system messages project to no provider message.
  if (removedMessages === 0) {
    return {
      truncated: false, turn, boundarySeq: turnEnd.seq,
      removedNodes: 0, removedMessages: 0, removedChars: 0,
    }
  }

  const replacement = session.append('system/message', {
    turn,
    step,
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

  return {
    truncated: true,
    turn,
    boundarySeq: turnEnd.seq,
    removedNodes: suffix.length,
    removedMessages,
    removedChars,
    replacementSeq: replacement.seq,
  }
}
