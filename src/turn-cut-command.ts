/**
 * /context-prune — record where the model-visible context ends.
 *
 * The click never writes the Session log: it stores a cut point and installs a
 * request-side filter on the live Session, so every later provider request carries
 * the kept prefix only. docs/09-manual-prune-button.md carries the format evidence
 * for why an in-place log edit is impossible at idle time.
 */
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { charsOfMessage, estimateTokens, tokenLabel } from './adapters/token-estimate.ts'
import type { TokenMeterLike } from './adapters/token-estimate.ts'
import { defaultFilterRegistry } from './cut-filter.ts'
import type { CutFilterRegistry, MessageLike } from './cut-filter.ts'
import type { RestoreLog } from './restore-log.ts'
import { clearCut, loadCuts, saveCut, snapshotOf } from './cut-store.ts'
import type { CutFile, CutPoint, CutStoreStatus } from './cut-store.ts'
import { estimateCutCost } from './cache/cost-model.ts'
import type { ProviderPrices } from './cache/cost-model.ts'
import { probeBillionContext } from './adapters/billion-context.ts'
import type { BillionProbe } from './adapters/billion-context.ts'

/** Registered command name. */
export const CUT_COMMAND = 'context-prune'
/** The Session slice a cut reads. */
export interface CutSurface {
  readonly id?: string
  readonly log: readonly { readonly seq: number; readonly type: string; readonly data?: any }[]
  readonly surface: { readonly nodes: readonly number[] }
  readonly header?: { readonly id?: string }
  eventAt(seq: number): any
  deriveEventMessage(event: unknown): any
  deriveMessages(): readonly MessageLike[]
}

/** Host services the command needs. */
export interface CutCommandDeps {
  /** Claim the agent's idle phase; throws when the Session is busy. */
  runIdleWrite: (agent: unknown, task: (signal: AbortSignal) => Promise<unknown>) => Promise<unknown>
  /** Cut-point file for this profile. */
  cutFile: () => string
  /** The plugin's filter owner; omitted only by tests that drive the module registry. */
  registry?: CutFilterRegistry
  /** Last restore failure per Session, read by the status verb. */
  restoreLog?: RestoreLog
  /** Cut-point persistence; tests inject a failing writer. */
  store?: CutStore
  /** Host token meter, when the profile provides one; otherwise characters/4. */
  tokenMeter?: TokenMeterLike
  /** Optional price table; without it the cut is reported as unpriced. */
  cache?: { readonly prices?: ProviderPrices; readonly cacheTtlMs?: number }
  /** Read-only provider-ownership probe, informational only. */
  billionProbe?: (session: unknown) => BillionProbe
  /** Clock, injected for deterministic tests. */
  now?: () => Date
  /** Operation id length, in hex characters. */
  operationLength?: number
}

/**
 * The persistence operations the command needs, so a failed write stays testable.
 */
export interface CutStore {
  load(file: string): CutStoreStatus
  save(file: string, sessionId: string, cut: CutPoint, base?: CutFile): CutPoint
  clear(file: string, sessionId: string, base?: CutFile): boolean
}

/** The real store, used unless a caller injects one. */
const defaultStore: CutStore = { load: loadCuts, save: saveCut, clear: clearCut }

/** Restore the filter state that was live before a rolled-back write. */
function restoreFilter(registry: CutFilterRegistry, session: CutSurface, previous: CutPoint | undefined): void {
  if (previous === undefined) {
    registry.remove(session)
    return
  }
  registry.install(session, { afterMessageId: previous.afterMessageId, droppedIds: previous.droppedIds })
}

/** Text of a refusal or a failed write. */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Thousands-separated integer. */
function num(value: number | undefined): string {
  return typeof value === 'number' ? value.toLocaleString('en-US') : 'unknown'
}

/** Code points of one message list. */
function charsOf(messages: readonly MessageLike[]): number {
  let total = 0
  for (const message of messages) total += charsOfMessage(message)
  return total
}

/** Turn that owns one model-visible message, when the log still resolves it. */
export function turnOfMessage(session: CutSurface, messageId: string): number | undefined {
  let boundarySeq: number | undefined
  for (const seq of session.surface.nodes) {
    let message: { id?: unknown } | null = null
    try {
      message = session.deriveEventMessage(session.eventAt(seq))
    } catch {
      message = null
    }
    if (message !== null && message !== undefined && message.id === messageId) {
      boundarySeq = seq
      break
    }
  }
  if (boundarySeq === undefined) return undefined
  let turn: number | undefined
  for (const event of session.log) {
    if (event.seq > boundarySeq) break
    if (event.type === 'turn/start' && typeof event.data?.turn === 'number') turn = event.data.turn
  }
  return turn
}

/** Operation id: a short fingerprint of the cut that is stable across clicks. */
function operationId(sessionId: string, cut: CutPoint, length: number): string {
  const digest = createHash('sha256')
    .update(sessionId).update('\u0000')
    .update(cut.afterMessageId).update('\u0000')
    .update(String(cut.turn ?? '')).update('\u0000')
    .update(String(cut.keptMessages))
  return digest.digest('hex').slice(0, Math.max(4, length))
}

/** One refusal. */
function failure(text: string): CommandResult {
  return { kind: 'error', text }
}

/** Cost line; unpriced unless the profile supplies prices. */
function cacheLine(deps: CutCommandDeps, keptTokens: number, droppedTokens: number): string {
  const prices = deps.cache?.prices
  if (prices === undefined) return 'cache: not priced (no cache.prices in this profile); the cut still applies'
  const estimate = estimateCutCost({
    retainedTokens: keptTokens,
    removedTokens: droppedTokens,
    prices,
    cacheState: 'unknown',
  })
  return 'cache: retained ~' + num(estimate.retainedTokens) + ' token(s) re-read once at input price after the cut ('
    + estimate.confidence + '); dropped ~' + num(estimate.removedTokens) + ' token(s) per request'
}

/** The provider-ownership line; purely informational now that nothing is written. */
function billionLine(probe: BillionProbe | undefined): string | undefined {
  if (probe === undefined) return undefined
  const generation = probe.generation === undefined ? '' : ' · generation ' + probe.generation
  return 'billion-context: ' + probe.mode + generation + ' (informational; this plugin writes no provider or log state)'
}

/**
 * Read-only diagnostic for one Session: live filter, stored cut, and whether they agree.
 * @param deps - host services (the file and restore log are read, never written).
 * @param session - the invoking Session.
 * @param sessionId - Session identity.
 * @param registry - the filter owner.
 * @returns the report, one fact per line, without message text or id lists.
 */
function statusText(deps: CutCommandDeps, session: CutSurface, sessionId: string, registry: CutFilterRegistry, store: CutStore): string {
  const lines: string[] = []
  const live = registry.get(session)
  if (live === undefined) {
    lines.push('filter: not installed on this Session (no request filter is active)')
  } else {
    lines.push('filter: installed · boundary ' + live.afterMessageId
      + ' · dropping ' + num(live.droppedIds.length) + ' recorded id(s)')
    const stats = live.stats
    lines.push('request stats: ' + num(stats.applications) + ' application(s) · last kept ' + num(stats.lastKept)
      + ' · last dropped ' + num(stats.lastDropped) + ' · last missing ' + num(stats.lastMissing)
      + ' · fully stale ' + num(stats.staleReads) + ' · partially stale ' + num(stats.partialStaleReads))
  }
  const status = store.load(deps.cutFile())
  const stored = status.kind === 'missing' || status.kind === 'valid' ? status.cuts[sessionId] : undefined
  if (status.kind === 'missing' || status.kind === 'valid') {
    lines.push('stored state: ' + status.kind + ' · ' + deps.cutFile())
  } else {
    lines.push('stored state: ' + status.kind + ' · ' + deps.cutFile() + ' — ' + status.reason)
  }
  if (stored === undefined) {
    lines.push('stored cut: none for this Session')
  } else {
    lines.push('stored cut: boundary ' + stored.afterMessageId + ' · dropping ' + num(stored.droppedIds.length)
      + ' recorded id(s) · recorded at ' + (stored.createdAt === '' ? 'unknown' : stored.createdAt))
  }
  if (status.kind !== 'missing' && status.kind !== 'valid') {
    lines.push('consistency: not comparable — the cut-point file is ' + status.kind)
  } else if (live === undefined && stored === undefined) {
    lines.push('consistency: nothing is set for this Session')
  } else if (live === undefined) {
    lines.push('consistency: stored only — the file has a cut and no filter is installed yet (installed on the next request, or run truncate again)')
  } else if (stored === undefined) {
    lines.push('consistency: mismatch — a live filter exists but the file records no cut for this Session')
  } else if (live.afterMessageId !== stored.afterMessageId) {
    lines.push('consistency: mismatch — boundary differs (live ' + live.afterMessageId + ' · stored ' + stored.afterMessageId + ')')
  } else if (live.droppedIds.join('\u0000') !== stored.droppedIds.join('\u0000')) {
    lines.push('consistency: mismatch — the recorded id sets differ (' + num(live.droppedIds.length) + ' live · ' + num(stored.droppedIds.length) + ' stored)')
  } else {
    lines.push('consistency: consistent — the live filter matches the stored cut')
  }
  const failure = deps.restoreLog?.failure(sessionId)
  if (failure !== undefined) lines.push('last restore failure: ' + failure)
  lines.push('status is read-only: nothing was installed, repaired or written')
  return lines.join('\n')
}
/**
 * Build the command definition.
 * @param deps - host services.
 */
export function createCutCommand(deps: CutCommandDeps): {
  readonly name: string
  readonly description: string
  readonly recordInput: boolean
  readonly handler: (invocation: CommandInvocation) => Promise<CommandResult>
} {
  return {
    name: CUT_COMMAND,
    description: 'Cut the model-visible context after a completed message (the transcript keeps everything).',
    recordInput: true,
    async handler(invocation: CommandInvocation): Promise<CommandResult> {
      const words = String((invocation as unknown as { rawInput?: string }).rawInput ?? '').trim().split(/\s+/).filter(Boolean)
      const verb = words[0] ?? ''
      const argument = words[1] ?? ''
      const agent = invocation.agent as unknown as { session?: CutSurface }
      const session = agent.session
      if (session === undefined || typeof session.deriveMessages !== 'function') {
        return failure('this invocation has no Session to cut; nothing was changed.')
      }
      const sessionId = typeof session.id === 'string' && session.id !== '' ? session.id : session.header?.id
      if (sessionId === undefined) return failure('this Session exposes no id; refusing so a cut point cannot leak into another Session.')
      const registry = deps.registry ?? defaultFilterRegistry
      const store = deps.store ?? defaultStore

      if (verb === 'status') {
        // Read-only: no gate, no install, no repair, no write.
        return { kind: 'success', text: statusText(deps, session, sessionId, registry, store) }
      }

      if (verb === 'clear') {
        // clear mutates the same two states as a cut, so it takes the same gate:
        // changing the filter while a turn is running is exactly the race the gate exists for.
        try {
          return await deps.runIdleWrite(agent, async (): Promise<CommandResult> => {
            // One read per operation: the same snapshot decides the refusal and seeds the write.
            let snapshot: CutFile
            try {
              snapshot = snapshotOf(store.load(deps.cutFile()))
            } catch (error) {
              return failure('nothing was changed: ' + reasonOf(error))
            }
            const previous = snapshot.cuts[sessionId]
            if (previous === undefined && registry.get(session) === undefined) {
              return failure('no cut point is set for this Session; nothing was changed.')
            }
            registry.remove(session)
            try {
              store.clear(deps.cutFile(), sessionId, snapshot)
            } catch (error) {
              restoreFilter(registry, session, previous)
              return failure('could not clear ' + deps.cutFile() + '; the live filter was restored so this Session keeps its previous state: ' + reasonOf(error))
            }
            deps.restoreLog?.forget(sessionId)
            return { kind: 'success', text: 'cut cleared for this Session; later requests carry the full model-visible history again' }
          }) as CommandResult
        } catch (error) {
          return failure(reasonOf(error))
        }
      }
      if (verb !== 'truncate-message' || argument === '') {
        return failure('usage: /context-prune truncate-message <assistantMessageId> | /context-prune clear | /context-prune status')
      }

      try {
        return await deps.runIdleWrite(agent, async (): Promise<CommandResult> => {
          const messages = session.deriveMessages() as readonly MessageLike[]
          const index = messages.findIndex((message) => message !== null && typeof message === 'object' && message.id === argument)
          if (index < 0) {
            return failure('no model-visible message with id ' + argument + ' is in this Session; nothing was changed.')
          }
          const kept = messages.slice(0, index + 1)
          const dropped = messages.slice(index + 1)
          if (dropped.length === 0) {
            return failure('that message is already the last model-visible message in this Session; nothing was changed.')
          }
          const droppedIds: string[] = []
          for (const message of dropped) {
            const id = message !== null && typeof message === 'object' ? (message as { id?: unknown }).id : undefined
            if (typeof id !== 'string' || id === '') {
              return failure('a message after the boundary carries no id, so the cut could not be made exact; nothing was changed.')
            }
            droppedIds.push(id)
          }
          const keptChars = charsOf(kept)
          const droppedChars = charsOf(dropped)
          // Both sides are estimated the same way, and the receipt says which way.
          const keptTokens = estimateTokens(kept, deps.tokenMeter)
          const droppedTokens = estimateTokens(dropped, deps.tokenMeter)
          const cut: CutPoint = {
            afterMessageId: argument,
            droppedIds,
            ...(turnOfMessage(session, argument) === undefined ? {} : { turn: turnOfMessage(session, argument) }),
            keptMessages: kept.length,
            droppedMessages: dropped.length,
            createdAt: (deps.now?.() ?? new Date()).toISOString(),
          }
          // Memory first, disk second: the filter is what the model sees, and a cut that
          // reached the disk without a live filter would silently stop applying. Both
          // writes are rolled back to the previous state when the later one fails.
          let snapshot: CutFile
          try {
            snapshot = snapshotOf(store.load(deps.cutFile()))
          } catch (error) {
            return failure('nothing was changed: ' + reasonOf(error))
          }
          const previous = snapshot.cuts[sessionId]
          registry.install(session, { afterMessageId: argument, droppedIds })
          const probe = session.deriveMessages() as readonly MessageLike[]
          if (probe.length !== kept.length) {
            restoreFilter(registry, session, previous)
            return failure('the request filter did not take effect ('
              + String(probe.length) + ' message(s) instead of ' + String(kept.length) + '); nothing was changed.')
          }
          try {
            store.save(deps.cutFile(), sessionId, cut, snapshot)
          } catch (error) {
            restoreFilter(registry, session, previous)
            return failure('could not persist the cut point at ' + deps.cutFile() + '; the live filter was rolled back so this Session keeps its previous state: ' + reasonOf(error))
          }
          deps.restoreLog?.forget(sessionId)
          const lines = [
            'cut point set after ' + (cut.turn === undefined ? 'the message' : 'turn ' + String(cut.turn)) + ' · boundary message ' + argument,
            'kept ' + num(kept.length) + ' model-visible message(s) · approximately ' + num(keptChars) + ' characters (~' + num(keptTokens.tokens) + ' tokens, ' + tokenLabel(keptTokens.source) + ')',
            'dropped ' + num(dropped.length) + ' message(s) after it · approximately ' + num(droppedChars) + ' characters (~' + num(droppedTokens.tokens) + ' tokens, ' + tokenLabel(droppedTokens.source) + ') — every later request in this Session omits exactly these messages, and anything you send afterwards is never dropped',
            'the stored log is untouched: nothing was appended or replaced, so reload, forking and the other plugins stay unaffected',
            'the GUI transcript keeps every message (DSH cannot delete transcript text in place; a session fork is the only way)',
            'cut point: ' + deps.cutFile() + ' (this Session only; /context-prune clear removes it)',
            cacheLine(deps, keptTokens.tokens, droppedTokens.tokens),
            ...(deps.billionProbe === undefined ? [] : [billionLine(deps.billionProbe(session)) ?? '']),
            'operation ' + operationId(sessionId, cut, deps.operationLength ?? 16),
          ].filter((line) => line !== '')
          return { kind: 'success', text: lines.join('\n') }
        }) as CommandResult
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error))
      }
    },
  }
}

/** Local import kept at the bottom so the module reads top-down. */
import { createHash } from 'node:crypto'
