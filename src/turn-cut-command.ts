/**
 * /context-prune — record where the model-visible context ends.
 *
 * The click never writes the Session log: it stores a cut point and installs a
 * request-side filter on the live Session, so every later provider request carries
 * the kept prefix only. docs/09-manual-prune-button.md carries the format evidence
 * for why an in-place log edit is impossible at idle time.
 *
 * This module is orchestration only: parsing is `parseCommandInput`, selection is
 * `selectCut` in ./cut-point.ts, and every printed line is built in ./receipt.ts.
 */
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { TokenMeterLike } from './adapters/token-estimate.ts'
import { defaultFilterRegistry } from './cut-filter.ts'
import type { CutFilterRegistry } from './cut-filter.ts'
import type { RestoreLog } from './restore-log.ts'
import { clearCut, loadCuts, saveCut, snapshotOf } from './cut-store.ts'
import type { CutFile, CutPoint, CutStoreStatus } from './cut-store.ts'
import type { ProviderPrices } from './cache/cost-model.ts'
import type { BillionProbe } from './adapters/billion-context.ts'
import { asCutSurface, deriveHistory, selectCut } from './cut-point.ts'
import type { CutSurface } from './cut-point.ts'
import { cutReceipt, statusReport } from './receipt.ts'

/** Registered command name. */
export const CUT_COMMAND = 'context-prune'

export type { CutSurface }

/** Every accepted invocation, or the reason it was rejected. */
export type ParsedCommand =
  | { readonly kind: 'status'; readonly argument: '' }
  | { readonly kind: 'clear'; readonly argument: '' }
  | { readonly kind: 'truncate'; readonly argument: string }
  | { readonly kind: 'usage'; readonly reason: string }

/** Printed when the input does not parse. */
export const COMMAND_USAGE = 'usage: /context-prune truncate-message <assistantMessageId> | /context-prune clear | /context-prune status'

/**
 * Parse one raw command line.
 * @param rawInput - everything the user typed after the command name.
 * @returns the verb and its single argument, or a usage refusal.
 */
export function parseCommandInput(rawInput: unknown): ParsedCommand {
  const words = (typeof rawInput === 'string' ? rawInput : '').trim().split(/\s+/).filter((word) => word !== '')
  const verb: string | undefined = words[0]
  if (verb === undefined) return { kind: 'usage', reason: 'no subcommand was given.' }
  const rest = words.slice(1)
  if (verb === 'status' || verb === 'clear') {
    if (rest.length > 0) return { kind: 'usage', reason: verb + ' takes no arguments.' }
    return verb === 'status' ? { kind: 'status', argument: '' } : { kind: 'clear', argument: '' }
  }
  if (verb === 'truncate-message') {
    if (rest.length === 0) return { kind: 'usage', reason: 'truncate-message needs the id of the message to cut after.' }
    if (rest.length > 1) return { kind: 'usage', reason: 'truncate-message takes exactly one message id.' }
    return { kind: 'truncate', argument: rest[0] }
  }
  return { kind: 'usage', reason: 'unknown subcommand \u201C' + verb + '\u201D.' }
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
  cache?: { readonly prices?: ProviderPrices }
  /** Read-only provider-ownership probe, informational only. */
  billionProbe?: (session: unknown) => BillionProbe
  /** Clock, injected for deterministic tests. */
  now?: () => Date
  /** Operation id length, in hex characters. */
  operationLength?: number
}

/** The persistence operations the command needs, so a failed write stays testable. */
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

/** One refusal. */
function failure(text: string): CommandResult {
  return { kind: 'error', text }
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
      const parsed = parseCommandInput((invocation as { readonly rawInput?: unknown }).rawInput)
      if (parsed.kind === 'usage') return failure(COMMAND_USAGE + ' (' + parsed.reason + ')')
      const agent = (invocation as { readonly agent?: { readonly session?: unknown } }).agent
      const session = asCutSurface(agent?.session)
      if (session === undefined) return failure('this invocation has no Session to cut; nothing was changed.')
      const sessionId = typeof session.id === 'string' && session.id !== '' ? session.id : session.header?.id
      if (sessionId === undefined) return failure('this Session exposes no id; refusing so a cut point cannot leak into another Session.')
      const registry = deps.registry ?? defaultFilterRegistry
      const store = deps.store ?? defaultStore

      if (parsed.kind === 'status') {
        // Read-only: no gate, no install, no repair, no write.
        return {
          kind: 'success',
          text: statusReport({
            sessionId,
            live: registry.get(session),
            status: store.load(deps.cutFile()),
            cutFile: deps.cutFile(),
            restoreFailure: deps.restoreLog?.failure(sessionId),
          }),
        }
      }

      if (parsed.kind === 'clear') {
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

      try {
        return await deps.runIdleWrite(agent, async (): Promise<CommandResult> => {
          const history = deriveHistory(session)
          if (!history.ok) return failure(history.reason)
          const selection = selectCut(session, history.messages, parsed.argument, (deps.now?.() ?? new Date()).toISOString())
          if (!selection.ok) return failure(selection.reason)
          const { cut, kept, dropped } = selection.selection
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
          registry.install(session, { afterMessageId: cut.afterMessageId, droppedIds: cut.droppedIds })
          // The second derivation is the verification step (kept deliberately, P2-D):
          // it proves the filter the provider will see actually drops the suffix.
          const probe = deriveHistory(session)
          if (!probe.ok || probe.messages.length !== kept.length) {
            restoreFilter(registry, session, previous)
            const actual = probe.ok ? String(probe.messages.length) + ' message(s)' : probe.reason
            return failure('the request filter did not take effect (' + actual + ' instead of ' + String(kept.length) + '); nothing was changed.')
          }
          try {
            store.save(deps.cutFile(), sessionId, cut, snapshot)
          } catch (error) {
            restoreFilter(registry, session, previous)
            return failure('could not persist the cut point at ' + deps.cutFile() + '; the live filter was rolled back so this Session keeps its previous state: ' + reasonOf(error))
          }
          deps.restoreLog?.forget(sessionId)
          return {
            kind: 'success',
            text: cutReceipt({
              sessionId,
              cut,
              kept,
              dropped,
              cutFile: deps.cutFile(),
              tokenMeter: deps.tokenMeter,
              prices: deps.cache?.prices,
              probe: deps.billionProbe?.(session),
              operationLength: deps.operationLength,
            }),
          }
        }) as CommandResult
      } catch (error) {
        return failure(reasonOf(error))
      }
    },
  }
}
