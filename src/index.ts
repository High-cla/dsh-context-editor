/**
 * dsh-context-editor — end the model-visible context at a message the user picks.
 *
 * One Assistant action, one command, one request-side filter. Clicking never writes
 * the Session log: the cut is a recorded boundary plus a per-Session filter over
 * \`deriveMessages()\`, so every later provider request carries the kept prefix and
 * the append-only transcript stays intact (docs/09-manual-prune-button.md).
 *
 * Everything this plugin used to own — admission, pruner ownership, provider
 * readings, surface inspection — was removed in P1 (docs/05-implementation-and-tests.md and docs/11-release-acceptance.md).
 */
import Schema from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import { CUT_COMMAND, createCutCommand } from './turn-cut-command.ts'
import type { CutSurface } from './turn-cut-command.ts'
import { runIdleWriteGate } from './turn-cut-gate.ts'
import { installCutFilter, cutFilterState } from './cut-filter.ts'
import { defaultCutFile, readCut } from './cut-store.ts'
import { probeBillionContext } from './adapters/billion-context.ts'

/** Cordis plugin name. */
export const name = 'context-editor'
/** The one host service this plugin registers with. */
export const inject = ['commands']

/**
 * Runtime schema for the plugin config.
 *
 * DSH validates and defaults a plugin's config from this export: the loader reads
 * `fiber.runtime.Config` (cordis-plugin-loader/lib/index.js:748) and resolves the raw
 * patch through it. A TypeScript interface alone leaves every field unvalidated.
 */
export const Config = Schema.object({
  /** Cut-point file; defaults to `$DSH_HOME/context-editor/cuts.json`. */
  cutFile: Schema.string().default(''),
  /** Optional cache price table (USD per million tokens) for the receipt estimate. */
  cache: Schema.object({
    prices: Schema.object({
      inputPerMTok: Schema.number(),
      cacheReadPerMTok: Schema.number(),
      cacheWritePerMTok: Schema.number(),
    }),
    cacheTtlMs: Schema.number(),
  }),
})

/** Validated plugin config, with the schema defaults applied. */
export type Config = Schemastery.TypeT<typeof Config>

/** Session id, whatever shape the host exposes it in. */
function sessionIdOf(session: unknown): string | undefined {
  const direct = (session as { id?: unknown } | null | undefined)?.id
  if (typeof direct === 'string' && direct.trim() !== '') return direct
  const header = (session as { header?: { id?: unknown } } | null | undefined)?.header?.id
  return typeof header === 'string' && header.trim() !== '' ? header : undefined
}

/**
 * Re-install a stored cut on a Session that was reopened after a restart.
 * @param session - agent Session, when the agent has one.
 * @param cutFile - cut-point file.
 */
function reapplyStoredCut(session: unknown, cutFile: string): void {
  if (session === null || typeof session !== 'object') return
  if (cutFilterState(session) !== undefined) return
  const sessionId = sessionIdOf(session)
  if (sessionId === undefined) return
  const cut = readCut(cutFile, sessionId)
  if (cut === undefined) return
  try {
    installCutFilter(session, { afterMessageId: cut.afterMessageId, droppedIds: cut.droppedIds })
  } catch {
    // A Session without deriveMessages() cannot carry the filter; the click path reports it.
  }
}

/**
 * Install the plugin: one command and one restored-state hook.
 * @param ctx - composed plugin context.
 * @param config - user configuration from the profile patch.
 */
export function apply(ctx: Context, config: Partial<Config> = {}): void {
  const requestedCutFile = typeof config.cutFile === 'string' ? config.cutFile.trim() : ''
  const cutFile = requestedCutFile === '' ? defaultCutFile() : requestedCutFile
  ctx.effect(function* registerCutCommand() {
    yield ctx.commands.register(createCutCommand({
      // Status, queued input, then the atomically-claimed idle phase (src/turn-cut-gate.ts).
      runIdleWrite: (target: unknown, task: (signal: AbortSignal) => Promise<unknown>) => runIdleWriteGate(target, task),
      cutFile: () => cutFile,
      billionProbe: (session) => probeBillionContext({ sessionId: sessionIdOf(session) }),
      ...(config.cache === undefined ? {} : { cache: config.cache }),
    }))
  }, 'context-editor: /' + CUT_COMMAND + ' truncate-message')

  ctx.effect(function restoreStoredCuts() {
    const dispose = ctx.on('agent/pre-step', async ({ agent }: { agent?: { session?: CutSurface } }, next?: () => Promise<unknown>) => {
      if (agent?.session !== undefined) reapplyStoredCut(agent.session, cutFile)
      return typeof next === 'function' ? await next() : undefined
    })
    return () => { if (typeof dispose === 'function') dispose() }
  }, 'context-editor: restore stored cut points')
}

/**
 * Plugin object, not the bare `apply`: the loader unwraps to `default` before
 * reading `inject` (cordis-plugin-loader/lib/index.js:812), and a bare
 * function there silently drops the dependency declaration.
 */
export default { name, inject, apply }
