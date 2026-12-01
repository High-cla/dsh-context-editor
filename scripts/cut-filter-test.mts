#!/usr/bin/env node
// Contract of the request-side cut: an explicit id set, never a slice.
import assert from 'node:assert/strict'
import { applyCut, cutFilterState, installCutFilter, removeCutFilter } from '../src/cut-filter.ts'

const messages = [
  { id: 'system-1', role: 'system', content: [{ type: 'text', text: 'sys' }] },
  { id: 'user-1', role: 'user', content: [{ type: 'text', text: 'first' }] },
  { id: 'assistant-1', role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
  { id: 'user-2', role: 'user', content: [{ type: 'text', text: 'second' }] },
  { id: 'assistant-2', role: 'assistant', content: [{ type: 'text', text: 'later answer' }] },
]
const cut = { afterMessageId: 'assistant-1', droppedIds: ['user-2', 'assistant-2'] }

// 1. Exactly the recorded ids go; the boundary and its prefix stay.
const trimmed = applyCut(messages, cut.droppedIds)
assert.equal(trimmed.applied, true)
assert.deepEqual(trimmed.messages.map((m) => m.id), ['system-1', 'user-1', 'assistant-1'])
assert.equal(trimmed.kept, 3)
assert.equal(trimmed.dropped, 2)

// 2. THE REGRESSION: a message sent after the click is never dropped.
const later = [...messages.slice(0, 3), messages[3], messages[4], { id: 'user-3', role: 'user', content: [{ type: 'text', text: 'new question' }] }]
const afterCut = applyCut(later, cut.droppedIds)
assert.deepEqual(afterCut.messages.map((m) => m.id), ['system-1', 'user-1', 'assistant-1', 'user-3'])
assert.equal(afterCut.dropped, 2)

// 3. An empty set changes nothing and says so.
const nothing = applyCut(messages, [])
assert.equal(nothing.applied, false)
assert.equal(nothing.reason, 'nothing')

// 4. Ids that left the wire (compaction replaced them) are reported as stale.
const stale = applyCut(messages, ['gone-1', 'gone-2'])
assert.equal(stale.applied, false)
assert.equal(stale.reason, 'stale')
assert.equal(stale.messages.length, messages.length)

// 5. Installing rewrites one Session's derivation only.
const session = { id: 'session-a', calls: 0, deriveMessages(): readonly unknown[] { this.calls += 1; return messages } }
const state = installCutFilter(session, cut)
assert.equal(session.deriveMessages().length, 3)
assert.equal(session.calls, 1)
assert.equal(state.stats.applications, 1)
assert.equal(state.stats.lastKept, 3)
assert.equal(state.stats.lastDropped, 2)

// 6. Retargeting moves the set instead of stacking wrappers.
const again = installCutFilter(session, { afterMessageId: 'user-1', droppedIds: ['user-2'] })
assert.equal(again, state)
assert.equal(session.deriveMessages().length, 4)
assert.equal(cutFilterState(session), state)

// 7. Messages appended after the cut pass through the installed filter untouched.
const growing = [...messages, { id: 'user-9', role: 'user', content: [{ type: 'text', text: 'later still' }] }]
const growingSession = { deriveMessages: () => growing }
installCutFilter(growingSession, cut)
assert.deepEqual((growingSession.deriveMessages() as { id: string }[]).map((m) => m.id), ['system-1', 'user-1', 'assistant-1', 'user-9'])

// 8. Removal restores the Session's own method exactly once.
assert.equal(removeCutFilter(session), true)
assert.equal(removeCutFilter(session), false)
assert.equal(session.deriveMessages().length, messages.length)
assert.equal(cutFilterState(session), undefined)

// 9. A Session without deriveMessages() is refused rather than patched blindly.
assert.throws(() => installCutFilter({}, cut), /deriveMessages/)

// 10. A fold summary that arrives with a fresh id cannot be attributed to the cut:
// it is a new message, so it passes. The filter drops recorded ids, never a range.
const folded = [...messages.slice(0, 3), { id: 'fold-summary-1', role: 'user', content: [{ type: 'text', text: 'summary of earlier turns' }] }]
const withSummary = applyCut(folded, cut.droppedIds)
assert.equal(withSummary.applied, false)
assert.deepEqual(withSummary.messages.map((m) => m.id), ['system-1', 'user-1', 'assistant-1', 'fold-summary-1'])
assert.equal(withSummary.dropped, 0)

console.log('CUT FILTER OK')
