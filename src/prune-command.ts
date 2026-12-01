/**
 * M5 `/context-prune`: preview a guarded prune pass, then commit it with a
 * revision check.
 *
 * Rules that keep this safe:
 * - the preview is the only place candidates are chosen; `apply` re-plans from
 *   the live surface and refuses when its revision no longer matches;
 * - nothing is removed optimistically — `apply` writes native surface
 *   replacements, so the model-visible projection is the session's own view;
 * - rewording delivered nodes requires `--force`, which states the cache cost.
 */
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { planPrune, resolveSelection } from './planner.ts'
import type { PrunePlan } from './planner.ts'
import type { PruneResult, PrunerService } from './pruner.ts'
import { formatAdmissionStats } from './admission-stats.ts'
import { formatOutline, runOutline } from './outline.ts'
import { sessionCwd } from './session-view.ts'
import { truncateContextAfterMessage } from './truncate-session.ts'
import { formatProviderLine, formatProviderReading } from './provider-status.ts'
import type { ProviderContextReading } from './provider-status.ts'

/** Command name, kept stable for docs and tests. */
export const PRUNE_COMMAND = 'context-prune'

/** Dependencies the command needs from its mounting plugin. */
export interface PruneCommandDeps {
  /** Resolve the pruner that belongs to the invoking agent's scope. */
  resolvePruner(agent: unknown): PrunerService | undefined
  /** Fail-closed policy for external provider-owned context. */
  writeBlockReason?(agent: unknown, session: unknown): string | undefined
  /** Provider-side context figures (Billion Context); absent means the report says unknown. */
  resolveProvider?(): Promise<ProviderContextReading>
  /**
   * Run one write inside the host's atomically-claimed idle phase.
   * `Agent.runMaintenance` is the gate: it throws when a turn or another
   * maintenance task already owns the agent.
   */
  runIdleWrite?<T>(agent: unknown, task: (signal: AbortSignal) => T | Promise<T>): Promise<T>
}

/** Thousands-separated integer for report text. */
function num(value: number): string {
  return value.toLocaleString('en-US')
}

/**
 * Read provider-side figures, tolerating a missing or failing probe.
 * A crash must degrade to `unknown`: inventing a figure would justify writes the
 * process cannot verify.
 * @param deps - command dependencies.
 */
async function readProvider(deps: PruneCommandDeps): Promise<ProviderContextReading> {
  if (deps.resolveProvider === undefined) {
    return { kind: 'unknown', reason: 'no provider probe is wired in this build', tried: [] }
  }
  try {
    return await deps.resolveProvider()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { kind: 'unknown', reason: 'provider probe failed — ' + message, tried: [] }
  }
}

/**
 * Render a plan as a summary plus the candidates worth acting on.
 *
 * A long session has hundreds of tool results; printing them all buries the one
 * line that matters. The default view lists only what `apply` would touch, plus
 * a count of everything else; `verbose` (`--all`) lists every node.
 * @param plan - plan to render.
 * @param options - `verbose` lists every candidate instead of only the eligible ones.
 */
export function formatPlan(
  plan: PrunePlan,
  options: { verbose?: boolean; writeBlockReason?: string; providerLine?: string } = {},
): string {
  const lines: string[] = []
  const delivered = plan.candidates.filter((candidate) => candidate.delivered).length
  const withinBudget = plan.candidates.filter((candidate) => candidate.state === 'within-budget').length
  lines.push(`surface: ${plan.candidates.length} tool result(s) · ${num(plan.surfaceChars)} chars · revision ${plan.revision}`)
  // The provider estimate is a different number from the surface estimate; showing
  // only one of them is what makes a folded history look untouched.
  if (options.providerLine !== undefined) lines.push(options.providerLine)
  lines.push(
    plan.boundaryUnknown
      ? 'boundary: unknown — delivered/undelivered cannot be derived (a pass fails closed unless --force)'
      : `boundary: seq ${plan.boundarySeq} — nodes after it are safe to prune`,
  )
  lines.push(`candidates: ${plan.candidates.length} · eligible ${plan.eligibleCount} · within-budget ${withinBudget} · delivered ${delivered}`)

  const shown = options.verbose === true ? plan.candidates : plan.candidates.filter((candidate) => candidate.state === 'eligible')
  for (const candidate of shown) {
    const flags = [candidate.state, candidate.delivered ? 'delivered (cache risk)' : 'undelivered']
    lines.push(
      `#${String(candidate.index).padEnd(3)} seq ${String(candidate.seq).padEnd(5)} ${candidate.tool.padEnd(12)} ` +
        `${num(candidate.chars).padStart(9)} chars  ~${num(candidate.tokens).padStart(8)} tok  ${flags.join(' · ')}`,
    )
  }
  if (options.verbose !== true && shown.length < plan.candidates.length) {
    lines.push(`  … ${plan.candidates.length - shown.length} more node(s) hidden (/context-prune --all lists them)`)
  }

  lines.push(`eligible: ${plan.eligibleCount} node(s) · ${num(plan.eligibleChars)} chars · ~${num(plan.eligibleTokens)} tok`)
  if (options.writeBlockReason !== undefined) {
    lines.push('write gate: blocked — ' + options.writeBlockReason + ' --force cannot override this ownership guard.')
  }
  if (plan.eligibleCount === 0) {
    lines.push('nothing to prune automatically: every tool result is within budget or already delivered.')
    if (delivered > 0 && options.writeBlockReason === undefined) {
      lines.push('delivered nodes can only be rewritten with --force (prefix-cache cost); a smaller threshold needs a config change.')
    }
  } else if (options.writeBlockReason === undefined) {
    lines.push(`apply: /context-prune apply ${plan.revision} <ids|all>   (add --force to include delivered nodes)`)
  }
  return lines.join('\n')
}

/**
 * Render the outcome of a commit.
 * @param result - outcome from the pruner.
 * @param revision - revision the commit was made against.
 */
export function formatResult(result: PruneResult, revision: string): string {
  if (result.status === 'conflict') {
    return `conflict: the surface changed since the preview (${revision} → ${result.currentRevision ?? '?'}). \nRe-run /context-prune and confirm again; nothing was written.`
  }
  if (result.skippedUnknown === 1 && result.pruned.length === 0) {
    return 'refused: the delivery boundary is unknown, so delivered nodes cannot be told apart.\nNothing was written. Use --force only if you accept prefix-cache invalidation.'
  }
  if (result.pruned.length === 0) {
    const reasons = result.skippedSelection.map((skip) => `seq ${skip.seq}: ${skip.reason}`)
    return ['nothing was pruned.'].concat(reasons.map((line) => '  ' + line)).join('\n')
  }
  const lines = [
    `applied ${result.pruned.length} replacement(s) · removed ${num(result.charsRemoved)} chars · revision ${revision}`,
  ]
  for (const entry of result.pruned) {
    lines.push(
      `  seq ${entry.originalSeq} → ${entry.replacementSeq}  ${entry.callId === '' ? '' : entry.callId + '  '}` +
        `${num(entry.charsBefore)} → ${num(entry.charsAfter)} chars`,
    )
  }
  if (result.skippedDelivered > 0) lines.push(`  kept ${result.skippedDelivered} delivered node(s)`)
  for (const skip of result.skippedSelection) lines.push(`  skipped seq ${skip.seq}: ${skip.reason}`)
  lines.push('the surface is updated in place: the model sees the pruned text on its next request.')
  return lines.join('\n')
}

/**
 * Build the command definition.
 * @param deps - access to the mounting plugin's scope.
 */
export function createPruneCommand(deps: PruneCommandDeps): {
  readonly name: string
  readonly description: string
  readonly input: { readonly hint: string }
  handler(invocation: CommandInvocation): CommandResult | Promise<CommandResult>
} {
  return {
    name: PRUNE_COMMAND,
    description: 'Preview/prune tool results or truncate later turns from the current context (M5)',
    input: { hint: '[preview [--all]] | admission | provider | outline <path> [--lang ts] [--limit N] | apply <revision> [ids|all] [--force]' },
    handler(invocation: CommandInvocation): CommandResult | Promise<CommandResult> {
      const agent = (invocation as unknown as { agent?: unknown }).agent
      const session = (agent as { session?: unknown } | null | undefined)?.session
      if (session === undefined || session === null) {
        return { kind: 'error', text: 'context-prune: this agent exposes no session.' }
      }
      const words = String((invocation as unknown as { rawInput?: string }).rawInput ?? '').trim().split(/\s+/).filter(Boolean)
      // A bare flag (`--all`) is still a preview, not an unknown subcommand.
      const verb = words.find((word) => !word.startsWith('--')) ?? 'preview'
      // Diagnostics must work even when the pruner is missing — that is exactly
      // the case where it helps most.
      if (verb === 'admission') return { kind: 'success', text: formatAdmissionStats() }
      // Provider figures are read from Billion Context, never inferred from this process.
      if (verb === 'provider') {
        return readProvider(deps).then((reading) => ({ kind: 'success' as const, text: formatProviderReading(reading) }))
      }
      // Structural outline: reads a big file as a symbol list instead. Needs no
      // pruner, so it answers in the same scope problems the other verbs report.
      if (verb === 'outline') {
        const rest = words.slice(1).filter((word) => !word.startsWith('--'))
        const target = rest[0]
        if (target === undefined) {
          return { kind: 'error', text: 'context-prune: outline needs a file or directory path, e.g. /context-prune outline src/ --lang ts' }
        }
        const langEquals = words.find((word) => word.startsWith('--lang='))
        const langIndex = words.indexOf('--lang')
        const lang = langEquals !== undefined ? langEquals.slice('--lang='.length) : langIndex >= 0 ? words[langIndex + 1] : undefined
        const limitEquals = words.find((word) => word.startsWith('--limit='))
        const limitIndex = words.indexOf('--limit')
        const limitRaw = limitEquals !== undefined ? limitEquals.slice('--limit='.length) : limitIndex >= 0 ? words[limitIndex + 1] : undefined
        const limit = limitRaw === undefined ? undefined : Number.parseInt(limitRaw, 10)
        // A relative path means "relative to the workspace", not to the daemon's
        // launch directory, so the session's own cwd is the resolution base.
        return runOutline(target, { lang, limit, baseDir: sessionCwd(session as never) }).then((result) =>
          'symbols' in result
            ? { kind: 'success', text: formatOutline(result) }
            : { kind: 'error', text: 'context-prune: outline failed — ' + result.message },
        )
      }

      // One click on a completed-turn action explicitly chooses this boundary.
      // This path edits only the current model-visible surface; it never forks.
      if (verb === 'truncate-message') {
        const messageId = words[1]
        if (messageId === undefined || words.length !== 2) {
          return { kind: 'error', text: 'context-prune: truncate-message needs one completed Assistant message id.' }
        }
        const writeBlockReason = deps.writeBlockReason?.(agent, session)
        if (writeBlockReason !== undefined) {
          return { kind: 'error', text: 'context-prune: truncate refused — ' + writeBlockReason + ' Nothing was written.' }
        }
        // The write runs inside the host's true-idle maintenance phase. That phase is
        // claimed atomically, so a click racing a running turn cannot append a
        // replacement into a surface that is still being driven.
        const gate = deps.runIdleWrite
        if (gate === undefined) {
          return {
            kind: 'error',
            text: 'context-prune: truncate refused — this host cannot prove the Session is idle (no atomic maintenance gate). Nothing was written.',
          }
        }
        return (async (): Promise<CommandResult> => {
          try {
            const result = await gate(agent, async (signal: AbortSignal) => {
                if (signal.aborted) {
                throw new Error('the idle maintenance task was cancelled before writing.')
              }
              return truncateContextAfterMessage(session as never, messageId)
            })
          if (!result.truncated) {
            if (result.alreadyCut) {
              return {
                kind: 'success',
                text: `context unchanged: turn ${result.turn} is already cut at the end of the model-visible context (replacement seq ${result.replacementSeq}); nothing was written.\noperation ${result.operationId}`,
              }
            }
            return {
              kind: 'success',
              text: `context unchanged: turn ${result.turn} is already the end of the model-visible context; nothing was written.`,
            }
          }
          return {
            kind: 'success',
            text: [
              `truncated current Session after turn ${result.turn} · kept that turn and its prefix`,
              `removed ${result.removedMessages} model-visible message(s) across ${result.removedNodes} surface node(s) · approximately ${num(result.removedChars)} characters`,
              `surface replacement seq ${result.replacementSeq}; the append-only transcript remains stored, but the removed suffix is omitted from subsequent model requests`,
              `operation ${result.operationId}; repeated clicks on this boundary reuse it instead of appending another replacement`,
              'the next request may have a lower provider prefix-cache hit beyond the truncation point.',
            ].join('\n'),
          }
          } catch (error) {
            return {
              kind: 'error',
              text: 'context-prune: truncate refused — ' + (error instanceof Error ? error.message : String(error)) + ' Nothing was changed.',
            }
          }
        })()
      }

      // Answer a bad verb with the usage line: resolving the pruner first would
      // report a wiring problem for what is only a typo.
      if (verb !== 'preview' && verb !== 'list' && verb !== 'apply') {
        return { kind: 'error', text: `context-prune: unknown subcommand "${verb}" (use preview, admission, provider, outline <path>, or apply <revision> [ids|all] [--force]).` }
      }

      const pruner = deps.resolvePruner(agent)
      if (pruner === undefined) {
        return {
          kind: 'error',
          text: 'context-prune: no toolResultPruner in this agent scope.\nCheck the profile wiring (node scripts/verify-profile.mts).',
        }
      }
      const plan = pruner.plan(session as never)

      if (verb === 'preview' || verb === 'list') {
        const verbose = words.includes('--all') || words.includes('--verbose')
        const writeBlockReason = deps.writeBlockReason?.(agent, session)
        return readProvider(deps).then((reading) => ({
          kind: 'success' as const,
          text: formatPlan(plan, { verbose, writeBlockReason, providerLine: formatProviderLine(reading) }),
        }))
      }

      const force = words.includes('--force')
      const rest = words.slice(1).filter((word) => !word.startsWith('--'))
      const revision = rest[0]
      if (revision === undefined) {
        return { kind: 'error', text: 'context-prune: apply needs the revision token printed by the preview.' }
      }
      // Stale preview wins over selection complaints: the user must re-preview anyway.
      if (revision !== plan.revision) {
        return {
          kind: 'success',
          text: `conflict: the surface changed since the preview (${revision} → ${plan.revision}).\nRe-run /context-prune and confirm again; nothing was written.`,
        }
      }
      const writeBlockReason = deps.writeBlockReason?.(agent, session)
      if (writeBlockReason !== undefined) {
        return { kind: 'error', text: 'context-prune: write refused — ' + writeBlockReason + ' --force cannot override this ownership guard. Nothing was written.' }
      }
      const selection = resolveSelection(plan, rest.slice(1).join(' '))
      if (selection.unknown.length > 0) {
        return { kind: 'error', text: `context-prune: no such candidate: ${selection.unknown.join(', ')}` }
      }
      if (selection.blocked.length > 0) {
        const detail = selection.blocked.map((item) => `#${item.index} (${item.state})`).join(', ')
        return { kind: 'error', text: `context-prune: cannot prune ${detail}.` }
      }
      if (selection.ordinals.length === 0) {
        return { kind: 'error', text: 'context-prune: the selection is empty; nothing to apply.' }
      }

      const seqs = selection.ordinals.map((ordinal) => plan.candidates.find((candidate) => candidate.index === ordinal)!.seq)
      const result = pruner.pruneSession(session as never, { revision, seqs, force })
      return { kind: 'success', text: formatResult(result, revision) }
    },
  }
}
