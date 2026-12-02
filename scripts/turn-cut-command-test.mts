#!/usr/bin/env node
// Command contract: record an exact id set, install the filter, write nothing, refuse clearly.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCutCommand } from '../src/turn-cut-command.ts'
import { clearCut, loadCuts, readCut, saveCut } from '../src/cut-store.ts'
import { cutFilterState } from '../src/cut-filter.ts'

const dir = mkdtempSync(join(tmpdir(), 'cut-command-'))
const cutFile = join(dir, 'cuts.json')

const log = [
  { seq: 0, type: 'turn/start', data: { turn: 1 } },
  { seq: 1, type: 'system/message', data: { turn: 1, step: 1 } },
  { seq: 2, type: 'user/message', data: { id: 'user-1' } },
  { seq: 3, type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'assistant-1' } } },
  { seq: 4, type: 'turn/end', data: { turn: 1 } },
  { seq: 5, type: 'turn/start', data: { turn: 2 } },
  { seq: 6, type: 'user/message', data: { id: 'user-2' } },
  { seq: 7, type: 'assistant/message', data: { turn: 2, step: 1, message: { id: 'assistant-2' } } },
  { seq: 8, type: 'turn/end', data: { turn: 2 } },
]
const projection = new Map<number, unknown>([
  [1, { id: 'system-1', role: 'system', content: [{ type: 'text', text: 'prompt' }] }],
  [2, { id: 'user-1', role: 'user', content: [{ type: 'text', text: 'first question' }] }],
  [3, { id: 'assistant-1', role: 'assistant', content: [{ type: 'text', text: 'first answer' }] }],
  [6, { id: 'user-2', role: 'user', content: [{ type: 'text', text: 'later question' }] }],
  [7, { id: 'assistant-2', role: 'assistant', content: [{ type: 'text', text: 'later answer' }] }],
])

let appended = 0
function makeAgent(sessionId = 'session-test') {
  const session = {
    id: sessionId,
    log,
    surface: { nodes: [1, 2, 3, 6, 7] },
    eventAt(seq: number) { return log[seq] },
    deriveEventMessage(event: { seq: number }) { return projection.get(event.seq) ?? null },
    deriveMessages() { return [...projection.values()] },
    append() { appended += 1; throw new Error('the cut must never append to the Session log') },
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
  }
  return { session, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, append() {} }
}

const deps = {
  runIdleWrite: async (_agent: unknown, task: (signal: AbortSignal) => Promise<unknown>) => await task(new AbortController().signal),
  cutFile: () => cutFile,
  now: () => new Date('2026-12-01T12:00:00.000Z'),
  billionProbe: () => ({ mode: 'native' as const, sessionSeen: true, generation: 1790662649762, mapping: 'unavailable' as const, sources: [] }),
}
const command = createCutCommand(deps)
const invoke = (rawInput: string, agent: unknown) => command.handler({ agent, rawInput } as never)

// 1. A cut records the exact ids it drops.
const agent = makeAgent()
const ok = await invoke(' truncate-message assistant-1', agent)
assert.equal(ok.kind, 'success')
const text = ok.kind === 'success' ? String(ok.text) : ''
assert.match(text, /cut point set after turn 1 · boundary message assistant-1/)
assert.match(text, /dropped 2 message\(s\) after it/)
assert.match(text, /anything you send afterwards is never dropped/)
assert.match(text, /the stored log is untouched/)
assert.match(text, /the GUI transcript keeps every message/)
assert.match(text, /cut point: .*cuts\.json \(this Session only/)
assert.match(text, /cache: not priced/)
assert.match(text, /billion-context: native · generation 1790662649762/)
assert.match(text, /operation [0-9a-f]{16}/)
assert.doesNotMatch(text, /later answer/)
assert.equal(appended, 0, 'the command must not append to the Session log')

// 2. The filter is live on the Session and the cut is persisted with its id set.
assert.deepEqual((agent.session.deriveMessages() as { id: string }[]).map((m) => m.id), ['system-1', 'user-1', 'assistant-1'])
const live = cutFilterState(agent.session)
assert.equal(live?.afterMessageId, 'assistant-1')
assert.deepEqual(live?.droppedIds, ['user-2', 'assistant-2'])
const stored = readCut(cutFile, 'session-test')
assert.equal(stored?.afterMessageId, 'assistant-1')
assert.deepEqual(stored?.droppedIds, ['user-2', 'assistant-2'])
assert.equal(stored?.droppedMessages, 2)
assert.equal(stored?.keptMessages, 3)
assert.equal(stored?.createdAt, '2026-12-01T12:00:00.000Z')
assert.equal(stored?.turn, 1)

// 3. THE REGRESSION: a message the user sends after the cut reaches the model.
projection.set(9, { id: 'user-3', role: 'user', content: [{ type: 'text', text: 'kotlin 是什么语言？' }] })
assert.deepEqual((agent.session.deriveMessages() as { id: string }[]).map((m) => m.id), ['system-1', 'user-1', 'assistant-1', 'user-3'])
projection.delete(9)

// 4. Unknown message id: refused, nothing recorded.
const unknownAgent = makeAgent()
const unknown = await invoke(' truncate-message nope', unknownAgent)
assert.equal(unknown.kind, 'error')
assert.match(String((unknown as { text: string }).text), /no model-visible message with id nope/)
assert.equal(cutFilterState(unknownAgent.session), undefined)

// 5. The last message cannot be a boundary.
const lastAgent = makeAgent()
const last = await invoke(' truncate-message assistant-2', lastAgent)
assert.equal(last.kind, 'error')
assert.match(String((last as { text: string }).text), /already the last model-visible message/)

// 6. A busy Session is refused by the gate before anything is touched.
const busy = makeAgent()
const busyCommand = createCutCommand({ ...deps, runIdleWrite: async () => { throw new Error('the Session is not idle (status: running); refusing to write.') } })
const busyResult = await busyCommand.handler({ agent: busy, rawInput: ' truncate-message assistant-1' } as never)
assert.equal(busyResult.kind, 'error')
assert.match(String((busyResult as { text: string }).text), /not idle/)
assert.equal(cutFilterState(busy.session), undefined)

// 7. clear removes both the live filter and the stored point.
const cleared = await invoke(' clear', agent)
assert.equal(cleared.kind, 'success')
assert.equal(agent.session.deriveMessages().length, 5)
assert.equal(readCut(cutFile, 'session-test'), undefined)
const clearedAgain = await invoke(' clear', agent)
assert.equal(clearedAgain.kind, 'error')

// 8. Unknown verb prints usage.
const usage = await invoke(' nope', makeAgent())
assert.equal(usage.kind, 'error')
assert.match(String((usage as { text: string }).text), /usage: \/context-prune/)

// 9. clear is gated like the cut: a busy Session keeps its filter and its file.
const clearAgent = makeAgent('session-clear')
await invoke(' truncate-message assistant-1', clearAgent)
const busyClear = createCutCommand({ ...deps, runIdleWrite: async () => { throw new Error('the Session is not idle (status: running); refusing to write.') } })
const busyClearResult = await busyClear.handler({ agent: clearAgent, rawInput: ' clear' } as never)
assert.equal(busyClearResult.kind, 'error')
assert.match(String((busyClearResult as { text: string }).text), /not idle/)
assert.equal(clearAgent.session.deriveMessages().length, 3, 'a refused clear must not touch the live filter')
assert.notEqual(readCut(cutFile, 'session-clear'), undefined, 'a refused clear must not touch the stored cut')

// 10. A failed write to the cut file rolls the live filter back.
const rollbackAgent = makeAgent('session-rollback')
const failingSave = createCutCommand({
  ...deps,
  store: { load: loadCuts, save: () => { throw new Error('disk full') }, clear: clearCut },
})
const failedWrite = await failingSave.handler({ agent: rollbackAgent, rawInput: ' truncate-message assistant-1' } as never)
assert.equal(failedWrite.kind, 'error')
assert.match(String((failedWrite as { text: string }).text), /could not persist/)
assert.equal(cutFilterState(rollbackAgent.session), undefined, 'the filter is rolled back when the cut cannot be persisted')
assert.equal(rollbackAgent.session.deriveMessages().length, 5)
assert.equal(readCut(cutFile, 'session-rollback'), undefined)

// 11. A failed clear restores the live filter and leaves the stored cut in place.
const clearFailAgent = makeAgent('session-clearfail')
await invoke(' truncate-message assistant-1', clearFailAgent)
const failingClear = createCutCommand({
  ...deps,
  store: { load: loadCuts, save: saveCut, clear: () => { throw new Error('disk full') } },
})
const clearFailed = await failingClear.handler({ agent: clearFailAgent, rawInput: ' clear' } as never)
assert.equal(clearFailed.kind, 'error')
assert.match(String((clearFailed as { text: string }).text), /could not clear/)
assert.equal(clearFailAgent.session.deriveMessages().length, 3, 'a failed clear restores the live filter')
assert.notEqual(readCut(cutFile, 'session-clearfail'), undefined, 'a failed clear keeps the stored cut')

rmSync(dir, { recursive: true, force: true })
console.log('CUT COMMAND OK')
