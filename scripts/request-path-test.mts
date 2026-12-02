#!/usr/bin/env node
// The real seam: a host Session object, its own deriveMessages(), and the cut filter.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createFilterRegistry } from '../src/cut-filter.ts'
import { readCut, saveCut } from '../src/cut-store.ts'

const INSTALL = process.env.DSH_INSTALL ?? 'C:/Users/11/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'
const host = await import(pathToFileURL(join(INSTALL, 'dsh-session', 'lib', 'index.js')).href)
const Session = host.Session

const text = (value: string) => [{ type: 'text', text: value }]
/** A real Session with two completed turns, built through the host's own append API. */
function buildSession(id: string) {
  const session = Session.create(id)
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('system/message', { turn: 1, step: 1, message: { id: 'system-1', role: 'system', content: text('prompt'), source: { kind: 'system-prompt' } } }, { surfaceOp: 'append' })
  session.append('user/message', { turn: 1, id: 'user-1', role: 'user', content: text('first question'), source: { kind: 'user' } }, { surfaceOp: 'append' })
  session.append('assistant/message', { turn: 1, step: 1, message: { id: 'assistant-1', role: 'assistant', content: text('first answer') } }, { surfaceOp: 'append' })
  session.append('user/message', { turn: 1, id: 'user-2', role: 'user', content: text('later question'), source: { kind: 'user' } }, { surfaceOp: 'append' })
  session.append('assistant/message', { turn: 1, step: 1, message: { id: 'assistant-2', role: 'assistant', content: text('later answer') } }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1 })
  return session
}
const idsOf = (messages: readonly { id?: string }[]) => messages.map((message) => message.id)

// 1. The baseline is the host's own derivation: fresh array per call, frozen messages, no filter yet.
const session = buildSession('session-request-path')
const baseline = session.deriveMessages()
assert.deepEqual(idsOf(baseline), ['system-1', 'user-1', 'assistant-1', 'user-2', 'assistant-2'])
assert.notEqual(session.deriveMessages(), baseline, 'the host returns a fresh array per call')
assert.ok(Object.isFrozen(baseline[0]), 'derived messages are deep-frozen; the filter must not mutate them')
assert.equal(typeof Session.prototype.deriveMessages, 'function')

// 2. Installing the cut changes the derivation and nothing else.
const logLengthBefore = session.log.length
const registry = createFilterRegistry()
const state = registry.install(session, { afterMessageId: 'assistant-1', droppedIds: ['user-2', 'assistant-2'] })
const filtered = session.deriveMessages()
assert.deepEqual(idsOf(filtered), ['system-1', 'user-1', 'assistant-1'])
assert.equal(filtered[0], baseline[0], 'the filter reuses the host message objects instead of cloning')
assert.equal(session.log.length, logLengthBefore, 'installing and deriving write no events')
assert.equal(state.stats.applications, 1)
assert.equal(Object.prototype.hasOwnProperty.call(session, 'deriveMessages'), true, 'the wrapper is an own property, so the prototype stays intact')

// 3. The cut point round-trips through the store and reinstalls on a reopened Session of the same id.
const dir = mkdtempSync(join(tmpdir(), 'cut-request-'))
const cutFile = join(dir, 'cuts.json')
saveCut(cutFile, 'session-request-path', { afterMessageId: 'assistant-1', droppedIds: ['user-2', 'assistant-2'], keptMessages: 3, droppedMessages: 2, createdAt: '2026-12-02T00:00:00.000Z' })
const stored = readCut(cutFile, 'session-request-path')
assert.equal(stored?.afterMessageId, 'assistant-1')
const reopened = buildSession('session-request-path')
const reopenedRegistry = createFilterRegistry()
reopenedRegistry.install(reopened, { afterMessageId: stored.afterMessageId, droppedIds: stored.droppedIds })
assert.deepEqual(idsOf(reopened.deriveMessages()), ['system-1', 'user-1', 'assistant-1'])

// 4. Anything appended after the cut still reaches the request.
reopened.append('turn/start', { turn: 2 })
reopened.append('step/start', { turn: 2, step: 1 })
reopened.append('user/message', { turn: 2, id: 'user-3', role: 'user', content: text('new question'), source: { kind: 'user' } }, { surfaceOp: 'append' })
assert.deepEqual(idsOf(reopened.deriveMessages()), ['system-1', 'user-1', 'assistant-1', 'user-3'])
assert.equal(reopened.deriveMessages().at(-1)?.content?.[0]?.text, 'new question')

// 5. Disposing restores the host method exactly, and the full history returns.
assert.equal(registry.disposeAll(), 1)
assert.equal(Object.prototype.hasOwnProperty.call(session, 'deriveMessages'), false, 'dispose removes the own property instead of shadowing the prototype')
assert.deepEqual(idsOf(session.deriveMessages()), ['system-1', 'user-1', 'assistant-1', 'user-2', 'assistant-2'])
reopenedRegistry.disposeAll()

// 6. A host derivation that stops returning an array fails closed instead of leaking history.
{
  const broken = buildSession('session-request-path-broken')
  const brokenRegistry = createFilterRegistry()
  broken.deriveMessages = () => undefined
  brokenRegistry.install(broken, { afterMessageId: 'assistant-1', droppedIds: ['user-2'] })
  assert.throws(() => broken.deriveMessages(), /non-array/)
  brokenRegistry.disposeAll()
}

rmSync(dir, { recursive: true, force: true })
console.log('REQUEST PATH OK')
