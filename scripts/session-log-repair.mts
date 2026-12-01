#!/usr/bin/env node
// Repair a session log whose surface replacement was appended OUTSIDE an open turn/step.
// Symptom: SessionFormatError '<type> does not match an open turn and step' when DSH reloads
// the stored log; the runtime accepts the append, the reload validator rejects it.
// Usage: node scripts/session-log-repair.mts <session.v4.jsonl.zstd> [--apply]
// Without --apply nothing is written. With --apply the original is kept as <log>.before-repair.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const DSH_INSTALL = process.env.DSH_INSTALL ?? 'C:/Users/11/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'
const NEEDS_OPEN_TURN_AND_STEP = new Set(['system/message', 'developer/message', 'assistant/attempt'])
const SURFACE_TYPES = new Set(['system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result'])

type Json = any
interface Event { type: string; seq: number; time?: number; data?: Json; surfaceOp?: Json; sourceEventSeqs?: Json; [k: string]: Json }

function decompress(path: string): string { return execFileSync('zstd', ['-dc', path], { maxBuffer: 1 << 30 }).toString('utf8') }

function splitLog(text: string): { header: Json; events: Event[] } {
  const rows = text.split(/\r?\n/).filter((l) => l.trim().length > 0)
  if (rows.length === 0) throw new Error('empty session log')
  const header = JSON.parse(rows[0])
  if (header?.type !== 'session') throw new Error('first record is not a session header')
  const events = rows.slice(1).map((r, i) => {
    const e = JSON.parse(r) as Event
    if (e.seq !== i) throw new Error('input is not dense at row ' + (i + 1) + ': seq ' + e.seq)
    return e
  })
  return { header, events }
}

function findOutOfBracket(events: Event[]): number[] {
  let openTurn: number | null = null
  let openStep: number | null = null
  const bad: number[] = []
  for (const e of events) {
    const turn = typeof e.data?.turn === 'number' ? e.data.turn : null
    const step = typeof e.data?.step === 'number' ? e.data.step : null
    if (e.type === 'turn/start') { openTurn = turn; openStep = null; continue }
    if (e.type === 'turn/end') { openTurn = null; openStep = null; continue }
    if (e.type === 'step/start') { openStep = step; continue }
    if (e.type === 'step/end') { openStep = null; continue }
    if (!SURFACE_TYPES.has(e.type)) continue
    const replaces = typeof e.surfaceOp === 'object' && e.surfaceOp !== null && e.surfaceOp.op === 'replace'
    if (!replaces) continue
    if (!NEEDS_OPEN_TURN_AND_STEP.has(e.type)) continue
    if (openTurn === null || openStep === null || turn !== openTurn || step !== openStep) bad.push(e.seq)
  }
  return bad
}

function shiftRefs(value: Json, removed: number, key = ''): Json {
  if (typeof value === 'number') {
    if (/(^seq$|Seq$)/.test(key) && Number.isSafeInteger(value)) {
      if (value === removed) throw new Error('dangling reference to removed seq ' + removed + ' in field ' + key)
      if (value > removed) return value - 1
    }
    return value
  }
  if (Array.isArray(value)) return value.map((v) => shiftRefs(v, removed, /(seq|Seq)/.test(key) ? 'seq' : key))
  if (value !== null && typeof value === 'object') {
    const out: Json = {}
    for (const [k, v] of Object.entries(value)) out[k] = shiftRefs(v, removed, k)
    return out
  }
  return value
}

function repair(events: Event[], removed: number[]): Event[] {
  const drop = new Set(removed)
  const kept: Event[] = []
  for (const e of events) {
    if (drop.has(e.seq)) continue
    const next = shiftRefs(e, removed[0]) as Event
    next.seq = kept.length
    kept.push(next)
  }
  return kept
}

function verify(events: Event[]): string[] {
  const problems: string[] = []
  let openTurn: number | null = null
  let openStep: number | null = null
  events.forEach((e, index) => {
    if (e.seq !== index) problems.push('row ' + index + ': seq ' + e.seq + ' is not dense')
    const turn = typeof e.data?.turn === 'number' ? e.data.turn : null
    const step = typeof e.data?.step === 'number' ? e.data.step : null
    if (e.type === 'turn/start') { openTurn = turn; openStep = null; return }
    if (e.type === 'turn/end') { openTurn = null; openStep = null; return }
    if (e.type === 'step/start') { openStep = step; return }
    if (e.type === 'step/end') { openStep = null; return }
    if (!SURFACE_TYPES.has(e.type)) return
    const op = e.surfaceOp
    if (op === undefined) { problems.push('row ' + index + ' ' + e.type + ': missing surfaceOp'); return }
    if (typeof op !== 'object' || op === null || op.op !== 'replace') return
    for (const end of ['startSeq', 'endSeq']) {
      const v = op[end]
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) problems.push('row ' + index + ': bad ' + end)
      else if (v >= e.seq) problems.push('row ' + index + ': ' + end + ' ' + v + ' does not name an earlier event')
    }
    if (e.type === 'assistant/message') problems.push('row ' + index + ': assistant/message cannot replace a span')
    else if (e.sourceEventSeqs === undefined) problems.push('row ' + index + ': replacement without sourceEventSeqs')
    if (NEEDS_OPEN_TURN_AND_STEP.has(e.type) && (openTurn === null || openStep === null || turn !== openTurn || step !== openStep)) {
      problems.push('row ' + index + ' ' + e.type + ': does not match an open turn and step')
    }
  })
  return problems
}

async function verifyWithDsh(header: Json, events: Event[]): Promise<string> {
  const base = pathToFileURL(join(DSH_INSTALL, 'dsh-session-format-v3-to-v4', 'lib', 'index.js')).href
  const sessionUrl = pathToFileURL(join(DSH_INSTALL, 'dsh-session', 'lib', 'index.js')).href
  try {
    const fmt = await import(base)
    const session = await import(sessionUrl)
    const { type: _physical, ...logical } = header
    // The full restore also re-derives seeded inheritance from markers this tool cannot see;
    // the relationship validator is the stage that raises 'does not match an open turn and step'.
    let last = ''
    for (const cut of [0, events.length]) {
      try {
        fmt.assertReleasedV4Relationships({ header: logical, inheritedEventCount: cut, events }, session.KNOWN_SESSION_EVENT_TYPES)
        return 'installed relationships validator: OK'
      } catch (error) {
        last = error instanceof Error ? error.message : String(error)
      }
    }
    return 'installed relationships validator: ' + last
  } catch (error) {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
    return 'installed validator: ' + message.split('\n').slice(0, 3).join(' | ')
  }
}

const argv = process.argv.slice(2)
const logPath = argv.find((a) => !a.startsWith('--'))
const apply = argv.includes('--apply')
if (logPath === undefined) {
  console.error('usage: node scripts/session-log-repair.mts <session.v4.jsonl.zstd> [--apply]')
  process.exit(2)
}
const { header, events } = splitLog(decompress(logPath))
const bad = findOutOfBracket(events)
console.log('log: ' + logPath)
console.log('header: version=' + header.version + ' id=' + header.id)
console.log('events: ' + events.length + ' last seq ' + (events.length - 1))
console.log('out-of-bracket replacements: ' + (bad.length === 0 ? 'none' : bad.join(', ')))
if (bad.length === 0) {
  console.log('nothing to repair')
  console.log(await verifyWithDsh(header, events))
  process.exit(0)
}
console.log('installed validator, before repair: ' + (await verifyWithDsh(header, events)))
const repaired = repair(events, bad)
const problems = verify(repaired)
console.log('after repair: ' + repaired.length + ' events, last seq ' + (repaired.length - 1))
console.log('structural problems: ' + (problems.length === 0 ? 'none' : String(problems.length)))
for (const p of problems.slice(0, 10)) console.log('  - ' + p)
console.log(await verifyWithDsh(header, repaired))
if (problems.length > 0) { console.error('refusing to write: structural verification failed'); process.exit(1) }
if (!apply) { console.log('dry run: pass --apply to write'); process.exit(0) }
const staging = mkdtempSync(join(tmpdir(), 'session-repair-'))
const plain = join(staging, 'session.v4.jsonl')
writeFileSync(plain, [JSON.stringify(header), ...repaired.map((e) => JSON.stringify(e))].join('\n') + '\n', 'utf8')
const compressed = join(staging, 'session.v4.jsonl.zstd')
execFileSync('zstd', ['-19', '-q', '-T0', '-o', compressed, plain], { stdio: 'inherit' })
const round = splitLog(decompress(compressed))
const roundProblems = verify(round.events)
if (roundProblems.length > 0) { rmSync(staging, { recursive: true, force: true }); console.error('refusing to write: round-trip verification failed'); process.exit(1) }
const backup = logPath + '.before-repair'
copyFileSync(logPath, backup)
try {
  renameSync(compressed, logPath)
} catch (error) {
  rmSync(staging, { recursive: true, force: true })
  console.error('replace failed (is DSH holding the log open?): ' + (error as Error).message)
  console.error('original untouched; backup at ' + backup)
  process.exit(1)
}
rmSync(staging, { recursive: true, force: true })
const after = splitLog(decompress(logPath))
console.log('written: ' + logPath + ' (' + after.events.length + ' events)')
console.log('backup: ' + backup)
console.log(await verifyWithDsh(after.header, after.events))
