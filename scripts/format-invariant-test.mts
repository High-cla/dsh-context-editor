#!/usr/bin/env node
// Why the cut cannot be written into the log — the three format facts, executed.
//
// 1. A surface replacement outside an open turn+step is rejected on reload.
// 2. A turn number this plugin invents is later reused by the runtime (the loop
//    numbers turns from its own counter, dsh-agent-loop/lib/index.js:742), and a
//    repeated turn/start is rejected on reload.
// 3. The only surface type that needs no turn and no step is user/message, and it
//    projects a message even when empty (dsh-session/lib/index.js:222) — so it would
//    reach the provider, unlike an empty system/message (which projects null).
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const INSTALL = process.env.DSH_INSTALL ?? 'C:/Users/11/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'
const fmt = await import(pathToFileURL(join(INSTALL, 'dsh-session-format-v3-to-v4', 'lib', 'index.js')).href)
const session = await import(pathToFileURL(join(INSTALL, 'dsh-session', 'lib', 'index.js')).href)
const KNOWN = session.KNOWN_SESSION_EVENT_TYPES

const header = { version: 4, id: 'session-format-invariant', createdAt: 1796000000000, cwd: 'C:/tmp', isSeeded: false, delegationDepth: 0 }
const systemMessage = (turn, step, seq) => ({
  seq, type: 'system/message',
  data: { turn, step, message: { id: 'system-' + seq, role: 'system', content: [{ type: 'text', text: 'prompt' }], source: { kind: 'system-prompt' } } },
  surfaceOp: 'append',
})
const userMessage = (seq, id, text) => ({
  seq, type: 'user/message',
  data: { content: text === '' ? [] : [{ type: 'text', text }], source: { kind: 'user', rpcId: 'rpc-' + seq }, role: 'user', id },
  surfaceOp: 'append',
})
// Real assistant messages carry a replayState blob; the invariants below need none.

function validate(events) {
  try {
    fmt.assertReleasedV4Relationships({ header, inheritedEventCount: 0, events }, KNOWN)
    return 'OK'
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

// A legal two-turn baseline.
const baseline = [
  { seq: 0, type: 'turn/start', data: { turn: 1 } },
  { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
  systemMessage(1, 1, 2),
  userMessage(3, 'user-1', 'first question'),
  userMessage(4, 'user-1b', 'first follow-up'),
  { seq: 5, type: 'step/end', data: { turn: 1, step: 1 } },
  { seq: 6, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  { seq: 7, type: 'turn/start', data: { turn: 2 } },
  { seq: 8, type: 'step/start', data: { turn: 2, step: 1 } },
  userMessage(9, 'user-2', 'second question'),
  userMessage(10, 'user-2b', 'second follow-up'),
  { seq: 11, type: 'step/end', data: { turn: 2, step: 1 } },
  { seq: 12, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
]
assert.equal(validate(baseline), 'OK', 'the baseline log must be legal')

// Fact 1: a tombstone appended after turn/end has no open turn or step.
const outside = [
  ...baseline,
  {
    seq: 13, type: 'system/message',
    data: { turn: 2, step: 1, message: { id: 'tombstone', role: 'system', content: [], source: { kind: 'system-prompt' } } },
    surfaceOp: { op: 'replace', startSeq: 9, endSeq: 10 },
    sourceEventSeqs: [9, 10],
  },
]
assert.match(validate(outside), /system\/message does not match an open turn and step/)

// Fact 2: the synthetic bracket opens turn 3; the runtime's own next turn is 3 again.
const synthetic = [
  ...baseline,
  { seq: 13, type: 'turn/start', data: { turn: 3 } },
  { seq: 14, type: 'step/start', data: { turn: 3, step: 1 } },
  {
    seq: 15, type: 'system/message',
    data: { turn: 3, step: 1, message: { id: 'tombstone', role: 'system', content: [], source: { kind: 'system-prompt' } } },
    surfaceOp: { op: 'replace', startSeq: 9, endSeq: 10 },
    sourceEventSeqs: [9, 10],
  },
  { seq: 16, type: 'step/end', data: { turn: 3, step: 1 } },
  { seq: 17, type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } },
  // What the agent loop writes next, from its own counter (phase.turn + 1).
  { seq: 18, type: 'turn/start', data: { turn: 3 } },
]
assert.match(validate(synthetic), /turn\/start does not open the expected turn/)

// Fact 3a: an empty system/message projects nothing, which is why the tombstone was a system message.
const emptySystem = { seq: 99, type: 'system/message', data: { turn: 1, step: 1, message: { id: 'x', role: 'system', content: [] } } }
assert.equal(session.deriveEventMessage(emptySystem), null)

// Fact 3b: a user/message needs no turn and no step, but always projects a message — even empty.
const emptyUser = { seq: 98, type: 'user/message', data: { content: [], source: { kind: 'user' }, role: 'user', id: 'y' } }
assert.notEqual(session.deriveEventMessage(emptyUser), null)

console.log('FORMAT INVARIANTS OK')
