/**
 * Live Compact (spine) adapter — read-only identification of old checkpoint cards.
 *
 * spine appends `compaction/start` → `compaction/summary` → `user/message` (the card,
 * a surface replacement) → `compaction/end` (dsh-live-compact/index.js:2566-2590).
 * This module only reads those events: it never submits a checkpoint, edits a card
 * or deletes shadow text (docs/10, P2).
 */

export interface LogEvent {
  readonly seq: number
  readonly type: string
  readonly data?: unknown
}

export interface SpineCheckpoint {
  readonly compactionId: string
  /** Turn recorded on compaction/start, when spine named one. */
  readonly turn: number | null
  /** First/last shadowed seq, from the summary's shadowedRange. */
  readonly startSeq: number | null
  readonly endSeq: number | null
  readonly shadowedSeqs: readonly number[]
  readonly tokenCount: number | null
  /** False when compaction/end never arrived (or carried an error). */
  readonly complete: boolean
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function int(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null
}

/** Collect spine checkpoints present in the Session log, in log order. */
export function findSpineCheckpoints(log: readonly LogEvent[]): SpineCheckpoint[] {
  const open = new Map<string, { turn: number | null; startSeq: number | null; endSeq: number | null; shadowedSeqs: number[]; tokenCount: number | null; complete: boolean }>()
  const found: SpineCheckpoint[] = []
  if (!Array.isArray(log)) return found
  for (const event of log) {
    const data = record(event?.data)
    const compactionId = typeof data?.compactionId === 'string' ? data.compactionId : undefined
    if (compactionId === undefined) continue
    if (event.type === 'compaction/start') {
      open.set(compactionId, { turn: int(data?.turn), startSeq: null, endSeq: null, shadowedSeqs: [], tokenCount: null, complete: false })
      continue
    }
    if (event.type === 'compaction/summary') {
      const range = record(data?.shadowedRange)
      const seqs = Array.isArray(data?.shadowedSeqs) ? data.shadowedSeqs.filter((s): s is number => typeof s === 'number') : []
      open.set(compactionId, {
        turn: open.get(compactionId)?.turn ?? null,
        startSeq: int(range?.start),
        endSeq: int(range?.end),
        shadowedSeqs: seqs,
        tokenCount: int(data?.shadowedTokenCount),
        complete: false,
      })
      continue
    }
    if (event.type === 'compaction/end') {
      const entry = open.get(compactionId) ?? { turn: null, startSeq: null, endSeq: null, shadowedSeqs: [], tokenCount: null, complete: false }
      open.delete(compactionId)
      found.push({ compactionId, ...entry, complete: data?.error === undefined })
    }
  }
  // A checkpoint that started (and maybe summarized) but never ended stays opaque.
  for (const [compactionId, entry] of open) found.push({ compactionId, ...entry, complete: false })
  return found
}

/**
 * Fail-closed verdict for a boundary against spine's protected cards.
 * @returns a refusal reason, or undefined when no checkpoint blocks the cut.
 */
export function assessSpineBoundary(
  checkpoints: readonly SpineCheckpoint[],
  boundary: { readonly turn: number; readonly boundarySeq: number },
): string | undefined {
  for (const checkpoint of checkpoints) {
    if (!checkpoint.complete) {
      return 'a Live Compact checkpoint (' + checkpoint.compactionId + ') never finished; its protected span is opaque, so the boundary cannot be proven lossless.'
    }
    if (checkpoint.turn !== null && checkpoint.turn > boundary.turn) {
      return 'a Live Compact checkpoint from turn ' + checkpoint.turn + ' sits after the selected boundary (turn ' + boundary.turn + '); cutting would strand a protected card on the removed side.'
    }
    if (checkpoint.startSeq !== null && checkpoint.endSeq !== null
      && boundary.boundarySeq >= checkpoint.startSeq && boundary.boundarySeq <= checkpoint.endSeq) {
      return 'the selected boundary falls inside an opaque Live Compact checkpoint span (' + checkpoint.startSeq + '–' + checkpoint.endSeq + '); it cannot be split losslessly.'
    }
  }
  return undefined
}