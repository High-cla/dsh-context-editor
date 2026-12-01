#!/usr/bin/env node
// Contract of the request-side cut: trim after the boundary, report why not, install/restore.
import assert from 'node:assert/strict'
import { applyCut, cutFilterState, installCutFilter, removeCutFilter } from '../src/cut-filter.ts'

const messages = [
  { id: 'system-1', role: 'system', content: [{ type: 'text', text: 'sys' }] },
  { id: 'user-1', role: 'user', content: [{ type: 'text', text: 'first' }] },
  { id: 'assistant-1', role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
  { id: 'user-2', role: 'user', content: [{ type: 'text', text: 'second' }] },
  { id: 'assistant-2', role: 'assistant', content: [{ type: 'text', text: 'later answer' }] },
]

// 1. The boundary message is kept; everything after it goes.
const trimmed = applyCut(messages, 'assistant-1')
assert.equal(trimmed.applied, true)
assert.deepEqual(trimmed.messages.map((m) => m.id), ['system-1', 'user-1', 'assistant-1'])
assert.equal(trimmed.kept, 3)
assert.equal(trimmed.dropped, 2)

// 2. An absent boundary leaves the list untouched and says why.
const absent = applyCut(messages, 'missing')
assert.equal(absent.applied, false)
assert.equal(absent.reason, 'absent')
assert.equal(absent.messages.length, messages.length)

// 3. A boundary that is already last changes nothing.
const last = applyCut(messages, 'assistant-2')
assert.equal(last.applied, false)
assert.equal(last.reason, 'already')

// 4. Installing the filter rewrites one Session's derivation only.
const session = { id: 'session-a', calls: 0, deriveMessages(): readonly unknown[] { this.calls += 1; return messages } }
const state = installCutFilter(session, 'assistant-1')
assert.equal(session.deriveMessages().length, 3)
assert.equal(session.calls, 1)
assert.equal(state.stats.applications, 1)
assert.equal(state.stats.lastKept, 3)
assert.equal(state.stats.lastDropped, 2)

// 5. Re-installing moves the boundary instead of stacking wrappers.
const again = installCutFilter(session, 'user-1')
assert.equal(again, state)
assert.equal(session.deriveMessages().length, 2)
assert.equal(cutFilterState(session), state)

// 6. A stale boundary (its message gone after compaction) is reported, not thrown.
const stale = installCutFilter(session, 'gone')
assert.equal(session.deriveMessages().length, messages.length)
assert.equal(stale.stats.staleReads, 1)

// 7. Removal restores the Session's own method exactly once.
assert.equal(removeCutFilter(session), true)
assert.equal(removeCutFilter(session), false)
assert.equal(session.deriveMessages().length, messages.length)
assert.equal(cutFilterState(session), undefined)

// 8. A Session without deriveMessages() is refused rather than patched blindly.
assert.throws(() => installCutFilter({}, 'x'), /deriveMessages/)

console.log('CUT FILTER OK')
