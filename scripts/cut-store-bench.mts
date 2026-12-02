// Cut-point store benchmark: the full read -> parse -> validate -> mutate -> write -> rename path.
//
// Run: node scripts/cut-store-bench.mts [--sizes 100,500,2000,5000] [--iterations 25]
//
// The point is a capacity decision, not a micro-optimization: the command path loads a
// snapshot once and passes it to saveCut, so the benchmark measures that path as well as
// the store's own read-modify-write, and records the machine it ran on
// (docs/05-implementation-and-tests.md, cut point storage section).
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { arch, cpus, platform, release, tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearCut, loadCuts, saveCut, snapshotOf } from '../src/cut-store.ts'
import type { CutPoint } from '../src/cut-store.ts'

/** One cut point, small on purpose: the file's size comes from the Session count. */
function cutOf(index: number): CutPoint {
  return {
    afterMessageId: 'message-' + String(index),
    droppedIds: ['dropped-' + String(index) + '-1', 'dropped-' + String(index) + '-2'],
    turn: index,
    keptMessages: index + 1,
    droppedMessages: 2,
    createdAt: '2026-01-01T00:00:00.000Z',
  }
}

/** A representative cut-point file with `size` Sessions. */
function buildFile(size: number): string {
  const cuts: Record<string, CutPoint> = {}
  for (let index = 0; index < size; index += 1) cuts['session-' + String(index)] = cutOf(index)
  return JSON.stringify({ version: 1, cuts }, null, 0)
}

/** Milliseconds for one operation. */
function duration(operation: () => void): number {
  const started = process.hrtime.bigint()
  operation()
  return Number(process.hrtime.bigint() - started) / 1e6
}

/** p50 and p95 of a sorted sample. */
function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))
  return sorted[index]
}

/** Rounded to three decimals, for a stable table. */
function ms(value: number): string {
  return value.toFixed(3)
}

/** Bytes as a human-readable size. */
function bytes(value: number): string {
  if (value < 1024) return String(value) + ' B'
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KiB'
  return (value / (1024 * 1024)).toFixed(2) + ' MiB'
}

/** Read one argument value, e.g. --sizes 100,500. */
function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf('--' + name)
  const value: string | undefined = index >= 0 ? process.argv[index + 1] : undefined
  return value === undefined || value === '' ? fallback : value
}

const sizes = arg('sizes', '100,500,2000,5000').split(',').map((value) => Number(value.trim())).filter((value) => Number.isFinite(value) && value > 0)
const iterations = Math.max(3, Math.min(200, Number(arg('iterations', '25')) || 25))
assert.ok(sizes.length > 0, 'no sizes to measure')

const root = mkdtempSync(join(tmpdir(), 'cut-store-bench-'))
console.log('cut store benchmark · Node ' + process.version + ' · ' + platform() + ' ' + release() + ' ' + arch()
  + ' · ' + String(cpus().length) + ' cpu(s) · tmpdir ' + root
  + ' · ' + String(iterations) + ' iteration(s) per size')
console.log('sessions | file | load p50 / p95 | save with snapshot p50 / p95 | save reading itself p50 / p95 | clear p50 | heap Δ')

let worstP95 = 0
for (const size of sizes) {
  const file = join(root, 'cuts-' + String(size) + '.json')
  writeFileSync(file, buildFile(size))
  const fileBytes = statSync(file).size
  const target = 'session-0'
  const loads: number[] = []
  const withSnapshot: number[] = []
  const selfReading: number[] = []
  const clears: number[] = []
  const heapBefore = process.memoryUsage().heapUsed
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const next = cutOf(iteration)
    loads.push(duration(() => { snapshotOf(loadCuts(file)) }))
    const base = snapshotOf(loadCuts(file))
    withSnapshot.push(duration(() => { saveCut(file, target, next, base) }))
    selfReading.push(duration(() => { saveCut(file, target, next) }))
    if (iteration === 0) {
      const snapshot = snapshotOf(loadCuts(file))
      clears.push(duration(() => { clearCut(file, target, snapshot) }))
      saveCut(file, target, next) // restore the Session the clear removed
    }
  }
  const heapAfter = process.memoryUsage().heapUsed
  loads.sort((left, right) => left - right)
  withSnapshot.sort((left, right) => left - right)
  selfReading.sort((left, right) => left - right)
  const p95 = percentile(withSnapshot, 0.95)
  worstP95 = Math.max(worstP95, p95)
  console.log(String(size).padStart(8) + ' | ' + bytes(fileBytes).padStart(8)
    + ' | ' + ms(percentile(loads, 0.5)).padStart(7) + ' / ' + ms(percentile(loads, 0.95)).padStart(7)
    + ' | ' + ms(percentile(withSnapshot, 0.5)).padStart(7) + ' / ' + ms(p95).padStart(7)
    + ' | ' + ms(percentile(selfReading, 0.5)).padStart(7) + ' / ' + ms(percentile(selfReading, 0.95)).padStart(7)
    + ' | ' + ms(clears[0] ?? 0).padStart(7)
    + ' | ' + bytes(Math.max(0, heapAfter - heapBefore)))
  // Invariants: the count survives every write, and no staging or lock file is left behind.
  const status = loadCuts(file)
  assert.equal(status.kind, 'valid', 'file must stay valid after the run')
  if (status.kind !== 'valid') throw new Error('unreachable')
  assert.equal(Object.keys(status.cuts).length, size, 'no Session may be lost')
}

// No staging file, no lock directory may survive a benchmark run.
const survivors = readdirSync(root).filter((name) => !/^cuts-[0-9]+\.json$/.test(name))
assert.deepEqual(survivors, [], 'staging or lock files survived the benchmark')
rmSync(root, { recursive: true, force: true })

console.log('worst save-with-snapshot p95: ' + ms(worstP95) + ' ms')
console.log(worstP95 < 100
  ? 'verdict: a single state file is sufficient at these sizes; no sharding evidence, and none is proposed.'
  : 'verdict: the single state file is measurably slow at these sizes; record the numbers before proposing sharding, migration and rollback.')
