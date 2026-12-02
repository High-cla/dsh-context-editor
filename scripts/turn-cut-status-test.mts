#!/usr/bin/env node
// /context-prune status: read-only, explicit states, memory-vs-disk consistency.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCutCommand } from '../src/turn-cut-command.ts'
import { createFilterRegistry } from '../src/cut-filter.ts'
import { saveCut } from '../src/cut-store.ts'
import { createRestoreLog } from '../src/restore-log.ts'

const dir = mkdtempSync(join(tmpdir(), 'cut-status-'))
const cutFile = join(dir, 'cuts.json')

const messages = [
  { id: 'system-1', role: 'system', content: [{ type: 'text', text: 'prompt' }] },
  { id: 'user-1', role: 'user', content: [{ type: 'text', text: 'first question' }] },
  { id: 'assistant-1', role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
  { id: 'user-2', role: 'user', content: [{ type: 'text', text: 'later question' }] },
  { id: 'assistant-2', role: 'assistant', content: [{ type: 'text', text: 'later answer' }] },
]
const log = [
  { seq: 0, type: 'turn/start', data: { turn: 1 } },
  { seq: 2, type: 'user/message', data: { id: 'user-1' } },
  { seq: 3, type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'assistant-1' } } },
  { seq: 4, type: 'turn/end', data: { turn: 1 } },
]
let appended = 0
function makeSession(sessionId: string, source: readonly unknown[] = messages) {
  return {
    id: sessionId,
    log,
    surface: { nodes: [2, 3] },
    eventAt(seq: number) { return log[seq] },
    deriveEventMessage(event: { seq: number }) { return event.seq === 3 ? messages[2] : messages[1] },
    deriveMessages() { return source },
    append() { appended += 1; throw new Error('status must never append to the Session log') },
  }
}
function makeCommand(session: unknown, registry = createFilterRegistry(), restoreLog = createRestoreLog()) {
  const command = createCutCommand({
    runIdleWrite: async (_agent: unknown, task: (signal: AbortSignal) => Promise<unknown>) => await task(new AbortController().signal),
    cutFile: () => cutFile,
    registry,
    restoreLog,
    now: () => new Date('2026-12-01T12:00:00.000Z'),
  })
  const agent = { session, status: 'idle', inbox: { nextTurn: [], nextStep: [] } }
  return {
    registry,
    restoreLog,
    run: async (rawInput: string) => await command.handler({ agent, rawInput } as never),
  }
}
const textOf = (result: unknown) => String((result as { text?: string }).text ?? '')

// 1. Nothing set: both states are explicit and the file is not created by a status call.
const empty = makeCommand(makeSession('session-empty'))
const emptyText = textOf(await empty.run(' status'))
assert.match(emptyText, /filter: not installed on this Session/)
assert.match(emptyText, /stored state: missing/)
assert.match(emptyText, /stored cut: none for this Session/)
assert.match(emptyText, /consistency: nothing is set for this Session/)
assert.match(emptyText, /status is read-only/)
assert.equal(appended, 0)

// 2. After a cut: installed, stored, consistent, with request statistics.
const cutSession = makeSession('session-cut')
const cutRun = makeCommand(cutSession)
const cutText = textOf(await cutRun.run(' truncate-message assistant-1'))
assert.match(cutText, /cut point set after turn 1/)
const liveText = textOf(await cutRun.run(' status'))
assert.match(liveText, /filter: installed · boundary assistant-1 · dropping 2 recorded id\(s\)/)
assert.match(liveText, /request stats: 1 application\(s\) · last kept 3 · last dropped 2 · last missing 0/)
assert.match(liveText, /stored state: valid/)
assert.match(liveText, /stored cut: boundary assistant-1 · dropping 2 recorded id\(s\) · recorded at 2026-12-01T12:00:00.000Z/)
assert.match(liveText, /consistency: consistent/)

// 3. A damaged file is reported by kind, never thrown and never rewritten.
const before = readFileSync(cutFile, 'utf8')
writeFileSync(cutFile, 'not json', 'utf8')
const damagedText = textOf(await cutRun.run(' status'))
assert.match(damagedText, /stored state: invalid/)
assert.match(damagedText, /not JSON/)
assert.match(damagedText, /consistency: not comparable — the cut-point file is invalid/)
assert.equal(readFileSync(cutFile, 'utf8'), 'not json', 'status must not touch a damaged file')
writeFileSync(cutFile, before, 'utf8')

// 4. A stored cut with no live filter is 'stored only', not a mismatch.
const storedOnly = makeCommand(makeSession('session-cut'))
assert.match(textOf(await storedOnly.run(' status')), /consistency: stored only/)

// 5. A restore failure is visible, and a successful cut clears it.
const log2 = createRestoreLog()
log2.noteFailure('session-cut', 'this Session exposes no deriveMessages(); the cut filter cannot be installed.')
const withFailure = makeCommand(makeSession('session-cut'), createFilterRegistry(), log2)
assert.match(textOf(await withFailure.run(' status')), /last restore failure: this Session exposes no deriveMessages/)
assert.match(textOf(await withFailure.run(' truncate-message assistant-1')), /cut point set after/)
assert.doesNotMatch(textOf(await withFailure.run(' status')), /last restore failure/)

// 6. Partial drift is reported separately from a fully stale selection.
const driftSession = makeSession('session-drift')
const driftRun = makeCommand(driftSession)
driftRun.registry.install(driftSession, { afterMessageId: 'assistant-1', droppedIds: ['user-2', 'gone-9'] })
driftSession.deriveMessages()
const driftText = textOf(await driftRun.run(' status'))
assert.match(driftText, /partially stale 1/)
assert.match(driftText, /last missing 1/)
assert.match(driftText, /stored cut: none for this Session/)
assert.match(driftText, /consistency: mismatch — a live filter exists but the file records no cut for this Session/)

// 7. A status call never installs a filter on a stored-only Session.
const untouched = makeSession('session-cut-2')
saveCut(cutFile, 'session-cut-2', { afterMessageId: 'assistant-1', droppedIds: ['user-2'], keptMessages: 3, droppedMessages: 1, createdAt: 'x' })
const untouchedRun = makeCommand(untouched)
assert.match(textOf(await untouchedRun.run(' status')), /consistency: stored only/)
assert.equal(untouchedRun.registry.get(untouched), undefined)
assert.equal(appended, 0)

rmSync(dir, { recursive: true, force: true })
console.log('CUT STATUS OK')
