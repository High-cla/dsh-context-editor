/**
 * dsh-context-editor — cache-prefix-aware context management for DSH.
 *
 * M0: runtime reconnaissance (docs/06-runtime-recon.md)
 * M1: read-only surface inspector (`/context-inspect`)
 * M2: admission-time truncation on `tools/post-execute`
 */
import type { Context } from '@deepseek-ai/cordis'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { admitResult } from './admission.ts'
import { formatReport, inspectSurface } from './inspector.ts'
import { createPruneCommand } from './prune-command.ts'
import type { PrunerService } from './pruner.ts'
import { firstPruner } from './registry.ts'
import { DEFAULT_CONFIG, measureContent } from './truncate.ts'
import { recordAdmission } from './admission-stats.ts'
import type { ToolBudget, TruncateConfig } from './truncate.ts'
import { readProviderContext } from './provider-status.ts'
import { runIdleWriteGate } from './turn-cut-gate.ts'
import { manualWriteBlockReason } from './write-guard.ts'
import type { ManualContextAuthority } from './write-guard.ts'
import type { PrunableSession } from './session-view.ts'

/** Cordis plugin name. */
export const name = 'context-editor'
/** Services this plugin must observe. */
export const inject = ['commands', 'tools']

/** Plugin configuration. */
export interface Config {
  /** Admission-time truncation. */
  readonly admission?: {
    readonly enabled?: boolean
    readonly thresholdChars?: number
    readonly headChars?: number
    readonly tailChars?: number
    readonly marker?: string
    readonly toolBudgets?: Readonly<Record<string, ToolBudget>>
  }
  /** Manual pruning writes are enabled only after an explicit DSH-surface ownership attestation. */
  readonly manual?: { readonly contextAuthority?: ManualContextAuthority }
  /** Provider-side context figures (Billion Context status endpoints). */
  readonly provider?: {
    readonly statusUrls?: readonly string[]
    readonly timeoutMs?: number
  }
}

/** Resolved truncation budget from plugin config. */
function resolveAdmissionConfig(config: Config): TruncateConfig {
  const a = config.admission ?? {}
  return {
    thresholdChars: a.thresholdChars ?? DEFAULT_CONFIG.thresholdChars,
    headChars: a.headChars ?? DEFAULT_CONFIG.headChars,
    tailChars: a.tailChars ?? DEFAULT_CONFIG.tailChars,
    marker: a.marker ?? DEFAULT_CONFIG.marker,
  }
}

/**
 * Find the guarded pruner that belongs to the invoking agent.
 *
 * The pruner is a per-agent-preset service (docs/06-runtime-recon.md §3.4), so the
 * agent's own context is asked first; the mounting scope is only a fallback.
 * @param ctx - the context this plugin was mounted on.
 * @param agent - the invoking agent from the command invocation.
 */
export function resolvePrunerFor(ctx: Context, agent: unknown): PrunerService | undefined {
  const agentCtx = (agent as { ctx?: { get?(name: string): unknown } } | null | undefined)?.ctx
  const scoped = typeof agentCtx?.get === 'function' ? agentCtx.get('toolResultPruner') : undefined
  if (scoped !== undefined && scoped !== null) return scoped as PrunerService
  const self = ctx as unknown as { get?(name: string): unknown }
  const local = typeof self.get === 'function' ? self.get('toolResultPruner') : undefined
  if (local !== undefined && local !== null) return local as PrunerService
  // The pruner sits in an isolated group realm below every scope we can walk up
  // from, so fall back to the process-wide registry (src/registry.ts).
  return firstPruner()
}

/** Format one inspection as human text. */
export function renderInspection(agent: unknown): CommandResult {
  const session = (agent as { session?: unknown } | null)?.session
  if (session === undefined || session === null) {
    return { kind: 'error', text: 'context-editor: this agent exposes no session.' }
  }
  const report = inspectSurface(session as never)
  return { kind: 'success', text: formatReport(report) }
}

/**
 * Install the plugin: one read-only command and one admission guard.
 * @param ctx - composed plugin context.
 * @param config - user configuration from the profile patch.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const admission = config.admission ?? {}
  const admissionConfig = resolveAdmissionConfig(config)

  ctx.effect(function* registerCommand() {
    yield ctx.commands.register({
      name: 'context-inspect',
      description: 'List the model-visible context surface (read-only)',
      handler: (invocation: CommandInvocation): CommandResult => renderInspection(invocation.agent),
    })
  }, 'context-editor: /context-inspect')

  ctx.effect(function* registerPruneCommand() {
    yield ctx.commands.register(createPruneCommand({
      resolvePruner: (agent) => resolvePrunerFor(ctx, agent),
      // Provider figures come from Billion Context when its status endpoint answers;
      // otherwise the report says unknown instead of reusing the surface estimate.
      resolveProvider: () => readProviderContext({ endpoints: config.provider?.statusUrls, timeoutMs: config.provider?.timeoutMs }),
      // Status, queued input, then the atomically-claimed idle phase (src/turn-cut-gate.ts).
      runIdleWrite: (target: unknown, task: (signal: AbortSignal) => unknown) => runIdleWriteGate(target, task),
      writeBlockReason: (_agent, session) => manualWriteBlockReason(
        config.manual?.contextAuthority ?? 'unknown',
        session as PrunableSession,
      ),
    }))
  }, 'context-editor: /context-prune')

  if (admission.enabled === false) return

  ctx.on(
    'tools/post-execute',
    async (
      exec: ToolExecution,
      result: Readonly<ToolExecutionResult>,
      next: () => Promise<PostToolDecision>,
    ): Promise<PostToolDecision> => {
      const downstream = await next()
      const outcome = admitResult(exec, result, downstream, {
        config: admissionConfig,
        toolBudgets: admission.toolBudgets,
      })
      // Counters exist so "/context-prune admission" can prove the guard is live:
      // the harness may compress the result again before the model ever sees it.
      recordAdmission({
        changed: outcome.changed,
        removed: outcome.removed,
        tool: exec.name,
        before: outcome.before,
        after: Math.max(0, outcome.before - outcome.removed),
        shape: outcome.shape,
        collapsed: outcome.collapsed,
        protectedExternal: outcome.protectedExternal,
        externalOwner: outcome.externalOwner,
      })
      return outcome.decision
    },
  )
}

/**
 * Plugin object, not the bare `apply`: the loader unwraps to `default` before
 * reading `inject` (`cordis-plugin-loader/lib/index.js:812`), and a bare
 * function there silently drops the dependency declaration.
 */
export default { name, inject, apply }
