// P2 contract: read-only Billion Context / spine probes and the fail-closed boundary verdicts.
import assert from 'node:assert/strict'
import { probeBillionContext, assessBillionCut } from '../src/adapters/billion-context.ts'
import { findSpineCheckpoints, assessSpineBoundary } from '../src/adapters/spine-readonly.ts'

const SESSION = 'session-abc'
const conversations = JSON.stringify({
  [SESSION]: { sessionId: SESSION, lastSeen: 1790662649762 },
})

// The adapter joins the real state directory onto the file name; tests key by basename.
function reader(files) {
  return (path) => {
    const name = String(path).split(/[\\/]/).pop()
    return files[name]
  }
}

// 1. A launcher proxy rewrites the provider request outside this Session.
{
  const probe = probeBillionContext({
    env: { BILLION_CONTEXT_PROXY: 'http://127.0.0.1:8787' },
    sessionId: SESSION,
    readFile: reader({}),
  })
  assert.equal(probe.mode, 'proxy')
  assert.match(probe.reason ?? '', /proxy/)
  assert.match(assessBillionCut(probe, { attestation: 'dsh-surface' }) ?? '', /proxy/)
}

// 2. Native mode with a per-session generation: the provider projection is bili's.
{
  const probe = probeBillionContext({
    env: { BILLION_CONTEXT_NATIVE: 'dsh' },
    sessionId: SESSION,
    readFile: reader({ 'plugin-conversations.json': conversations }),
  })
  assert.equal(probe.mode, 'native')
  assert.equal(probe.sessionSeen, true)
  assert.equal(probe.generation, 1790662649762)
  assert.equal(probe.mapping, 'unavailable')
  const blocked = assessBillionCut(probe, { attestation: 'unknown' })
  assert.ok(blocked !== undefined)
  assert.match(blocked, /1790662649762|mapping|projection/i)
  // The operator attestation is the only way past native-mode reconciliation.
  assert.equal(assessBillionCut(probe, { attestation: 'dsh-surface' }), undefined)
}

// 3. No state at all: bili never wrote this machine, so it owns nothing here.
{
  const probe = probeBillionContext({ env: {}, sessionId: SESSION, readFile: reader({}) })
  assert.equal(probe.mode, 'absent')
  assert.equal(probe.sessionSeen, false)
  assert.equal(assessBillionCut(probe, { attestation: 'unknown' }), undefined)
}

// 4. Unreadable state must not be read as absence.
{
  const probe = probeBillionContext({
    env: {},
    sessionId: SESSION,
    readFile: () => { throw new Error('EACCES') },
  })
  assert.equal(probe.mode, 'unknown')
  assert.ok(assessBillionCut(probe, { attestation: 'unknown' }) !== undefined)
  assert.ok(assessBillionCut(probe, { attestation: 'dsh-surface' }) !== undefined)
}

// 5. Native mode but this Session was never seen by bili: still refused without attestation.
{
  const probe = probeBillionContext({
    env: { BILLION_CONTEXT_NATIVE: 'dsh' },
    sessionId: 'session-other',
    readFile: reader({ 'plugin-conversations.json': conversations }),
  })
  assert.equal(probe.sessionSeen, false)
  assert.ok(assessBillionCut(probe, { attestation: 'unknown' }) !== undefined)
}

// --- spine: live-compact checkpoints are read-only lower bounds -------------
function spineLog(turn, { end = true, start = 100, stop = 120 } = {}) {
  const log = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'compaction/start', data: { compactionId: 'c1', turn } },
    { seq: 3, type: 'compaction/summary', data: {
      compactionId: 'c1',
      summary: [],
      shadowedRange: { start, end: stop },
      shadowedSeqs: [start, start + 1, stop],
      shadowedTokenCount: 900,
      provider: 'deepseek',
      model: 'deepseek-chat',
    } },
    { seq: 4, type: 'user/message', data: { id: 'card-1', role: 'user', content: [], source: { kind: 'spine-checkpoint' } },
      surfaceOp: { op: 'replace', startSeq: start, endSeq: stop }, sourceEventSeqs: [2, 3, start, stop] },
  ]
  if (end) log.push({ seq: 5, type: 'compaction/end', data: { compactionId: 'c1', turn } })
  return log
}

// 6. A checkpoint from a later turn sits on the removed side: refuse.
{
  const checkpoints = findSpineCheckpoints(spineLog(5))
  assert.equal(checkpoints.length, 1)
  assert.equal(checkpoints[0].turn, 5)
  assert.equal(checkpoints[0].tokenCount, 900)
  assert.equal(checkpoints[0].complete, true)
  const blocked = assessSpineBoundary(checkpoints, { turn: 3, boundarySeq: 40 })
  assert.match(blocked ?? '', /turn 5|checkpoint/)
}

// 7. Same checkpoint kept in the prefix: allowed, never rewritten.
{
  const checkpoints = findSpineCheckpoints(spineLog(2))
  assert.equal(assessSpineBoundary(checkpoints, { turn: 6, boundarySeq: 200 }), undefined)
}

// 8. A boundary inside an opaque checkpoint span cannot be split losslessly.
{
  const checkpoints = findSpineCheckpoints(spineLog(2))
  const blocked = assessSpineBoundary(checkpoints, { turn: 6, boundarySeq: 110 })
  assert.match(blocked ?? '', /spine|checkpoint span|opaque/i)
}

// 9. A checkpoint that never finished is opaque as well.
{
  const checkpoints = findSpineCheckpoints(spineLog(2, { end: false }))
  assert.equal(checkpoints.length, 1)
  assert.equal(checkpoints[0].complete, false)
  assert.ok(assessSpineBoundary(checkpoints, { turn: 6, boundarySeq: 200 }) !== undefined)
}

// 10. No checkpoints at all: nothing to protect.
assert.equal(assessSpineBoundary(findSpineCheckpoints([]), { turn: 9, boundarySeq: 1 }), undefined)

console.log('P2 ADAPTERS OK')