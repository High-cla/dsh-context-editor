// Does the cut write a log that DSH can RELOAD?
//
// The live regression on 2026-12-01: a cut appended `system/message` while no turn was open.
// The runtime accepted the append, then every later restart failed with
//   SessionFormatError: system/message does not match an open turn and step
// (dsh-session-format-v3-to-v4/src/relationships.ts:87). The writer therefore has to
// satisfy the *persisted* format, not just the live surface. This check builds a log,
// cuts it, and reloads the result through the installed format validator.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { truncateContextAfterMessage } from '../src/truncate-session.ts'

const INSTALL = process.env.DSH_INSTALL
  ?? 'C:/Users/11/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'
const format = await import(pathToFileURL(INSTALL + '/dsh-session-format-v3-to-v4/lib/index.js').href)
const sessionApi = await import(pathToFileURL(INSTALL + '/dsh-session/lib/index.js').href)

const HEADER = {
  version: 4,
  id: 'session-format-legality-test',
  createdAt: 1,
  cwd: 'C:/tmp/format-legality',
  isSeeded: false,
  delegationDepth: 0,
}

function makeSession() {
  const events = new Map()
  const log = []
  const nodes = []
  let nextSeq = 0
  function record(type, data, options) {
    const seq = nextSeq++
    const event = { seq, type, time: 1000 + seq, data, ...(options ?? {}) }
    events.set(seq, event)
    log.push(event)
    const op = options?.surfaceOp
    if (op === 'append') nodes.push(seq)
    else if (op && op.op === 'replace') {
      const start = nodes.indexOf(op.startSeq)
      const end = nodes.indexOf(op.endSeq)
      assert.ok(start >= 0 && end >= start, 'replacement range must sit in current surface order')
      nodes.splice(start, end - start + 1, seq)
    }
    return seq
  }
  const session = {
    header: HEADER,
    log,
    surface: { nodes },
    eventAt: (seq) => events.get(seq),
    deriveEventMessage: (event) => {
      if (event === undefined) return null
      if (event.type === 'user/message') return event.data
      if (event.type === 'system/message' || event.type === 'developer/message' || event.type === 'assistant/message') {
        const message = event.data?.message
        if (message === undefined) return null
        return Array.isArray(message.content) && message.content.length === 0 ? null : message
      }
      if (event.type === 'tool/result') return event.data?.message ?? null
      return null
    },
    append: (type, data, options) => ({ seq: record(type, data, options) }),
  }
  return { session, push: record, log }
}

/** Reload the log the way DSH does at startup; throws on any format violation. */
function reload(log) {
  const events = log.map((event, index) => ({ ...event, seq: index }))
  format.assertReleasedV4Relationships({ header: HEADER, inheritedEventCount: 0, events }, sessionApi.KNOWN_SESSION_EVENT_TYPES)
}

function text(value) { return [{ type: 'text', text: value }] }
function userMessage(id, body) {
  return { id, role: 'user', content: text(body), source: { kind: 'user' } }
}
function assistantMessage(id, body) {
  return { id, role: 'assistant', content: text(body), source: { kind: 'model', provider: 'p', model: 'm' } }
}
function systemMessage(id, body) {
  return { id, role: 'system', content: text(body), source: { kind: 'system-prompt' } }
}
function requestHeader(reason) {
  return {
    header: { config: { provider: 'p', model: 'm' } },
    reason,
  }
}

// A minimal legal V4 log: one seeded head, one completed turn, then a later turn.
const fixture = makeSession()
const push = fixture.push
push('turn/start', { turn: 1 })
push('step/start', { turn: 1, step: 1 })
// A ``system/message`` is only legal inside an open turn and step, seeded heads included.
push('system/message', { turn: 1, step: 1, message: systemMessage('sys-head', 'you are a test') }, { surfaceOp: 'append' })
push('user/message', userMessage('user-1', 'first prompt'), { surfaceOp: 'append' })
push('request/header', requestHeader('initial'))
push('assistant/message', { turn: 1, step: 1, message: assistantMessage('assistant-1', 'first answer') }, { surfaceOp: 'append' })
push('step/end', { turn: 1, step: 1 })
push('turn/end', { turn: 1, reason: { kind: 'completed' } })
push('turn/start', { turn: 2 })
push('step/start', { turn: 2, step: 1 })
push('user/message', userMessage('user-2', 'later prompt'), { surfaceOp: 'append' })
push('request/header', requestHeader('resume'))
push('assistant/message', { turn: 2, step: 1, message: assistantMessage('assistant-2', 'later answer') }, { surfaceOp: 'append' })
push('step/end', { turn: 2, step: 1 })
push('turn/end', { turn: 2, reason: { kind: 'completed' } })

reload(fixture.log)  // the fixture itself must be legal, or the check proves nothing

const result = truncateContextAfterMessage(fixture.session, 'assistant-1')
assert.equal(result.truncated, true)
assert.equal(result.removedNodes, 2)

// The point of this check: the log DSH will read on the next start is still legal.
reload(fixture.log)
assert.equal(fixture.session.surface.nodes.at(-1), result.replacementSeq)

// Negative control: the failure this check exists for. The same replacement written
// outside any bracket is accepted live and rejected on the next start, which is
// exactly what corrupted session-69a88110-... on 2026-12-01.
const buggy = makeSession()
const buggyPush = buggy.push
buggyPush('turn/start', { turn: 1 })
buggyPush('step/start', { turn: 1, step: 1 })
buggyPush('user/message', userMessage('user-1', 'first prompt'), { surfaceOp: 'append' })
buggyPush('assistant/message', { turn: 1, step: 1, message: assistantMessage('assistant-1', 'first answer') }, { surfaceOp: 'append' })
buggyPush('step/end', { turn: 1, step: 1 })
buggyPush('turn/end', { turn: 1, reason: { kind: 'completed' } })
const suffixSeqs = buggy.session.surface.nodes.slice(-1)
buggyPush('system/message', { turn: 1, step: 1, message: { id: 'tomb', role: 'system', content: [], source: { kind: 'system-prompt' } } }, {
  surfaceOp: { op: 'replace', startSeq: suffixSeqs[0], endSeq: suffixSeqs[0] },
  sourceEventSeqs: suffixSeqs,
})
assert.throws(() => reload(buggy.log), /does not match an open turn and step/)
console.log('SESSION FORMAT LEGALITY OK')
