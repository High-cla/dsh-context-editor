import assert from 'node:assert/strict'
import { truncateContextAfterMessage } from '../src/truncate-session.ts'

function makeSession() {
  const events = new Map()
  const log = []
  const nodes = []
  let nextSeq = 1
  const session = {
    log,
    surface: { nodes },
    eventAt: (seq) => events.get(seq),
    deriveEventMessage: (event) => {
      const message = event.type === 'user/message' ? event.data : event.data?.message
      if (message === undefined) return null
      if (message.content.length === 0
        && (event.type === 'system/message' || event.type === 'developer/message' || event.type === 'assistant/message')) {
        return null
      }
      return message
    },
    append(type, data, options = {}) {
      const seq = nextSeq++
      const event = { seq, type, data, ...options }
      events.set(seq, event)
      log.push(event)
      if (options.surfaceOp === 'append') {
        nodes.push(seq)
      } else if (options.surfaceOp && options.surfaceOp.op === 'replace') {
        const start = nodes.indexOf(options.surfaceOp.startSeq)
        const end = nodes.indexOf(options.surfaceOp.endSeq)
        assert.ok(start >= 0 && end >= start, 'replacement range must be in current surface order')
        nodes.splice(start, end - start + 1, seq)
      }
      return { seq }
    },
  }
  return {
    session,
    push(type, data, options) {
      const seq = nextSeq++
      const event = { seq, type, data, ...options }
      events.set(seq, event)
      log.push(event)
      if (options?.surfaceOp === 'append') nodes.push(seq)
      else if (options?.surfaceOp && options.surfaceOp.op === 'replace') {
        const start = nodes.indexOf(options.surfaceOp.startSeq)
        const end = nodes.indexOf(options.surfaceOp.endSeq)
        assert.ok(start >= 0 && end >= start)
        nodes.splice(start, end - start + 1, seq)
      }
      return seq
    },
  }
}

function systemMessage(id, text = 'system') {
  return { id, role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } }
}
function userMessage(id, text) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}
function assistantMessage(id, text) {
  return {
    id, role: 'assistant', content: [{ type: 'text', text }],
    source: { kind: 'model', provider: 'test-provider', model: 'test-model' },
  }
}

// Prefix: system + user + selected Assistant turn. A later operation replaces
// one prefix node; its replacement seq is after the selected turn but its
// surface position and source lineage remain in the retained prefix.
const a = makeSession()
const sys = a.push('system/message', { turn: 0, step: 0, message: systemMessage('sys') }, { surfaceOp: 'append' })
const firstUser = a.push('user/message', userMessage('user-1', 'first prompt'), { surfaceOp: 'append' })
const selectedAssistant = a.push('assistant/message', {
  turn: 0, step: 0, message: assistantMessage('assistant-1', 'first answer'), stream: [],
}, { surfaceOp: 'append' })
const selectedEnd = a.push('turn/end', { turn: 0, reason: { kind: 'stop' } })
const laterUser = a.push('user/message', userMessage('user-2', 'later prompt'), { surfaceOp: 'append' })
const laterAssistant = a.push('assistant/message', {
  turn: 1, step: 0, message: assistantMessage('assistant-2', 'later answer'), stream: [],
}, { surfaceOp: 'append' })
a.push('turn/end', { turn: 1, reason: { kind: 'stop' } })
const rewrittenPrefix = a.push('user/message', userMessage('user-1-rewritten', 'retained rewritten prompt'), {
  surfaceOp: { op: 'replace', startSeq: firstUser, endSeq: firstUser },
  sourceEventSeqs: [firstUser],
})
assert.ok(rewrittenPrefix > selectedEnd)
assert.deepEqual(a.session.surface.nodes, [sys, rewrittenPrefix, selectedAssistant, laterUser, laterAssistant])

const beforeLength = a.session.log.length
const result = truncateContextAfterMessage(a.session, 'assistant-1')
assert.equal(result.truncated, true)
assert.equal(result.turn, 0)
assert.equal(result.boundarySeq, selectedEnd)
assert.equal(result.removedNodes, 2)
assert.equal(result.removedMessages, 2)
assert.equal(result.removedChars, 'later prompt'.length + 'later answer'.length)
// A native system/message replacement is only legal inside an open turn and step, so
// the writer opens a maintenance bracket, writes the tombstone inside it, and closes
// it again (scripts/session-format-legality-test.mts reloads the result to prove it).
assert.equal(a.session.log.length, beforeLength + 5)
const appended = a.session.log.slice(beforeLength)
assert.deepEqual(appended.map((event) => event.type), ['turn/start', 'step/start', 'system/message', 'step/end', 'turn/end'])
assert.equal(appended[0].data.turn, 2)
assert.equal(appended[1].data.step, 1)
const replacement = appended[2]
assert.equal(replacement.data.turn, 2)
assert.equal(replacement.data.step, 1)
assert.deepEqual(replacement.surfaceOp, { op: 'replace', startSeq: laterUser, endSeq: laterAssistant })
assert.deepEqual(replacement.sourceEventSeqs, [laterUser, laterAssistant])
assert.equal(replacement.data.message.role, 'system')
assert.equal(replacement.data.message.content.length, 0)
assert.deepEqual(a.session.surface.nodes, [sys, rewrittenPrefix, selectedAssistant, replacement.seq])

// Repeating the same cut is an idempotent no-op: the empty tombstone is not
// itself a model-visible message and does not generate another replacement.
const repeated = truncateContextAfterMessage(a.session, 'assistant-1')
assert.equal(repeated.truncated, false)
assert.equal(a.session.log.length, beforeLength + 5)

// A compacted node whose sources straddle the selected boundary cannot be
// split safely, so the operation must fail closed and write nothing.
const b = makeSession()
b.push('system/message', { turn: 0, step: 0, message: systemMessage('sys-b') }, { surfaceOp: 'append' })
const prefixAssistant = b.push('assistant/message', {
  turn: 0, step: 0, message: assistantMessage('assistant-b', 'selected'), stream: [],
}, { surfaceOp: 'append' })
const prefixEnd = b.push('turn/end', { turn: 0, reason: { kind: 'stop' } })
const suffixUser = b.push('user/message', userMessage('user-b', 'later'), { surfaceOp: 'append' })
const suffixAssistantSeq = b.push('assistant/message', {
  turn: 1, step: 0, message: assistantMessage('assistant-b2', 'later response'), stream: [],
}, { surfaceOp: 'append' })
b.push('turn/end', { turn: 1, reason: { kind: 'stop' } })
b.push('user/message', userMessage('mixed-summary', 'mixed content'), {
  surfaceOp: { op: 'replace', startSeq: prefixAssistant, endSeq: suffixUser },
  sourceEventSeqs: [prefixAssistant, suffixUser],
})
const bLogLength = b.session.log.length
assert.throws(
  () => truncateContextAfterMessage(b.session, 'assistant-b'),
  /crosses the selected turn boundary/,
)
assert.equal(b.session.log.length, bLogLength)
assert.ok(b.session.surface.nodes.includes(suffixAssistantSeq))
assert.ok(prefixEnd < suffixUser)

// Unknown or non-assistant ids are rejected without touching the log.
assert.throws(() => truncateContextAfterMessage(a.session, 'missing-message'), /not present/)
console.log('MANUAL TURN TRUNCATION CONTRACT OK')
