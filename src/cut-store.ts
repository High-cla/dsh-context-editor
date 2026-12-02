/**
 * Durable cut points, one per Session.
 *
 * A cut point is the boundary the user clicked plus the exact message ids the
 * request-side filter must drop. It is the only state this plugin owns: the Session
 * log is never written, because the V4 format has no legal place for a silent
 * surface removal at idle time (docs/09-manual-prune-button.md §为什么日志不参与).
 *
 * Reads are status-bearing (docs/05-implementation-and-tests.md §3 cut point 存储): a damaged
 * file, an unknown version and an I/O error are never turned into an empty state,
 * because the next save would overwrite the only copy. Writes take a per-file lock and
 * a unique staging name so two Sessions saving at once cannot lose each other.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** One recorded cut. */
export interface CutPoint {
  /** The model-visible message the user clicked; kept for reporting. */
  readonly afterMessageId: string
  /** Ids removed from every later request of this Session. */
  readonly droppedIds: readonly string[]
  /** Turn that message belongs to, when the log still resolves it. */
  readonly turn?: number
  /** Model-visible messages kept and dropped when the cut was recorded. */
  readonly keptMessages: number
  readonly droppedMessages: number
  /** ISO timestamp of the click. */
  readonly createdAt: string
}

/** On-disk shape. */
export interface CutFile {
  readonly version: 1
  readonly cuts: Readonly<Record<string, CutPoint>>
}

/** The only file version this build can read and write. */
export const CUT_FILE_VERSION = 1

/** The shortest message id the plugin accepts. */
export const MIN_MESSAGE_ID_LENGTH = 1

/** How long a lock directory may stay behind before it is treated as abandoned. */
const LOCK_STALE_MS = 30_000

/** How long a write waits for another writer before refusing (tests shorten it). */
function lockTimeoutMs(): number {
  const configured = Number(process.env.DSH_CUT_LOCK_TIMEOUT_MS ?? '')
  return Number.isFinite(configured) && configured > 0 ? configured : 2_000
}

/** What a read found, without ever guessing. */
export type CutStoreStatus =
  | { readonly kind: 'missing'; readonly cuts: Readonly<Record<string, CutPoint>> }
  | { readonly kind: 'valid'; readonly cuts: Readonly<Record<string, CutPoint>> }
  | { readonly kind: 'invalid'; readonly reason: string }
  | { readonly kind: 'unsupported-version'; readonly reason: string }
  | { readonly kind: 'unreadable'; readonly reason: string }

/** A refused read or write, with the state that caused it. */
export class CutStoreError extends Error {
  /** Which status made the operation unsafe. */
  readonly code: 'invalid' | 'unsupported-version' | 'unreadable' | 'locked'
  constructor(code: CutStoreError['code'], message: string) {
    super(message)
    this.name = 'CutStoreError'
    this.code = code
  }
}

/** Where cut points live when the profile does not choose a file. */
export function defaultCutFile(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DSH_HOME?.trim()
  return join(home !== undefined && home !== '' ? home : join(homedir(), '.dsh'), 'context-editor', 'cuts.json')
}

function textOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

type ParsedCut = { readonly ok: true; readonly cut: CutPoint } | { readonly ok: false; readonly reason: string }

/** Coerce one stored entry; only absent optional fields are tolerated. */
function parseCut(value: unknown): ParsedCut {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: false, reason: 'not an object' }
  const point = value as Record<string, unknown>
  const boundary = point.afterMessageId
  if (typeof boundary !== 'string' || boundary.length < MIN_MESSAGE_ID_LENGTH) return { ok: false, reason: 'afterMessageId is not a message id' }
  let droppedIds: string[] = []
  if (point.droppedIds !== undefined) {
    if (!Array.isArray(point.droppedIds)) return { ok: false, reason: 'droppedIds is not an array' }
    for (const id of point.droppedIds) {
      if (typeof id !== 'string' || id.length < MIN_MESSAGE_ID_LENGTH) return { ok: false, reason: 'droppedIds carries a non-id entry' }
      droppedIds.push(id)
    }
    droppedIds = [...new Set(droppedIds)]
  }
  const numberOr = (candidate: unknown, fallback: number): number | undefined => {
    if (candidate === undefined) return fallback
    return typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0 ? candidate : undefined
  }
  const kept = numberOr(point.keptMessages, 0)
  const dropped = numberOr(point.droppedMessages, droppedIds.length)
  if (kept === undefined) return { ok: false, reason: 'keptMessages is not a count' }
  if (dropped === undefined) return { ok: false, reason: 'droppedMessages is not a count' }
  let turn: number | undefined
  if (point.turn !== undefined) {
    if (typeof point.turn !== 'number' || !Number.isFinite(point.turn)) return { ok: false, reason: 'turn is not a number' }
    turn = point.turn
  }
  const createdAt = point.createdAt
  if (createdAt !== undefined && typeof createdAt !== 'string') return { ok: false, reason: 'createdAt is not a timestamp' }
  return {
    ok: true,
    cut: {
      afterMessageId: boundary,
      droppedIds,
      ...(turn === undefined ? {} : { turn }),
      keptMessages: kept,
      droppedMessages: dropped,
      createdAt: createdAt ?? '',
    },
  }
}

/**
 * Read the whole file without interpreting damage as emptiness.
 * @param file - absolute path.
 * @returns the status, with the parsed cuts when they are usable.
 */
export function loadCuts(file: string): CutStoreStatus {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing', cuts: {} }
    return { kind: 'unreadable', reason: textOf(error) }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { kind: 'invalid', reason: 'not JSON: ' + textOf(error) }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'invalid', reason: 'not a JSON object' }
  const record = parsed as Record<string, unknown>
  if (record.version === undefined) return { kind: 'invalid', reason: 'no version field' }
  if (record.version !== CUT_FILE_VERSION) {
    const shown = typeof record.version === 'number' ? String(record.version) : JSON.stringify(record.version)
    return { kind: 'unsupported-version', reason: 'version ' + shown + ' is not the supported ' + String(CUT_FILE_VERSION) }
  }
  const cutsRaw = record.cuts
  if (cutsRaw === null || typeof cutsRaw !== 'object' || Array.isArray(cutsRaw)) return { kind: 'invalid', reason: 'cuts is not an object' }
  const cuts: Record<string, CutPoint> = {}
  for (const [sessionId, value] of Object.entries(cutsRaw as Record<string, unknown>)) {
    if (sessionId === '') return { kind: 'invalid', reason: 'an entry has an empty Session id' }
    const result = parseCut(value)
    if (!result.ok) return { kind: 'invalid', reason: 'entry ' + sessionId + ': ' + result.reason }
    cuts[sessionId] = result.cut
  }
  return { kind: 'valid', cuts }
}

/**
 * The usable snapshot of a read, or the reason the file must not be touched.
 * @param status - what loadCuts returned.
 * @returns the cuts that may be written back.
 * @throws CutStoreError for invalid, unsupported and unreadable states.
 */
export function snapshotOf(status: CutStoreStatus): CutFile {
  if (status.kind === 'missing' || status.kind === 'valid') return { version: CUT_FILE_VERSION, cuts: status.cuts }
  throw new CutStoreError(status.kind, 'the cut-point file is ' + status.kind + ' (' + status.reason + '); it is left untouched')
}

/**
 * One Session's cut.
 * @param file - absolute path.
 * @param sessionId - Session identity.
 * @returns the cut, or undefined when the file has none.
 * @throws CutStoreError when the file cannot be trusted.
 */
export function readCut(file: string, sessionId: string): CutPoint | undefined {
  const status = loadCuts(file)
  if (status.kind === 'missing') return undefined
  if (status.kind === 'valid') return status.cuts[sessionId]
  throw new CutStoreError(status.kind, 'the cut-point file at ' + file + ' is ' + status.kind + ' (' + status.reason + '); refusing to guess whether this Session has a cut')
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Run one read-modify-write under a per-file lock directory. */
function withFileLock<T>(file: string, run: () => T): T {
  const lockPath = file + '.lock'
  mkdirSync(dirname(file), { recursive: true })
  const deadline = Date.now() + lockTimeoutMs()
  for (;;) {
    try {
      mkdirSync(lockPath)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      let abandoned = false
      try {
        abandoned = Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS
      } catch {
        abandoned = true
      }
      if (abandoned) {
        rmSync(lockPath, { recursive: true, force: true })
        continue
      }
      if (Date.now() > deadline) {
        throw new CutStoreError('locked', 'another writer holds ' + lockPath + '; the cut point was not saved')
      }
      sleepSync(10)
    }
  }
  try {
    return run()
  } finally {
    rmSync(lockPath, { recursive: true, force: true })
  }
}

/** Write one snapshot through a unique staging file, then rename it into place. */
function writeAtomically(file: string, data: CutFile): void {
  mkdirSync(dirname(file), { recursive: true })
  const staging = file + '.' + String(process.pid) + '.' + randomUUID().slice(0, 8) + '.tmp'
  try {
    writeFileSync(staging, JSON.stringify(data, null, 2) + '\n', 'utf8')
    renameSync(staging, file)
  } catch (error) {
    rmSync(staging, { force: true })
    throw error
  }
}

/**
 * Store one cut, replacing any earlier cut for that Session.
 * @param file - absolute path.
 * @param sessionId - Session identity.
 * @param cut - recorded point.
 * @param base - snapshot read earlier in the same operation; re-read when omitted.
 * @returns the stored point.
 */
export function saveCut(file: string, sessionId: string, cut: CutPoint, base?: CutFile): CutPoint {
  return withFileLock(file, () => {
    const snapshot = base ?? snapshotOf(loadCuts(file))
    writeAtomically(file, { version: CUT_FILE_VERSION, cuts: { ...snapshot.cuts, [sessionId]: cut } })
    return cut
  })
}

/**
 * Drop one Session's cut.
 * @param file - absolute path.
 * @param sessionId - Session identity.
 * @param base - snapshot read earlier in the same operation; re-read when omitted.
 * @returns whether a cut was removed.
 */
export function clearCut(file: string, sessionId: string, base?: CutFile): boolean {
  return withFileLock(file, () => {
    const snapshot = base ?? snapshotOf(loadCuts(file))
    if (snapshot.cuts[sessionId] === undefined) return false
    const cuts: Record<string, CutPoint> = { ...snapshot.cuts }
    delete cuts[sessionId]
    writeAtomically(file, { version: CUT_FILE_VERSION, cuts })
    return true
  })
}
