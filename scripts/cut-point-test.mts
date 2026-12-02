// Cut-point selection: the decision table, with no host Session and no writes.
import assert from 'node:assert/strict'
import {
  asCutSurface,
  deriveHistory,
  indexOfMessage,
  selectCut,
  turnOfMessage,
  BOUNDARY_IS_LAST,
  SUFFIX_HAS_NO_ID,
  unknownBoundary,
} from '../src/cut-point.ts'

/** One message the surface can project. */
function message(id: string | undefined, text = 'text') {
  return { id, role: 'user', content: [{ type: 'text', text }] }
}

/** A fake Session slice: nodes project the given messages, turns come from the log. */
function surface(messages: readonly any[], turns: number[] = [], options: { throwsAt?: number; log?: any[] } = {}) {
  const log = options.log ?? [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    ...turns.map((turn, index) => ({ seq: 10 + index, type: 'turn/start', data: { turn } })),
  ]
  return {
    id: 'session-cut-point',
    log,
    surface: { nodes: messages.map((_, index) => 100 + index) },
    header: { id: 'session-cut-point' },
    eventAt: (seq: number) => ({ seq }),
    deriveEventMessage: (event: any) => {
      const index = event.seq - 100
      if (options.throwsAt === index) throw new Error('projection threw')
      return messages[index]
    },
    deriveMessages: () => messages,
  }
}

// 1. Happy path: exact ids, boundary turn, counts.
{
  const messages = [message('m1'), message('m2'), message('m3'), message('m4')]
  const session = surface(messages, [1, 3])
  const result = selectCut(session, messages, 'm2', '2026-01-01T00:00:00.000Z')
  assert.equal(result.ok, true)
  if (!result.ok) throw new Error('unreachable')
  const { cut, kept, dropped, droppedIds } = result.selection
  assert.equal(kept.length, 2)
  assert.deepEqual(droppedIds, ['m3', 'm4'])
  assert.equal(dropped.length, 2)
  assert.equal(cut.afterMessageId, 'm2')
  assert.equal(cut.keptMessages, 2)
  assert.equal(cut.droppedMessages, 2)
  assert.equal(cut.createdAt, '2026-01-01T00:00:00.000Z')
  // The newest turn/start before the boundary wins (turn 3 opened before the surface nodes).
  assert.equal(cut.turn, 3)
  assert.equal(indexOfMessage(messages, 'm3'), 2)
  assert.equal(indexOfMessage(messages, 'nope'), -1)
}

// 2. The boundary is already the newest message: nothing to cut.
{
  const messages = [message('m1'), message('m2')]
  const result = selectCut(surface(messages), messages, 'm2', 'now')
  assert.equal(result.ok, false)
  if (result.ok) throw new Error('unreachable')
  assert.equal(result.reason, BOUNDARY_IS_LAST)
}

// 3. A boundary that is not on the wire.
{
  const result = selectCut(surface([message('m1')]), [message('m1')], 'ghost', 'now')
  assert.equal(result.ok, false)
  if (result.ok) throw new Error('unreachable')
  assert.equal(result.reason, unknownBoundary('ghost'))
  assert.match(result.reason, /no model-visible message with id ghost/)
}

// 4. A suffix message without an id cannot be cut exactly.
{
  const messages = [message('m1'), message(undefined), message('m3')]
  const result = selectCut(surface(messages), messages, 'm1', 'now')
  assert.equal(result.ok, false)
  if (result.ok) throw new Error('unreachable')
  assert.equal(result.reason, SUFFIX_HAS_NO_ID)
}

// 5. Defensive history reads.
{
  const thrown = surface([], [], {})
  thrown.deriveMessages = () => { throw new Error('boom') }
  const failed = deriveHistory(thrown)
  assert.equal(failed.ok, false)
  if (failed.ok) throw new Error('unreachable')
  assert.match(failed.reason, /could not derive its messages: boom/)
  const nonArray = surface([])
  nonArray.deriveMessages = () => 'not-an-array' as any
  const refused = deriveHistory(nonArray)
  assert.equal(refused.ok, false)
  if (refused.ok) throw new Error('unreachable')
  assert.match(refused.reason, /non-array history/)
}

// 6. The Session guard accepts only the shape the command reads.
{
  assert.equal(asCutSurface(null), undefined)
  assert.equal(asCutSurface({}), undefined)
  assert.equal(asCutSurface({ deriveMessages: () => [] }), undefined)
  assert.equal(asCutSurface({ deriveMessages: () => [], log: [], surface: { nodes: [] } }) !== undefined, true)
}

// 7. Turn resolution is tolerant: a throwing projection costs the turn, not the cut.
{
  const messages = [message('m1'), message('m2')]
  assert.equal(turnOfMessage(surface(messages, [7]), 'm1'), 7)
  const throwingSession = surface(messages, [7], { throwsAt: 0 })
  const result = selectCut(throwingSession, messages, 'm1', 'now')
  assert.equal(result.ok, true)
  if (!result.ok) throw new Error('unreachable')
  assert.equal(result.selection.cut.turn, undefined)
  assert.equal(turnOfMessage(surface(messages, [1]), 'absent'), undefined)
}

console.log('CUT POINT OK')
