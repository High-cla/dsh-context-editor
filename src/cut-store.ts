/**
 * Durable cut points, one per Session.
 *
 * A cut point is the boundary the user clicked plus the exact message ids that
 * request-side filter must drop. It is the only state this plugin owns: the Session
 * log is never written, because the V4 format has no legal place for a silent
 * surface removal at idle time (docs/09-manual-prune-button.md §为什么日志不参与).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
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
  readonly cuts: Record<string, CutPoint>
}

/** Where cut points live when the profile does not choose a file. */
export function defaultCutFile(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DSH_HOME?.trim()
  return join(home !== undefined && home !== '' ? home : join(homedir(), '.dsh'), 'context-editor', 'cuts.json')
}

/** Coerce one stored entry, dropping anything unusable. */
function parseCut(value: unknown): CutPoint | undefined {
  const point = value as Partial<CutPoint> | undefined
  if (point === undefined || typeof point !== 'object' || point === null) return undefined
  if (typeof point.afterMessageId !== 'string' || point.afterMessageId === '') return undefined
  const droppedIds = Array.isArray(point.droppedIds) ? point.droppedIds.filter((id): id is string => typeof id === 'string' && id !== '') : []
  return {
    afterMessageId: point.afterMessageId,
    droppedIds,
    ...(typeof point.turn === 'number' ? { turn: point.turn } : {}),
    keptMessages: typeof point.keptMessages === 'number' ? point.keptMessages : 0,
    droppedMessages: typeof point.droppedMessages === 'number' ? point.droppedMessages : droppedIds.length,
    createdAt: typeof point.createdAt === 'string' ? point.createdAt : '',
  }
}

/**
 * Read the cut file, tolerating an absent or damaged file.
 * @param file - absolute path.
 * @returns the parsed file, or an empty one.
 */
export function readCuts(file: string): CutFile {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<CutFile>
    const cuts = parsed.cuts
    if (cuts === null || typeof cuts !== 'object' || Array.isArray(cuts)) return { version: 1, cuts: {} }
    const clean: Record<string, CutPoint> = {}
    for (const [sessionId, cut] of Object.entries(cuts)) {
      const point = parseCut(cut)
      if (point !== undefined) clean[sessionId] = point
    }
    return { version: 1, cuts: clean }
  } catch {
    return { version: 1, cuts: {} }
  }
}

/** One Session's cut, when it has one. */
export function readCut(file: string, sessionId: string): CutPoint | undefined {
  return readCuts(file).cuts[sessionId]
}

/**
 * Store one cut, replacing any earlier cut for that Session.
 * @param file - absolute path.
 * @param sessionId - Session identity.
 * @param cut - recorded point.
 * @returns the stored point.
 */
export function saveCut(file: string, sessionId: string, cut: CutPoint): CutPoint {
  const current = readCuts(file)
  const next: CutFile = { version: 1, cuts: { ...current.cuts, [sessionId]: cut } }
  mkdirSync(dirname(file), { recursive: true })
  const staging = file + '.tmp'
  writeFileSync(staging, JSON.stringify(next, null, 2) + '\n', 'utf8')
  renameSync(staging, file)
  return cut
}

/**
 * Drop one Session's cut.
 * @param file - absolute path.
 * @param sessionId - Session identity.
 * @returns whether a cut was removed.
 */
export function clearCut(file: string, sessionId: string): boolean {
  const current = readCuts(file)
  if (current.cuts[sessionId] === undefined) return false
  const cuts = { ...current.cuts }
  delete cuts[sessionId]
  mkdirSync(dirname(file), { recursive: true })
  const staging = file + '.tmp'
  writeFileSync(staging, JSON.stringify({ version: 1, cuts } satisfies CutFile, null, 2) + '\n', 'utf8')
  renameSync(staging, file)
  return true
}
