/**
 * dsh-context-editor — cut the model-visible context at a completed turn boundary.
 *
 * One Assistant action and one command. The append-only transcript keeps every
 * event; the surface loses the suffix after the chosen turn, in place, with no
 * fork and no navigation (docs/09-manual-prune-button.md).
 *
 * Admission-time truncation, pruner ownership, provider readings and surface
 * inspection were removed in P1 (docs/10-follow-up-roadmap.md): those payloads
 * belong to save-token, Live Compact and Billion Context, and this plugin stays
 * limited to the turn boundary the user clicked.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { CutSession } from './surface.ts'
import { createCutCommand } from './turn-cut-command.ts'
import { runIdleWriteGate } from './turn-cut-gate.ts'
import { probeBillionContext } from './adapters/billion-context.ts'
import { manualWriteBlockReason } from './write-guard.ts'
import type { ManualContextAuthority } from './write-guard.ts'
import type { ProviderPrices } from './cache/cost-model.ts'

/** Cordis plugin name. */
export const name = 'context-editor'
/** The one host service this plugin registers with. */
export const inject = ['commands']

/** Plugin configuration. */
export interface Config {
  /**
   * Writes stay disabled until the profile attests that this plugin owns the
   * DSH surface. `unknown` (the default) refuses every write instead of guessing.
   */
  readonly manual?: { readonly contextAuthority?: ManualContextAuthority }
  /**
   * Optional cache price table (USD per million tokens). Without it the cut is
   * still applied, but its cost is reported as unpriced instead of estimated.
   */
  readonly cache?: {
    readonly prices?: ProviderPrices
    /** Provider prefix-cache lifetime, in milliseconds. */
    readonly cacheTtlMs?: number
  }
}

/** Session id, whatever shape the host exposes it in. */
function sessionIdOf(session: unknown): string | undefined {
  const direct = (session as { id?: unknown } | null | undefined)?.id
  if (typeof direct === 'string' && direct.trim() !== '') return direct
  const header = (session as { header?: { id?: unknown } } | null | undefined)?.header?.id
  return typeof header === 'string' && header.trim() !== '' ? header : undefined
}

/**
 * Install the plugin: one command, one write gate, no hooks.
 * @param ctx - composed plugin context.
 * @param config - user configuration from the profile patch.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const authority = config.manual?.contextAuthority ?? 'unknown'
  ctx.effect(function* registerCutCommand() {
    yield ctx.commands.register(createCutCommand({
      // Status, queued input, then the atomically-claimed idle phase (src/turn-cut-gate.ts).
      runIdleWrite: (target: unknown, task: (signal: AbortSignal) => unknown) => runIdleWriteGate(target, task),
      writeBlockReason: (_agent, session) => manualWriteBlockReason(authority, session as CutSession),
      attestation: authority,
      // P2: read-only evidence about provider-side ownership.
      billionProbe: (session) => probeBillionContext({ sessionId: sessionIdOf(session) }),
      ...(config.cache === undefined ? {} : { cache: config.cache }),
    }))
  }, 'context-editor: /context-prune truncate-message')
}

/**
 * Plugin object, not the bare `apply`: the loader unwraps to `default` before
 * reading `inject` (`cordis-plugin-loader/lib/index.js:812`), and a bare
 * function there silently drops the dependency declaration.
 */
export default { name, inject, apply }