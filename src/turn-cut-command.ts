/**
 * `/context-prune truncate-message <messageId>`: the one host command this
 * plugin exposes.
 *
 * A click on the Assistant action chooses the boundary; the host resolves the
 * turn, refuses unless the agent's idle phase can be claimed atomically, and
 * replaces the current surface suffix with one empty system node. Nothing is
 * forked, nothing is navigated, and the append-only log keeps every event.
 *
 * The write is also gated by the Billion Context probe (P2) and by read-only
 * Live Compact checkpoints (P2, enforced inside the writer). When the profile
 * supplies a price table, the cut becomes a measured cost decision (P3) and the
 * receipt carries the audit trail P4 requires.
 */
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { CutSession } from './surface.ts'
import { truncateContextAfterMessage } from './truncate-session.ts'
import type { CutPlanFacts, TruncateContextResult } from './truncate-session.ts'
import { assessBillionCut } from './adapters/billion-context.ts'
import type { BillionProbe } from './adapters/billion-context.ts'
import { findSpineCheckpoints } from './adapters/spine-readonly.ts'
import { latestUsageSample } from './adapters/provider-usage.ts'
import type { UsageSample } from './adapters/provider-usage.ts'
import { estimateCutCost } from './cache/cost-model.ts'
import type { CacheState, CutCostEstimate, ProviderPrices } from './cache/cost-model.ts'
import { breakerBlockReason, recordFailure, recordSuccess } from './cache/breaker.ts'
import type { BreakerState, FailureKind } from './cache/breaker.ts'
import { decideCutSchedule } from './cache/scheduler.ts'
import { reconcileCut } from './cache/reconciliation.ts'
import type { ManualContextAuthority } from './write-guard.ts'

/** Command name; the client action calls it through DSH remote commands. */
export const CUT_COMMAND = 'context-prune'

/** Characters-per-token heuristic; every number derived from it is labelled estimated. */
const CHARS_PER_TOKEN = 4

function tokensOf(chars: number): number {
  return Math.ceil(Math.max(0, chars) / CHARS_PER_TOKEN)
}

/** Thousands-separated integer for report text. */
function num(value: number): string {
  return value.toLocaleString('en-US')
}

/** Fixed-point dollars, small enough to show sub-cent savings. */
function usd(value: number): string {
  return '$' + value.toFixed(6)
}

/** Optional cache pricing and measurements; absent means "not priced". */
export interface CachePolicy {
  readonly prices?: ProviderPrices
  readonly cacheTtlMs?: number
  /** Context usage divided by the model window, when the host can measure it. */
  pressure?(): number | undefined
  /** Milliseconds since the last provider request in this Session. */
  sinceLastRequest?(): number | undefined
}

/** Dependencies the command needs from its mounting plugin. */
export interface CutCommandDeps {
  /** Fail-closed ownership policy for external provider-owned context. */
  writeBlockReason?(agent: unknown, session: unknown): string | undefined
  /**
   * Run one write inside the host's atomically-claimed idle phase.
   * `Agent.runMaintenance` is the gate: it throws when a turn or another
   * maintenance task already owns the agent.
   */
  runIdleWrite?<T>(agent: unknown, task: (signal: AbortSignal) => T | Promise<T>): Promise<T>
  /** Operator attestation, used by the Billion Context verdict. */
  attestation?: ManualContextAuthority
  /** Read-only Billion Context probe; absent means the profile has no bili. */
  billionProbe?(session: unknown): BillionProbe
  /** Cache pricing; when absent the cut is applied and reported as unpriced. */
  cache?: CachePolicy
  /** Host-owned circuit breaker; absent means no suspension across clicks. */
  breaker?: BreakerState
}

const USAGE = 'usage: /context-prune truncate-message <assistantMessageId>'

/** Attribute one failure to the part of this plugin that produced it. */
function classifyFailure(message: string): FailureKind {
  if (/reconcil/i.test(message)) return 'reconcile'
  if (/billion|provider|mapping/i.test(message)) return 'mapping'
  return 'append'
}

function refusal(reason: string): CommandResult {
  return { kind: 'error', text: 'context-prune: truncate refused — ' + reason + ' Nothing was written.' }
}

/** Cache state for this Session, judged from a real usage sample only. */
function cacheStateFor(usage: UsageSample | undefined, elapsedMs: number, ttlMs: number): CacheState {
  if (usage === undefined) return 'unknown'
  return elapsedMs < ttlMs && (usage.cachedTokens ?? 0) > 0 ? 'warm' : 'cold'
}

/** Estimate the cut from measured sizes plus the last reported usage. */
function estimateFor(
  facts: Pick<CutPlanFacts, 'keptChars' | 'removedChars'>,
  usage: UsageSample | undefined,
  prices: ProviderPrices,
  cacheState: CacheState,
): CutCostEstimate {
  const retainedTokens = tokensOf(facts.keptChars)
  const removedTokens = tokensOf(facts.removedChars)
  return estimateCutCost({
    retainedTokens,
    ...(usage === undefined ? {} : { retainedCachedTokens: Math.min(usage.cachedTokens ?? 0, retainedTokens) }),
    removedTokens,
    removedCachedTokens: 0,
    prices,
    cacheState,
  })
}

/** One audit line for the cache decision (P3/P4). */
function cacheLine(estimate: CutCostEstimate, decision: string, reason: string): string {
  return 'cache: ' + estimate.cacheState
    + ' · saved ~' + usd(estimate.estimatedSavedUsd)
    + ' / extra ~' + usd(estimate.estimatedExtraCostUsd)
    + ' · net ~' + usd(estimate.netSavedUsd)
    + ' (' + estimate.confidence + ')'
    + ' · decision: ' + decision + ' — ' + reason
}

/** Build the pre-write planner bound to one Session and price table. */
function makePlanner(session: CutSession, policy: CachePolicy & { prices: ProviderPrices }) {
  const ttlMs = policy.cacheTtlMs ?? 300_000
  return (facts: CutPlanFacts): { decision: 'apply' | 'defer' | 'refuse'; reason: string } => {
    const usage = latestUsageSample(session.log)
    const elapsed = policy.sinceLastRequest?.() ?? 0
    const estimate = estimateFor(facts, usage, policy.prices, cacheStateFor(usage, elapsed, ttlMs))
    const schedule = decideCutSchedule({
      estimate,
      ...(policy.pressure?.() === undefined ? {} : { pressureRatio: policy.pressure?.() as number }),
      msSinceLastRequest: elapsed,
      cacheTtlMs: ttlMs,
      revision: facts.revision,
    })
    return { decision: schedule.decision, reason: schedule.reason }
  }
}

/**
 * Build the command definition.
 * @param deps - host services the command needs.
 */
export function createCutCommand(deps: CutCommandDeps): {
  readonly name: string
  readonly description: string
  readonly input: { readonly hint: string }
  handler(invocation: CommandInvocation): CommandResult | Promise<CommandResult>
} {
  return {
    name: CUT_COMMAND,
    description: 'Cut the current model-visible context after one completed Assistant turn',
    input: { hint: 'truncate-message <assistantMessageId>' },
    handler(invocation: CommandInvocation): CommandResult | Promise<CommandResult> {
      const agent = (invocation as unknown as { agent?: unknown }).agent
      const session = (agent as { session?: unknown } | null | undefined)?.session
      if (session === undefined || session === null) {
        return { kind: 'error', text: 'context-prune: this agent exposes no session.' }
      }
      const words = String((invocation as unknown as { rawInput?: string }).rawInput ?? '').trim().split(/\s+/).filter(Boolean)
      if (words[0] !== 'truncate-message') {
        return { kind: 'error', text: 'context-prune: unknown subcommand ' + (words[0] ?? '(none)') + '.\n' + USAGE }
      }
      const messageId = words[1]
      if (messageId === undefined || words.length !== 2) {
        return { kind: 'error', text: 'context-prune: truncate-message needs exactly one Assistant message id.\n' + USAGE }
      }
      const writeBlockReason = deps.writeBlockReason?.(agent, session)
      if (writeBlockReason !== undefined) return refusal(writeBlockReason)

      // P3 item 5: after repeated plugin-attributable failures, writes stop and
      // only read-only diagnostics are allowed.
      const breakerBlocked = deps.breaker === undefined ? undefined : breakerBlockReason(deps.breaker)
      if (breakerBlocked !== undefined) return refusal(breakerBlocked)

      // P2: provider-side ownership is decided from read evidence, not from the
      // optimistic assumption that a writable local surface is writable upstream.
      let probe: BillionProbe | undefined
      if (deps.billionProbe !== undefined) {
        try {
          probe = deps.billionProbe(session)
        } catch (error) {
          return refusal('the Billion Context probe failed (' + (error instanceof Error ? error.message : String(error)) + '), so provider ownership is unverified.')
        }
        const biliBlock = assessBillionCut(probe, { attestation: deps.attestation ?? 'unknown' })
        if (biliBlock !== undefined) return refusal(biliBlock)
      }

      // The write runs inside the host's true-idle maintenance phase. That phase is
      // claimed atomically, so a click racing a running turn cannot append a
      // replacement into a surface that is still being driven.
      const gate = deps.runIdleWrite
      if (gate === undefined) {
        return refusal('this host cannot prove the Session is idle (no atomic maintenance gate).')
      }
      const prices = deps.cache?.prices
      const cutSession = session as CutSession
      const checkpoints = findSpineCheckpoints(cutSession.log)

      return (async (): Promise<CommandResult> => {
        try {
          const result: TruncateContextResult = await gate(agent, async (signal: AbortSignal) => {
            if (signal.aborted) {
              throw new Error('the idle maintenance task was cancelled before writing.')
            }
            return truncateContextAfterMessage(
              cutSession,
              messageId,
              prices === undefined ? {} : { plan: makePlanner(cutSession, { ...deps.cache, prices }) },
            )
          })
          if (result.deferred === true) {
            if (result.decision === 'refuse') {
              return refusal(result.decisionReason ?? 'the scheduler refused this cut')
            }
            return {
              kind: 'success',
              text: [
                'context-prune: deferred — ' + (result.decisionReason ?? 'the scheduler asked to wait') + '.',
                'nothing was written; the decision is bound to the surface revision it was made on, and a revision change discards it.',
                'the click stays pending: run the same command again when the reason no longer applies.',
              ].join('\n'),
            }
          }
          if (!result.truncated) {
            if (result.alreadyCut) {
              return {
                kind: 'success',
                text: 'context unchanged: turn ' + result.turn + ' is already cut at the end of the model-visible context (replacement seq ' + result.replacementSeq + '); nothing was written.'
                  + '\noperation ' + result.operationId,
              }
            }
            return {
              kind: 'success',
              text: 'context unchanged: turn ' + result.turn + ' is already the end of the model-visible context; nothing was written.',
            }
          }

          // P4 audit: numbers, decision and reconciliation status, never a copy of
          // the removed message bodies.
          const usage = latestUsageSample(cutSession.log)
          const ttlMs = deps.cache?.cacheTtlMs ?? 300_000
          const elapsed = deps.cache?.sinceLastRequest?.() ?? 0
          const estimate = prices === undefined
            ? undefined
            : estimateFor(
              { keptChars: result.keptChars ?? 0, removedChars: result.removedChars },
              usage,
              prices,
              cacheStateFor(usage, elapsed, ttlMs),
            )
          const lines = [
            'truncated current Session after turn ' + result.turn
              + ' · boundary: turn/end seq ' + result.boundarySeq
              + ' · kept that turn and its prefix',
            'kept ' + num(result.keptNodes ?? 0) + ' surface node(s) · approximately ' + num(result.keptChars ?? 0)
              + ' characters (~' + num(tokensOf(result.keptChars ?? 0)) + ' tokens, estimated from characters)',
            'removed ' + result.removedMessages + ' model-visible message(s) across ' + result.removedNodes
              + ' surface node(s) · approximately ' + num(result.removedChars) + ' characters (~'
              + num(tokensOf(result.removedChars)) + ' tokens, estimated)',
            'surface replacement seq ' + result.replacementSeq + '; only model requests drop the removed suffix',
            'the GUI transcript is append-only by design (DSH has no in-place transcript deletion), so the removed messages stay visible here — a session fork is the only way to make them disappear from the UI',
          ]
          if (estimate === undefined) {
            lines.push('cache: not priced (no cache.prices in this profile); decision: apply — the cut was applied without a cost model')
          } else {
            const schedule = decideCutSchedule({
              estimate,
              ...(deps.cache?.pressure?.() === undefined ? {} : { pressureRatio: deps.cache?.pressure?.() as number }),
              msSinceLastRequest: elapsed,
              cacheTtlMs: ttlMs,
              revision: result.operationId,
            })
            lines.push(cacheLine(estimate, schedule.decision, schedule.reason))
            const pending = reconcileCut({ estimate, prices, before: usage ?? { inputTokens: 0 } })
            lines.push('reconciliation: ' + pending.status + ' — ' + pending.note)
          }
          lines.push('spine: ' + checkpoints.length + ' Live Compact checkpoint(s) kept read-only; none was created, edited or deleted')
          if (probe !== undefined) {
            lines.push('billion-context: ' + probe.mode + (probe.generation === undefined ? '' : ' · generation ' + probe.generation) + ' · mapping ' + probe.mapping)
          }
          lines.push('operation ' + result.operationId + '; repeated clicks on this boundary reuse it instead of appending another replacement')
          lines.push('the next request may have a lower provider prefix-cache hit beyond the truncation point.')
          if (deps.breaker !== undefined) recordSuccess(deps.breaker)
          return { kind: 'success', text: lines.join('\n') }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (deps.breaker !== undefined) recordFailure(deps.breaker, classifyFailure(message))
          return {
            kind: 'error',
            text: 'context-prune: truncate refused — ' + message + ' Nothing was changed.',
          }
        }
      })()
    },
  }
}