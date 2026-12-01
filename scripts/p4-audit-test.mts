// P4 audit contract: the receipt names the boundary, the decision and the
// reconciliation state, and never copies the removed message bodies.
import assert from 'node:assert/strict'
import { createCutCommand } from '../src/turn-cut-command.ts'

function makeSession() {
  const events = new Map()
  const log = []
  const nodes = []
  let nextSeq = 1
  const apply = (seq, options) => {
    if (options?.surfaceOp === 'append') return nodes.push(seq)
    if (options?.surfaceOp && options.surfaceOp.op === 'replace') {
      const start = nodes.indexOf(options.surfaceOp.startSeq)
      const end = nodes.indexOf(options.surfaceOp.endSeq)
      assert.ok(start >= 0 && end >= start)
      nodes.splice(start, end - start + 1, seq)
    }
  }
  const session = {
    id: 'session-p4',
    log,
    surface: { nodes },
    eventAt: (seq) => events.get(seq),
    deriveEventMessage: (event) => {
      const message = event.type === 'user/message' ? event.data : event.data?.message
      if (message === undefined) return null
      if (message.content.length === 0
        && (event.type === 'system/message' || event.type === 'developer/message' || event.type === 'assistant/message')) return null
      return message
    },
    append(type, data, options = {}) {
      const seq = nextSeq++
      const event = { seq, type, data, ...options }
      events.set(seq, event)
      log.push(event)
      apply(seq, options)
      return { seq }
    },
  }
  const push = (type, data, options) => {
    const seq = nextSeq++
    const event = { seq, type, data, ...options }
    events.set(seq, event)
    log.push(event)
    apply(seq, options)
    return seq
  }
  return { session, push }
}

const systemMessage = (id, text = 'system') => ({ id, role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } })
const userMessage = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const assistantMessage = (id, text) => ({
  id, role: 'assistant', content: [{ type: 'text', text }],
  source: { kind: 'model', provider: 'test-provider', model: 'test-model' },
})

const PRICES = { inputPerMTok: 1, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1.25 }
const absentProbe = { mode: 'absent', sessionSeen: false, mapping: 'unavailable', sources: [] }

/** A session whose selected turn has a long, uncached suffix after it. */
function bigSuffixSession({ usage = true } = {}) {
  const s = makeSession()
  s.push('system/message', { turn: 0, step: 0, message: systemMessage('sys') }, { surfaceOp: 'append' })
  s.push('user/message', userMessage('user-1', 'first prompt'), { surfaceOp: 'append' })
  s.push('assistant/message', {
    turn: 0, step: 0, message: assistantMessage('assistant-1', 'first answer'), stream: [],
    ...(usage ? { usage: { inputTokens: 500, outputTokens: 20, cacheReadTokens: 400 } } : {}),
  }, { surfaceOp: 'append' })
  s.push('turn/end', { turn: 0, reason: { kind: 'stop' } })
  s.push('user/message', userMessage('user-2', 'later prompt ' + 'x'.repeat(40_000)), { surfaceOp: 'append' })
  s.push('assistant/message', { turn: 1, step: 0, message: assistantMessage('assistant-2', 'later answer'), stream: [] }, { surfaceOp: 'append' })
  s.push('turn/end', { turn: 1, reason: { kind: 'stop' } })
  return s
}

function deps(session, overrides = {}) {
  return {
    runIdleWrite: async (_agent, task) => task(new AbortController().signal),
    writeBlockReason: () => undefined,
    attestation: 'dsh-surface',
    billionProbe: () => absentProbe,
    ...overrides,
    session,
  }
}

function invoke(session) {
  return { agent: { session }, rawInput: 'truncate-message assistant-1' }
}

// 1. Applied cut: the receipt carries boundary, cache decision and reconciliation,
//    and never repeats the removed text.
{
  const s = bigSuffixSession()
  const before = s.session.log.length
  const result = await createCutCommand(deps(s.session, {
    cache: { prices: PRICES, cacheTtlMs: 300_000, sinceLastRequest: () => 1_000 },
  })).handler(invoke(s.session))
  assert.equal(result.kind, 'success')
  assert.match(result.text, /truncated current Session after turn 0/)
  assert.match(result.text, /boundary: turn\/end seq \d+/)
  assert.match(result.text, /cache: warm/)
  assert.match(result.text, /reconciliation: (unknown|pending)/)
  assert.match(result.text, /spine: 0 Live Compact checkpoint/)
  assert.match(result.text, /billion-context: absent/)
  assert.match(result.text, /operation [0-9a-f]{16}/)
  assert.ok(!result.text.includes('later answer'), 'the receipt must not copy removed message bodies')
  assert.ok(!result.text.includes('later prompt'), 'the receipt must not copy removed message bodies')
  assert.equal(s.session.log.length, before + 5, 'one bracket around one replacement')
}

// 2. Unknown usage at low pressure: the cut is deferred and nothing is written.
{
  const s = bigSuffixSession({ usage: false })
  const before = s.session.log.length
  const result = await createCutCommand(deps(s.session, {
    cache: { prices: PRICES, cacheTtlMs: 300_000, sinceLastRequest: () => 1_000, pressure: () => 0.2 },
  })).handler(invoke(s.session))
  assert.equal(result.kind, 'success')
  assert.match(result.text, /deferred/)
  assert.match(result.text, /usage/i)
  assert.equal(s.session.log.length, before, 'a deferred cut writes nothing')
  const keptIds = s.session.surface.nodes.map((seq) => {
    const data = s.session.log.find((e) => e.seq === seq)?.data
    return data?.message?.id ?? data?.id
  })
  assert.ok(keptIds.includes('user-2'), 'the deferred cut left the suffix on the surface')
}

// 3. A Live Compact checkpoint after the boundary is refused before any write.
{
  const s = bigSuffixSession()
  s.push('compaction/start', { compactionId: 'c1', turn: 5 })
  s.push('compaction/summary', {
    compactionId: 'c1', summary: [], shadowedRange: { start: 100, end: 120 },
    shadowedSeqs: [100, 120], shadowedTokenCount: 900, provider: 'deepseek', model: 'deepseek-chat',
  })
  s.push('compaction/end', { compactionId: 'c1', turn: 5 })
  const before = s.session.log.length
  const result = await createCutCommand(deps(s.session)).handler(invoke(s.session))
  assert.equal(result.kind, 'error')
  assert.match(result.text, /Live Compact/)
  assert.equal(s.session.log.length, before, 'a refused cut writes nothing')
}

// 4. Billion Context ownership without an attestation is refused, with evidence.
{
  const s = bigSuffixSession()
  const before = s.session.log.length
  const result = await createCutCommand(deps(s.session, {
    attestation: 'unknown',
    billionProbe: () => ({ mode: 'native', sessionSeen: true, mapping: 'unavailable', generation: 1790662649762, sources: ['ledger'] }),
  })).handler(invoke(s.session))
  assert.equal(result.kind, 'error')
  assert.match(result.text, /Billion Context/)
  assert.match(result.text, /1790662649762/)
  assert.equal(s.session.log.length, before)
}

// 5. Unreadable bili state refuses; absence does not.
{
  const s = bigSuffixSession()
  const unknown = await createCutCommand(deps(s.session, {
    attestation: 'unknown',
    billionProbe: () => ({ mode: 'unknown', sessionSeen: false, mapping: 'unavailable', sources: [], reason: 'state unreadable' }),
  })).handler(invoke(s.session))
  assert.equal(unknown.kind, 'error')
  assert.match(unknown.text, /unverified/)
}

// 6. Repeated plugin-attributable failures open the breaker; writes then stop.
{
  const s = bigSuffixSession()
  const breaker = { failures: 0 }
  const command = createCutCommand(deps(s.session, { breaker }))
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const bad = await command.handler({ agent: { session: s.session }, rawInput: 'truncate-message missing-' + attempt })
    assert.equal(bad.kind, 'error')
  }
  assert.equal(breaker.failures, 3, 'each attributable failure is recorded')
  const blocked = await command.handler(invoke(s.session))
  assert.equal(blocked.kind, 'error')
  assert.match(blocked.text, /suspended/)
  assert.match(blocked.text, /read-only diagnostics/)
}

// 7. Other plugins' payloads in history do not block a cut: only bili owns the provider.
{
  const s = bigSuffixSession()
  s.push('tool/call', { turn: 1, step: 0, callId: 'c1', name: 'save_token_expand', arguments: '{"id":"c1"}' })
  s.push('tool/result', { turn: 1, step: 0, callId: 'c1', message: { id: 't1', role: 'tool', content: [{ type: 'text', text: 'expanded' }], source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1' } }, { surfaceOp: 'append' })
  const result = await createCutCommand(deps(s.session)).handler(invoke(s.session))
  assert.equal(result.kind, 'success', 'a save-token marker stays read-only and does not gate the cut')
  assert.match(result.text, /truncated current Session/)
}

console.log('P4 AUDIT OK')