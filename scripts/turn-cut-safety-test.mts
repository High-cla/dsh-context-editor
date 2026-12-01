// P0 safety contract: atomic idle gate, lineage limits and an operation receipt.
import assert from 'node:assert/strict'
import { truncateContextAfterMessage } from '../src/truncate-session.ts'
import { createCutCommand } from '../src/turn-cut-command.ts'
import { pendingInboxCount, runIdleWriteGate } from '../src/turn-cut-gate.ts'
import { manualWriteBlockReason } from '../src/write-guard.ts'

function makeSession() {
  const events = new Map<number, any>()
  const log: any[] = []
  const nodes: number[] = []
  let nextSeq = 1
  const push = (type: string, data: unknown, options: any = {}) => {
    const seq = nextSeq++
    const event = { seq, type, data, ...options }
    events.set(seq, event)
    log.push(event)
    if (options.surfaceOp === 'append') nodes.push(seq)
    else if (options.surfaceOp && options.surfaceOp.op === 'replace') {
      const start = nodes.indexOf(options.surfaceOp.startSeq)
      const end = nodes.indexOf(options.surfaceOp.endSeq)
      assert.ok(start >= 0 && end >= start, 'replacement range must be in surface order')
      nodes.splice(start, end - start + 1, seq)
    }
    return seq
  }
  const session = {
    log,
    surface: { nodes },
    header: { id: 'session-p0' },
    eventAt: (seq: number) => events.get(seq),
    deriveEventMessage: (event: any) => {
      const message = event?.type === 'user/message' ? event.data : event?.data?.message
      if (message === undefined) return null
      if (message.content.length === 0
        && (event.type === 'system/message' || event.type === 'developer/message' || event.type === 'assistant/message')) return null
      return message
    },
    append: (type: string, data: unknown, options?: unknown) => ({ seq: push(type, data, options ?? {}) }),
  }
  return { session, push, nodes }
}

const assistant = (id: string, text: string) => ({
  id, role: 'assistant', content: [{ type: 'text', text }],
  source: { kind: 'model', provider: 'test', model: 'test' },
})
const user = (id: string, text: string) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

// --- 1. lineage depth is bounded -------------------------------------------
{
  const s = makeSession()
  s.push('system/message', { turn: 0, step: 0, message: { id: 'sys', role: 'system', content: [{ type: 'text', text: 's' }], source: { kind: 'system-prompt' } } }, { surfaceOp: 'append' })
  let previous = s.push('user/message', user('u1', 'one'), { surfaceOp: 'append' })
  for (let i = 0; i < 6; i += 1) {
    previous = s.push('user/message', user('u1-' + i, 'rewritten ' + i), {
      surfaceOp: { op: 'replace', startSeq: previous, endSeq: previous },
      sourceEventSeqs: [previous],
    })
  }
  s.push('assistant/message', { turn: 0, step: 0, message: assistant('a1', 'answer'), stream: [] }, { surfaceOp: 'append' })
  s.push('turn/end', { turn: 0, reason: { kind: 'stop' } })
  const before = s.session.log.length
  assert.throws(
    () => truncateContextAfterMessage(s.session as never, 'a1', { maxLineageDepth: 3 }),
    /lineage depth/, 'a deep replacement chain is refused instead of recursing without bound',
  )
  assert.equal(s.session.log.length, before, 'a refused cut writes nothing')
}

// --- 2. surface size is bounded --------------------------------------------
{
  const s = makeSession()
  for (let i = 0; i < 40; i += 1) s.push('user/message', user('n' + i, 'x'), { surfaceOp: 'append' })
  assert.throws(
    () => truncateContextAfterMessage(s.session as never, 'none', { maxSurfaceNodes: 10 }),
    /too many surface nodes/, 'a huge surface is refused before any lineage walk',
  )
}

// --- 3. the time budget is bounded -----------------------------------------
{
  const s = makeSession()
  s.push('system/message', { turn: 0, step: 0, message: { id: 'sys', role: 'system', content: [], source: { kind: 'system-prompt' } } }, { surfaceOp: 'append' })
  s.push('assistant/message', { turn: 0, step: 0, message: assistant('a2', 'answer'), stream: [] }, { surfaceOp: 'append' })
  s.push('turn/end', { turn: 0, reason: { kind: 'stop' } })
  s.push('user/message', user('later', 'later'), { surfaceOp: 'append' })
  assert.throws(
    () => truncateContextAfterMessage(s.session as never, 'a2', { maxElapsedMs: 0 }),
    /time budget/, 'an exhausted time budget fails closed',
  )
}

// --- 4. a successful cut carries a deterministic receipt -------------------
{
  const s = makeSession()
  s.push('system/message', { turn: 0, step: 0, message: { id: 'sys', role: 'system', content: [], source: { kind: 'system-prompt' } } }, { surfaceOp: 'append' })
  s.push('assistant/message', { turn: 0, step: 0, message: assistant('a3', 'answer'), stream: [] }, { surfaceOp: 'append' })
  s.push('turn/end', { turn: 0, reason: { kind: 'stop' } })
  s.push('user/message', user('later2', 'later'), { surfaceOp: 'append' })
  const first = truncateContextAfterMessage(s.session as never, 'a3')
  assert.equal(first.truncated, true)
  assert.match(first.operationId, /^[0-9a-f]{16}$/, 'the receipt is a stable operation id')
  assert.equal(first.alreadyCut, false)
  const second = truncateContextAfterMessage(s.session as never, 'a3')
  assert.equal(second.truncated, false, 'a repeated click does not append a second tombstone')
  assert.equal(second.alreadyCut, true, 'the repeat is reported as an already-cut boundary')
}

// --- 5. the command refuses without an atomic host gate --------------------
const gateSession = (() => {
  const s = makeSession()
  s.push('system/message', { turn: 0, step: 0, message: { id: 'sys', role: 'system', content: [], source: { kind: 'system-prompt' } } }, { surfaceOp: 'append' })
  s.push('assistant/message', { turn: 0, step: 0, message: assistant('a4', 'answer'), stream: [] }, { surfaceOp: 'append' })
  s.push('turn/end', { turn: 0, reason: { kind: 'stop' } })
  s.push('user/message', user('later3', 'later'), { surfaceOp: 'append' })
  return s
})()
const invocation = { agent: { session: gateSession.session }, rawInput: 'truncate-message a4' }

{
  const command = createCutCommand({})
  const result = await command.handler(invocation as never)
  assert.equal(result.kind, 'error')
  assert.match(result.text, /cannot prove/, 'a missing host gate fails closed')
  assert.equal(gateSession.session.log.length, 4, 'no write happens without the gate')
}

{
  const command = createCutCommand({
    runIdleWrite: () => { throw new Error('agent is driving a turn') },
  })
  const result = await command.handler(invocation as never)
  assert.equal(result.kind, 'error')
  assert.match(result.text, /busy|driving/, 'a busy host is refused')
  assert.equal(gateSession.session.log.length, 4, 'a busy refusal writes nothing')
}

{
  const command = createCutCommand({
    runIdleWrite: async (_agent, task) => {
      const controller = new AbortController()
      controller.abort()
      return await task(controller.signal)
    },
  })
  const result = await command.handler(invocation as never)
  assert.equal(result.kind, 'error')
  assert.match(result.text, /cancel/, 'an aborted maintenance task is refused')
  assert.equal(gateSession.session.log.length, 4, 'an aborted write leaves the log untouched')
}

{
  const command = createCutCommand({
    runIdleWrite: async (_agent, task) => await task(new AbortController().signal),
  })
  const result = await command.handler(invocation as never)
  assert.equal(result.kind, 'success', result.text)
  assert.match(result.text, /operation [0-9a-f]{16}/, 'the receipt is printed for audit')
  // The replacement is legal only inside an open turn and step, so a maintenance
  // bracket is opened and closed around it (see scripts/session-format-legality-test.mts).
  assert.equal(gateSession.session.log.length, 9, 'one maintenance bracket plus the replacement is appended through the gate')
}

// --- 6. the gate itself: status, queued input, then the atomic phase ------
{
  let ran = 0
  const task = async () => { ran += 1; return 'done' }
  await assert.rejects(() => runIdleWriteGate({ status: 'running', runMaintenance: task }, task), /not idle/)
  assert.equal(ran, 0, 'a running status never runs the write')
  assert.equal(pendingInboxCount({ status: 'idle', inbox: { nextTurn: [1, 2], nextStep: [3] } }), 3)
  await assert.rejects(
    () => runIdleWriteGate({ status: 'idle', inbox: { nextTurn: [1] }, runMaintenance: async (fn) => await fn(new AbortController().signal) }, task),
    /pending inbox/, 'queued input blocks the cut',
  )
  assert.equal(ran, 0, 'a pending inbox never runs the write')
  await assert.rejects(() => runIdleWriteGate({ status: 'idle' }, task), /no atomic idle gate/)
  const value = await runIdleWriteGate({
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    runMaintenance: async (fn) => await fn(new AbortController().signal),
  }, task)
  assert.equal(value, 'done')
  assert.equal(ran, 1, 'the write runs exactly once inside the claimed phase')
}

// --- 7. write gate: external rewriting refuses; native evidence needs attestation --
{
  const nativeEnv = { BILLION_CONTEXT_NATIVE: 'dsh' }
  const quiet = { log: [] as any[] }
  const biliHistory = { log: [{ seq: 1, type: 'tool/call', data: { toolName: 'acp_status' } }] }
  assert.match(manualWriteBlockReason('unknown', quiet, nativeEnv) ?? '', /native DSH mode/,
    'native mode without attestation is refused')
  assert.equal(manualWriteBlockReason('dsh-surface', quiet, nativeEnv), undefined,
    'an explicit dsh-surface attestation allows the reconcilable native mode')
  assert.match(manualWriteBlockReason('dsh-surface', quiet, { BILLION_CONTEXT_PROXY: 'http://127.0.0.1:8787' }) ?? '', /launcher proxy/,
    'external proxy rewriting outranks every attestation')
  assert.match(manualWriteBlockReason('dsh-surface', quiet, { BILLION_CONTEXT_ATTACH: '127.0.0.1:8788' }) ?? '', /proxy attach/,
    'proxy attach is refused even when attested')
  assert.match(manualWriteBlockReason('dsh-surface', quiet, { BILI_PROVIDER_REWRITES: '1' }) ?? '', /provider URL rewriting/,
    'provider URL rewriting is refused even when attested')
  assert.match(manualWriteBlockReason('unknown', biliHistory, {}) ?? '', /has appeared in this session/,
    'bili tools in history block an unattested write')
  assert.equal(manualWriteBlockReason('dsh-surface', biliHistory, {}), undefined,
    'bili tools in history are reconcilable once attested')
  assert.match(manualWriteBlockReason('billion-context', quiet, {}) ?? '', /configured as the context owner/,
    'declaring bili as the owner keeps writes disabled')
}

// --- 8. a cut that would empty the model-visible context is refused --------
{
  const s = makeSession()
  // Both prefix nodes project to no provider message (empty content), so cutting
  // the suffix would leave the model with nothing — bili restores such a view.
  s.push('system/message', { turn: 0, step: 0, message: { id: 'sys-empty', role: 'system', content: [], source: { kind: 'system-prompt' } } }, { surfaceOp: 'append' })
  s.push('assistant/message', { turn: 0, step: 0, message: { id: 'a6', role: 'assistant', content: [], source: { kind: 'model', provider: 'test', model: 'test' } }, stream: [] }, { surfaceOp: 'append' })
  s.push('turn/end', { turn: 0, reason: { kind: 'stop' } })
  s.push('user/message', user('later6', 'later'), { surfaceOp: 'append' })
  const before = s.session.log.length
  assert.throws(
    () => truncateContextAfterMessage(s.session as never, 'a6'),
    /leave no model-visible message/, 'an emptying cut is refused',
  )
  assert.equal(s.session.log.length, before, 'the emptying refusal writes nothing')
}

console.log('MANUAL TURN TRUNCATION SAFETY OK')
