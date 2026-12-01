#!/usr/bin/env node
// Idle-gate contract: refuse a busy Session, queued input, and a missing claim;
// run the write inside exactly one atomically claimed idle phase.
import assert from 'node:assert/strict'
import { pendingInboxCount, runIdleWriteGate } from '../src/turn-cut-gate.ts'

const idleAgent = (): any => ({
  status: 'idle',
  inbox: { nextTurn: [], nextStep: [] },
  runMaintenance: async (task: (signal: AbortSignal) => Promise<unknown>) => await task(new AbortController().signal),
})

// 1. Idle and empty: the task runs once, inside the claimed phase, and its value returns.
let claims = 0
const claimed = idleAgent()
claimed.runMaintenance = async (task: any) => {
  claims += 1
  return await task(new AbortController().signal)
}
assert.equal(await runIdleWriteGate(claimed, () => 7), 7)
assert.equal(claims, 1)

// 2. A running Session is refused before the task runs.
let ran = false
await assert.rejects(
  () => runIdleWriteGate({ ...idleAgent(), status: 'running' }, async () => { ran = true }),
  /not idle \(status: running\)/,
)
assert.equal(ran, false)

// 3. An unknown status is refused and named as such.
await assert.rejects(
  () => runIdleWriteGate({ ...idleAgent(), status: undefined }, async () => 1),
  /not idle \(status: unknown\)/,
)

// 4. Queued next-turn input would race the cut: refused.
await assert.rejects(
  () => runIdleWriteGate({ ...idleAgent(), inbox: { nextTurn: [1], nextStep: [] } }, async () => 1),
  /1 pending inbox item/,
)

// 5. Queued next-step input is refused too, with the total count.
await assert.rejects(
  () => runIdleWriteGate({ ...idleAgent(), inbox: { nextTurn: [], nextStep: [1, 2] } }, async () => 1),
  /2 pending inbox item/,
)

// 6. No atomic claim on the host: refuse rather than write outside the idle phase.
await assert.rejects(
  () => runIdleWriteGate({ status: 'idle', inbox: { nextTurn: [], nextStep: [] } }, async () => 1),
  /no atomic idle gate/,
)

// 7. A concurrent claim that throws propagates and the task never runs.
const taken = { ...idleAgent(), runMaintenance: async () => { throw new Error('the agent is already running a turn') } }
await assert.rejects(() => runIdleWriteGate(taken, async () => 1), /already running/)
assert.equal(ran, false)

// 8. The task receives the gate's AbortSignal.
let signalOk = false
await runIdleWriteGate(idleAgent(), (signal) => { signalOk = signal instanceof AbortSignal })
assert.equal(signalOk, true)

// 9. pendingInboxCount sums both queues and tolerates a missing inbox.
assert.equal(pendingInboxCount({ status: 'idle' }), 0)
assert.equal(pendingInboxCount({ status: 'idle', inbox: { nextTurn: [1], nextStep: [2, 3] } }), 3)

console.log('TURN CUT GATE OK')
