#!/usr/bin/env node
// Cut-point store: round trip, per-Session isolation, tolerant reads, default location.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearCut, defaultCutFile, readCut, readCuts, saveCut } from '../src/cut-store.ts'

const dir = mkdtempSync(join(tmpdir(), 'cut-store-'))
const file = join(dir, 'cuts.json')

// 1. A missing file reads as empty, never throws.
assert.deepEqual(readCuts(file), { version: 1, cuts: {} })
assert.equal(readCut(file, 'session-a'), undefined)

// 2. Save then read, including the dropped ids.
const cut = {
  afterMessageId: 'assistant-1',
  droppedIds: ['user-2', 'assistant-2'],
  turn: 2,
  keptMessages: 5,
  droppedMessages: 2,
  createdAt: '2026-12-01T00:00:00.000Z',
}
saveCut(file, 'session-a', cut)
assert.deepEqual(readCut(file, 'session-a'), cut)
assert.equal(readCut(file, 'session-b'), undefined)

// 3. A second Session does not disturb the first.
saveCut(file, 'session-b', { ...cut, afterMessageId: 'assistant-9', droppedIds: ['user-8'], droppedMessages: 1 })
assert.equal(readCut(file, 'session-a')?.afterMessageId, 'assistant-1')
assert.equal(readCut(file, 'session-b')?.afterMessageId, 'assistant-9')
assert.deepEqual(readCut(file, 'session-b')?.droppedIds, ['user-8'])

// 4. Replacing a cut is idempotent per Session.
saveCut(file, 'session-a', { ...cut, afterMessageId: 'assistant-2' })
assert.equal(readCut(file, 'session-a')?.afterMessageId, 'assistant-2')
assert.equal(Object.keys(readCuts(file).cuts).length, 2)

// 5. Clear removes exactly one Session.
assert.equal(clearCut(file, 'session-a'), true)
assert.equal(clearCut(file, 'session-a'), false)
assert.equal(readCut(file, 'session-a'), undefined)
assert.equal(readCut(file, 'session-b')?.afterMessageId, 'assistant-9')

// 6. A damaged file reads as empty instead of failing the command.
writeFileSync(file, 'not json', 'utf8')
assert.deepEqual(readCuts(file), { version: 1, cuts: {} })

// 7. A legacy entry without droppedIds stays readable but drops nothing.
writeFileSync(file, JSON.stringify({
  version: 1,
  cuts: { legacy: { afterMessageId: 'assistant-1', keptMessages: 3, droppedMessages: 2, createdAt: 'x' }, bad: { afterMessageId: 42 } },
}), 'utf8')
assert.deepEqual(Object.keys(readCuts(file).cuts), ['legacy'])
assert.deepEqual(readCut(file, 'legacy')?.droppedIds, [])

// 8. Default location follows DSH_HOME.
assert.equal(defaultCutFile({ DSH_HOME: 'C:/tmp/home' }), join('C:/tmp/home', 'context-editor', 'cuts.json'))
assert.match(defaultCutFile({}), /context-editor[\\/]cuts\.json$/)

rmSync(dir, { recursive: true, force: true })
console.log('CUT STORE OK')
