/**
 * M3 guarded `toolResultPruner`: a drop-in replacement for
 * `@deepseek-ai/dsh-compaction-tool-result-pruner` that refuses to rewrite
 * nodes the model has already seen.
 *
 * Contract (identical to the built-in service):
 * - service name `toolResultPruner`, config `{ thresholdChars, headChars, tailChars }`
 * - `measureContent`, `pruneContent`, `pruneSession`
 * - each replacement preserves every event field except `content`, cites the
 *   shadowed seq, and is preceded by a `compaction/prune` shadow-price event.
 *
 * Guard: candidates are filtered by {@link deliveredBoundary}. Delivered nodes
 * are never touched (rewriting them would invalidate the provider prefix cache);
 * an ambiguous boundary fails closed and prunes nothing.
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { deliveredBoundary } from './delivery.ts'
import { isSaveTokenOwnedResult, planPrune, toolNameByCall } from './planner.ts'
import type { PrunePlan } from './planner.ts'
import { measureContent, truncateContent } from './truncate.ts'
import type { TruncateConfig } from './truncate.ts'
import { registerPruner } from './registry.ts'
import { surfaceRevision } from './session-view.ts'
import type { PrunableSession } from './session-view.ts'

/** Marker kept byte-identical to the built-in pruner so downstream readers match. */
export const PRUNE_MARKER = '\n\n[... tool result middle pruned ...]\n\n'

/** Raw plugin configuration, isomorphic with the built-in pruner. */
export interface PruneConfig {
  readonly thresholdChars?: number
  readonly headChars?: number
  readonly tailChars?: number
}

/** One landed replacement. */
export interface PrunedEntry {
  readonly originalSeq: number
  readonly replacementSeq: number
  readonly callId: string
  readonly charsBefore: number
  readonly charsAfter: number
}

/** Outcome of one pruning pass. */
export interface PruneResult {
  /** `conflict` means a stale preview; `refused` means the boundary was unknown. */
  readonly status: 'applied' | 'empty' | 'conflict' | 'refused'
  readonly pruned: PrunedEntry[]
  readonly charsRemoved: number
  /** Over-budget results preserved because the model already received them. */
  readonly skippedDelivered: number
  /** 1 when the boundary was ambiguous and the pass pruned nothing. */
  readonly skippedUnknown: number
  /** Selected seqs that were not written, with the reason. */
  readonly skippedSelection: readonly PruneSkipEntry[]
  /** Live surface revision when `status` is `conflict`. */
  readonly currentRevision?: string
}

/** Pricing dependency; `ctx.tokenMeter` in a real deployment. */
export interface PrunerDeps {
  estimateMessage(message: unknown): number
}

/** The service object provided as `ctx.toolResultPruner`. */
export interface PrunerService {
  /** Marker that identifies this implementation at runtime (diagnostics + tests). */
  readonly guarded: true
  readonly config: TruncateConfig
  measureContent(blocks: readonly ContentBlock[]): number
  pruneContent(blocks: readonly ContentBlock[]): ContentBlock[] | null
  /** Preview: what a pass would do right now, without writing anything. */
  plan(session: PrunableSession): PrunePlan
  pruneSession(session: PrunableSession, options?: PruneOptions): PruneResult
}

/** Minimal session surface this service writes through (shared with the planner). */
export type { PrunableSession } from './session-view.ts'

/** One selected seq that was not written, and why. */
export interface PruneSkipEntry {
  readonly seq: number
  readonly reason: string
}

/** Options for one pass; a bare `pruneSession(session)` keeps the built-in behaviour. */
export interface PruneOptions {
  /** Revision from a preview; a changed surface aborts the pass with `conflict`. */
  readonly revision?: string
  /** Restrict the pass to these surface seqs; omitted means every eligible node. */
  readonly seqs?: readonly number[]
  /** Also rewrite nodes the model already received (prefix-cache risk). */
  readonly force?: boolean
}

const CONFIG_KEYS = new Set(['thresholdChars', 'headChars', 'tailChars'])

/**
 * Validate pruning budgets exactly like the built-in pruner.
 * @param config - raw plugin configuration.
 * @returns the resolved budget, including the shared marker.
 * @throws when a key is unknown or a budget is out of range.
 */
export function resolvePruneConfig(config: PruneConfig = {}): TruncateConfig {
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new Error(`PruneConfig: unknown key "${key}" (allowed: thresholdChars, headChars, tailChars)`)
    }
  }
  const thresholdChars = config.thresholdChars ?? 8192
  const headChars = config.headChars ?? 4096
  const tailChars = config.tailChars ?? 1024
  if (!Number.isInteger(thresholdChars) || thresholdChars < 1) throw new Error('thresholdChars must be a positive integer')
  if (!Number.isInteger(headChars) || headChars < 0) throw new Error('headChars must be a non-negative integer')
  if (!Number.isInteger(tailChars) || tailChars < 0) throw new Error('tailChars must be a non-negative integer')
  return { thresholdChars, headChars, tailChars, marker: PRUNE_MARKER }
}

/** Deep-freeze a detached value, matching `dsh-llm`'s `freezeMessage`. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value as object)) deepFreeze((value as any)[key])
    Object.freeze(value)
  }
  return value
}

/**
 * Build the service. Pure apart from the session it is handed.
 * @param deps - pricing dependency.
 * @param config - raw plugin configuration.
 * @returns the ready service object.
 */
export function createPruner(deps: PrunerDeps, config: PruneConfig = {}): PrunerService {
  const resolved = resolvePruneConfig(config)

  const pruneContent = (blocks: readonly ContentBlock[]): ContentBlock[] | null => {
    const outcome = truncateContent(blocks, resolved)
    return outcome.kind === 'truncated' ? [...outcome.content] : null
  }

  const plan = (session: PrunableSession): PrunePlan => planPrune(session, deps, resolved)

  const pruneSession = (session: PrunableSession, options: PruneOptions = {}): PruneResult => {
    const pruned: PrunedEntry[] = []
    const skippedSelection: PruneSkipEntry[] = []
    const nothing = { pruned, charsRemoved: 0, skippedDelivered: 0, skippedUnknown: 0, skippedSelection }

    if (options.revision !== undefined) {
      const current = surfaceRevision(session)
      if (current !== options.revision) return { status: 'conflict', currentRevision: current, ...nothing }
    }
    const boundary = deliveredBoundary(session)
    const force = options.force === true
    if (boundary.unknown && !force) return { status: 'refused', ...nothing, skippedUnknown: 1 }

    const allow = options.seqs === undefined ? null : new Set(options.seqs)
    const toolNames = toolNameByCall(session)
    let charsRemoved = 0
    let skippedDelivered = 0
    for (const seq of [...session.surface.nodes]) {
      if (allow !== null && !allow.has(seq)) continue
      const event = session.eventAt(seq)
      if (event?.type !== 'tool/result') {
        if (allow !== null) skippedSelection.push({ seq, reason: 'not a tool/result node' })
        continue
      }
      if (seq <= boundary.seq && !force) {
        skippedDelivered += 1
        if (allow !== null) skippedSelection.push({ seq, reason: 'already delivered; add --force to rewrite it' })
        continue
      }
      const original = session.deriveEventMessage(event)
      const callId = typeof original.source?.callId === 'string' ? original.source.callId : ''
      const toolName = toolNames.get(callId) ?? '?'
      if (isSaveTokenOwnedResult(toolName, original.content)) {
        if (allow !== null) skippedSelection.push({ seq, reason: 'owned by save-token; expansion results and spill markers are never pruned' })
        continue
      }
      const content = pruneContent(original.content)
      if (content === null) {
        if (allow !== null) skippedSelection.push({ seq, reason: 'within budget, or no removable span' })
        continue
      }

      const charsBefore = measureContent(original.content)
      const charsAfter = measureContent(content)
      const message = deepFreeze(structuredClone({ ...original, content }))
      session.append('compaction/prune', {
        shadowedRange: { start: seq, end: seq },
        shadowedSeqs: [seq],
        shadowedTokenCount: deps.estimateMessage(original),
      })
      const replacement = session.append('tool/result', { ...event.data, message }, {
        surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
        sourceEventSeqs: [seq],
      })
      pruned.push({
        originalSeq: seq,
        replacementSeq: replacement.seq,
        callId: original.source?.callId ?? '',
        charsBefore,
        charsAfter,
      })
      charsRemoved += charsBefore - charsAfter
    }
    if (allow !== null) {
      for (const seq of allow) {
        if (!session.surface.nodes.includes(seq)) skippedSelection.push({ seq, reason: 'not in the current surface' })
      }
    }
    return { status: pruned.length > 0 ? 'applied' : 'empty', pruned, charsRemoved, skippedDelivered, skippedUnknown: 0, skippedSelection }
  }

  return { guarded: true, config: resolved, measureContent, pruneContent, plan, pruneSession }
}

/** Cordis plugin name for the service entry. */
export const name = 'context-editor-pruner'
/** The pruner prices every shadowed node, so the meter is required. */
export const inject = ['tokenMeter']

/**
 * Provide `toolResultPruner` in the mounting scope.
 * @param ctx - composed plugin context.
 * @param config - pruning budgets from the profile patch.
 */
export function apply(ctx: any, config: PruneConfig = {}): void {
  const meter = ctx.tokenMeter
  const service = createPruner({ estimateMessage: (message) => meter.estimateMessage(message) }, config)
  ctx.provide('toolResultPruner', service)

  // The service lives in an isolated group realm, so a root-level command cannot
  // reach it by scope lookup; publish it for `src/registry.ts` instead.
  const unregister = registerPruner(service)
  if (typeof ctx.effect === 'function') {
    ctx.effect(function* registerWithRegistry() {
      yield unregister
    }, 'context-editor-pruner: registry')
  }
}

/** Plugin object: the loader reads `inject` off the default export after unwrapping. */
export default { name, inject, apply }
