#!/usr/bin/env node
// Cut-point store: status-bearing reads, no overwrite of damaged state, safe concurrent writes.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CutStoreError, clearCut, defaultCutFile, loadCuts, readCut, saveCut } from '../src/cut-store.ts'

const dir = mkdtempSync(join(tmpdir(), 'cut-store-'))
const file = join(dir, 'cuts.json')
const cut = {
  afterMessageId: 'assistant-1',
  droppedIds: ['user-2', 'assistant-2'],
  turn: 2,
  keptMessages: 5,
  droppedMessages: 2,
  createdAt: '2026-12-01T00:00:00.000Z',
}

// 1. A missing file is missing, not empty-but-valid, and never throws on read.
assert.deepEqual(loadCuts(file), { kind: 'missing', cuts: {} })
assert.equal(readCut(file, 'session-a'), undefined)

// 2. Save then read, including the dropped ids and the file version.
saveCut(file, 'session-a', cut)
assert.deepEqual(loadCuts(file), { kind: 'valid', cuts: { 'session-a': cut } })
assert.deepEqual(readCut(file, 'session-a'), cut)
assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, 1)
assert.equal(readCut(file, 'session-b'), undefined)

// 3. A second Session does not disturb the first; replacing is idempotent per Session.
saveCut(file, 'session-b', { ...cut, afterMessageId: 'assistant-9', droppedIds: ['user-8'], droppedMessages: 1 })
assert.equal(readCut(file, 'session-a')?.afterMessageId, 'assistant-1')
assert.deepEqual(readCut(file, 'session-b')?.droppedIds, ['user-8'])
saveCut(file, 'session-a', { ...cut, afterMessageId: 'assistant-2' })
assert.equal(readCut(file, 'session-a')?.afterMessageId, 'assistant-2')
assert.equal(Object.keys(loadCuts(file).cuts ?? {}).length, 2)

// 4. Clear removes exactly one Session.
assert.equal(clearCut(file, 'session-a'), true)
assert.equal(clearCut(file, 'session-a'), false)
assert.equal(readCut(file, 'session-a'), undefined)
assert.equal(readCut(file, 'session-b')?.afterMessageId, 'assistant-9')

// 5. Damaged JSON is reported, and nothing is written over it.
writeFileSync(file, 'not json', 'utf8')
assert.equal(loadCuts(file).kind, 'invalid')
assert.throws(() => readCut(file, 'session-b'), (error: unknown) => error instanceof CutStoreError && error.code === 'invalid')
assert.throws(() => saveCut(file, 'session-c', cut), /invalid/)
assert.throws(() => clearCut(file, 'session-b'), /invalid/)
assert.equal(readFileSync(file, 'utf8'), 'not json', 'a refused write leaves the damaged file byte-identical')

// 6. A missing or unknown version is refused, never downgraded.
writeFileSync(file, JSON.stringify({ cuts: {} }), 'utf8')
assert.equal(loadCuts(file).kind, 'invalid')
writeFileSync(file, JSON.stringify({ version: 2, cuts: {} }), 'utf8')
assert.equal(loadCuts(file).kind, 'unsupported-version')
assert.throws(() => saveCut(file, 'session-c', cut), /unsupported-version/)
assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, 2)

// 7. Structurally damaged entries are refused as a whole instead of being silently dropped.
writeFileSync(file, JSON.stringify({ version: 1, cuts: { bad: { afterMessageId: 42 } } }), 'utf8')
assert.equal(loadCuts(file).kind, 'invalid')
writeFileSync(file, JSON.stringify({ version: 1, cuts: [] }), 'utf8')
assert.equal(loadCuts(file).kind, 'invalid')

// 8. A legacy entry without optional fields stays readable: only absent fields are tolerated.
writeFileSync(file, JSON.stringify({
  version: 1,
  cuts: { legacy: { afterMessageId: 'assistant-1', keptMessages: 3, droppedMessages: 2, createdAt: 'x' } },
}), 'utf8')
assert.equal(loadCuts(file).kind, 'valid')
assert.deepEqual(readCut(file, 'legacy')?.droppedIds, [])

// 9. An I/O error is not a missing file.
rmSync(file, { force: true })
mkdirSync(file, { recursive: true })
assert.equal(loadCuts(file).kind, 'unreadable')
assert.throws(() => readCut(file, 'session-a'), (error: unknown) => error instanceof CutStoreError && error.code === 'unreadable')

// 10. A failed rename keeps the previous file, cleans the staging file and reports loudly.
const failDir = mkdtempSync(join(tmpdir(), 'cut-store-fail-'))
const failFile = join(failDir, 'cuts.json')
mkdirSync(failFile, { recursive: true })
assert.throws(() => saveCut(failFile, 'session-a', cut, { version: 1, cuts: {} }))
assert.deepEqual(readdirSync(failDir), ['cuts.json'], 'no staging file survives a failed write')
rmSync(failDir, { recursive: true, force: true })

// 11. Two processes saving at the same time keep both cuts.
{
  const concurrent = join(mkdtempSync(join(tmpdir(), 'cut-store-conc-')), 'cuts.json')
  const source = new URL('../src/cut-store.ts', import.meta.url).href
  const child = (id: string) => new Promise<number | null>((resolve) => {
    const code = 'const s = await import(' + JSON.stringify(source) + ');'
      + 'const cut = { afterMessageId: ' + JSON.stringify(id + '-boundary') + ', droppedIds: [], keptMessages: 0, droppedMessages: 0, createdAt: \'x\' };'
      + 'for (let i = 0; i < 12; i += 1) s.saveCut(' + JSON.stringify(concurrent) + ', ' + JSON.stringify(id) + ', cut);'
    const run = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' })
    run.on('exit', (code2) => resolve(code2))
  })
  const codes = await Promise.all([child('session-p'), child('session-q')])
  assert.deepEqual(codes, [0, 0], 'both writers finished without an error')
  assert.deepEqual(Object.keys(loadCuts(concurrent).cuts ?? {}).sort(), ['session-p', 'session-q'])
}

// 12. A lock held by someone else refuses the write instead of losing an update.
{
  const locked = join(mkdtempSync(join(tmpdir(), 'cut-store-lock-')), 'cuts.json')
  saveCut(locked, 'session-a', cut)
  mkdirSync(locked + '.lock', { recursive: true })
  process.env.DSH_CUT_LOCK_TIMEOUT_MS = '60'
  assert.throws(() => saveCut(locked, 'session-b', cut), (error: unknown) => error instanceof CutStoreError && error.code === 'locked')
  assert.equal(readCut(locked, 'session-b'), undefined)
  assert.equal(readCut(locked, 'session-a')?.afterMessageId, 'assistant-1')
  delete process.env.DSH_CUT_LOCK_TIMEOUT_MS
  rmSync(locked + '.lock', { recursive: true, force: true })
}

// 13. Default location follows DSH_HOME.
assert.equal(defaultCutFile({ DSH_HOME: 'C:/tmp/home' }), join('C:/tmp/home', 'context-editor', 'cuts.json'))
assert.match(defaultCutFile({}), /context-editor[\\/]cuts\.json$/)

rmSync(dir, { recursive: true, force: true })
console.log('CUT STORE OK')
