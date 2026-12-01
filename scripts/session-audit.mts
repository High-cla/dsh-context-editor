#!/usr/bin/env node
// Audit every stored session log against the installed V4 relationships validator.
// Read-only. Reports, per log: validator verdict plus this plugin's two damage classes.
// Usage: node scripts/session-audit.mts [sessions root] [--all]
import { execFileSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const DSH_INSTALL = process.env.DSH_INSTALL ?? 'C:/Users/11/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'
const NEEDS_STEP = new Set(['system/message', 'developer/message', 'assistant/attempt'])
const SURFACE = new Set(['system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result'])
const TOLERATED = new Set(['step/start', 'step/end'])

const root = process.argv.slice(2).find((a) => !a.startsWith('--')) ?? 'C:/Users/11/.dsh/sessions'

const fmt = await import(pathToFileURL(join(DSH_INSTALL, 'dsh-session-format-v3-to-v4', 'lib', 'index.js')).href)
const sessionLib = await import(pathToFileURL(join(DSH_INSTALL, 'dsh-session', 'lib', 'index.js')).href)

function logs(under: string): string[] {
  const out: string[] = []
  const readable = (candidate: string): boolean => {
    try { return statSync(candidate).size > 0 } catch { return false }
  }
  for (const child of readdirSync(under, { withFileTypes: true })) {
    if (!child.isDirectory()) continue
    const childDir = join(under, child.name)
    // A project directory holds session directories; a session directory holds the log itself.
    const direct = join(childDir, 'session.v4.jsonl.zstd')
    if (readable(direct)) { out.push(direct); continue }
    let entries
    try { entries = readdirSync(childDir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const candidate = join(childDir, entry.name, 'session.v4.jsonl.zstd')
      if (readable(candidate)) out.push(candidate)
    }
  }
  return out
}

function parse(path: string): { header: any; events: any[] } {
  const text = execFileSync('zstd', ['-dc', path], { maxBuffer: 1 << 30 }).toString('utf8')
  const rows = text.split(/\r?\n/).filter((line) => line.trim() !== '')
  const header = JSON.parse(rows[0])
  const events = rows.slice(1).map((row) => JSON.parse(row))
  return { header, events }
}

function damageClasses(events: any[]): string[] {
  const found: string[] = []
  let turn: number | null = null
  let step: number | null = null
  for (const event of events) {
    const t = typeof event.data?.turn === 'number' ? event.data.turn : null
    const s = typeof event.data?.step === 'number' ? event.data.step : null
    if (event.type === 'turn/start') { turn = t; step = null; continue }
    if (event.type === 'turn/end') { turn = null; step = null; continue }
    if (event.type === 'step/start') { step = s; continue }
    if (event.type === 'step/end') { step = null; continue }
    if (!SURFACE.has(event.type)) continue
    if (event.surfaceOp?.op !== 'replace') continue
    if (!NEEDS_STEP.has(event.type)) continue
    if (turn === null || step === null || t !== turn || s !== step) found.push('out-of-bracket replacement at seq ' + event.seq)
  }
  for (let i = 0; i < events.length; i++) {
    if (events[i].type !== 'turn/start') continue
    const turnNumber = events[i].data?.turn
    let end = -1
    for (let j = i + 1; j < events.length; j++) {
      if (events[j].type === 'turn/end' && events[j].data?.turn === turnNumber) { end = j; break }
      if (events[j].type === 'turn/start') break
    }
    if (end < 0) continue
    const inner = events.slice(i + 1, end)
    const replacements = inner.filter((e) => e.surfaceOp?.op === 'replace')
    const foreign = inner.filter((e) => !TOLERATED.has(e.type) && e.surfaceOp?.op !== 'replace')
    if (replacements.length === 1 && foreign.length === 0) found.push('synthetic turn ' + String(turnNumber) + ' at seq ' + String(events[i].seq) + '-' + String(events[end].seq))
  }
  return found
}

function firstFailingSeq(header: any, events: any[]): number | undefined {
  const check = (count: number): string | undefined => {
    try {
      fmt.assertReleasedV4Relationships({ header, inheritedEventCount: 0, events: events.slice(0, count) }, sessionLib.KNOWN_SESSION_EVENT_TYPES)
      return undefined
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }
  if (check(events.length) === undefined) return undefined
  let low = 1
  let high = events.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (check(mid) === undefined) low = mid + 1
    else high = mid
  }
  return high - 1
}

/**
 * Expand the log's range-encoded seq lists (`[[a,b],c]` means a..b then c).
 * dsh-session writes ranges (lib/index.js:1029 encodeSeqRanges) and its loader expands
 * them (:1047 decodeSeqRanges) before validating; comparing raw ranges reports
 * 'sourceEventSeqs omit a shadowed surface node' for logs that load fine.
 */
function expandSeqs(value: unknown): unknown {
  if (!Array.isArray(value)) return value
  const out: number[] = []
  for (const item of value) {
    if (Array.isArray(item) && item.length === 2 && typeof item[0] === 'number' && typeof item[1] === 'number') {
      for (let seq = item[0]; seq <= item[1]; seq++) out.push(seq)
    } else if (typeof item === 'number') out.push(item)
    else return value
  }
  return out
}

function expandEvent(event: any): any {
  const next = { ...event }
  if (next.sourceEventSeqs !== undefined) next.sourceEventSeqs = expandSeqs(next.sourceEventSeqs)
  if (next.data !== null && typeof next.data === 'object') {
    const data: any = { ...next.data }
    for (const [key, value] of Object.entries(data)) if (/Seqs$/.test(key)) data[key] = expandSeqs(value)
    next.data = data
  }
  return next
}

const files = logs(root)
let broken = 0
let legacy = 0
const details: string[] = []
for (const file of files) {
  let parsed
  try { parsed = parse(file) } catch (error) { broken += 1; details.push('UNREADABLE ' + file + ' · ' + (error as Error).message); continue }
  parsed.events = parsed.events.map(expandEvent)
  const { type: _physical, ...logical } = parsed.header
  // A seeded (forked) log inherits a prefix; the loader knows that count and this tool does not,
  // so both plausible boundaries are tried before a log is called broken (same rule as session-log-repair).
  let verdict = 'OK'
  const verdicts: string[] = []
  for (const boundary of [0, parsed.events.length]) {
    try {
      fmt.assertReleasedV4Relationships({ header: logical, inheritedEventCount: boundary, events: parsed.events }, sessionLib.KNOWN_SESSION_EVENT_TYPES)
      verdict = 'OK'
      break
    } catch (error) {
      verdict = error instanceof Error ? error.message : String(error)
      verdicts.push('boundary ' + String(boundary) + ': ' + verdict)
    }
  }
  if (verdicts.length === 2) verdict = verdicts.join(' | ')
  const classes = damageClasses(parsed.events)
  if (classes.length > 0) legacy += 1
  if (verdict !== 'OK' || classes.length > 0) {
    if (verdict !== 'OK') broken += 1
    let failing: number | undefined
    if (verdict !== 'OK') failing = firstFailingSeq(logical, parsed.events)
    const event = failing === undefined ? undefined : parsed.events[failing]
    details.push(file.replace(root + '/', '').replace(/\\/g, '/') + '\n    validator: ' + verdict
      + (failing === undefined ? '' : '\n    first failing seq: ' + String(failing) + ' (' + String(event?.type) + ', turn ' + String(event?.data?.turn ?? '-') + ', source ' + String(event?.data?.source?.kind ?? '-') + ')')
      + (classes.length > 0 ? '\n    classes: ' + classes.join('; ') : ''))
  }
}
console.log('scanned ' + files.length + ' session log(s) under ' + root)
console.log('validator failures: ' + broken + ' · logs with this plugin\'s damage classes: ' + legacy)
for (const line of details) console.log('  ' + line)
if (broken > 0) process.exitCode = 1
