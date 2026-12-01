/**
 * M2 admission guard: bound a tool result's model-facing content at the moment
 * it is accepted, before it can enter the session surface.
 *
 * Registered on the `tools/post-execute` waterfall. The guard runs AFTER
 * `next()`, so earlier policy decisions win:
 * - `block` is never touched.
 * - An `accept` that replaced the canonical `value` is never touched: its
 *   content is produced by the tool definition's renderer, not by this hook.
 * - An `accept` carrying explicit `content` is bounded as given.
 * - A bare `accept` (neither field) is the waterfall's terminal decision and
 *   carries no content of its own, so the guard falls back to the dispatched
 *   result's `content` — that is what the model would otherwise see. The
 *   canonical value is left alone, so downstream readers keep full fidelity.
 *
 * Within a candidate, condensation runs before truncation: repeated log lines
 * are collapsed to a marker first, and only genuinely unique bulk is cut.
 */
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { DEFAULT_CONDENSE, condenseContent } from './condense.ts'
import type { CondenseConfig } from './condense.ts'
import { findExternalPointer } from './external.ts'
import { measureContent, resolveConfig, truncateContent } from './truncate.ts'
import type { ToolBudget, TruncateConfig } from './truncate.ts'

/** Which accept shape the guard observed. */
export type AcceptShape = 'content' | 'bare' | 'value' | 'blocked'

/** One guard decision, kept pure so it is testable without a harness. */
export interface GuardOutcome {
  readonly decision: PostToolDecision
  /** Whether this guard rewrote the content. */
  readonly changed: boolean
  /** Characters removed, when the guard rewrote. */
  readonly removed: number
  /** Which accept shape the guard saw. */
  readonly shape: AcceptShape
  /** Characters in the candidate content before any rewrite. */
  readonly before: number
  /** Repeated lines replaced by a marker. */
  readonly collapsed: number
  /** Whether another plugin owns this payload, so the guard left it alone. */
  readonly protectedExternal: boolean
  /** Which external owner was detected, when protected. */
  readonly externalOwner?: string
}

/** Options for {@link admitResult}. */
export interface GuardOptions {
  readonly config: TruncateConfig
  /** Per-tool overrides keyed by tool name. */
  readonly toolBudgets?: Readonly<Record<string, ToolBudget>>
  /** Extra trailing window for failed results, so error roots survive. */
  readonly errorTailChars?: number
  /** Condensation budget; repeated lines are collapsed before truncation. */
  readonly condense?: CondenseConfig
}

/**
 * Apply the admission budget to one waterfall decision.
 * Pure with respect to the decision and the result.
 */
export function admitResult(
  exec: Pick<ToolExecution, 'name'>,
  result: Pick<ToolExecutionResult, 'isError' | 'content'>,
  decision: PostToolDecision,
  options: GuardOptions,
): GuardOutcome {
  if (decision.kind !== 'accept') {
    return { decision, changed: false, removed: 0, shape: 'blocked', before: 0, collapsed: 0, protectedExternal: false }
  }
  // The value-carrying variant re-renders content from the canonical value.
  if ('value' in decision && decision.value !== undefined) {
    return { decision, changed: false, removed: 0, shape: 'value', before: 0, collapsed: 0, protectedExternal: false }
  }

  const explicit = 'content' in decision && decision.content !== undefined ? decision.content : undefined
  const candidate = explicit ?? result.content
  const shape: AcceptShape = explicit === undefined ? 'bare' : 'content'
  if (candidate === undefined || candidate.length === 0) {
    return { decision, changed: false, removed: 0, shape, before: 0, collapsed: 0, protectedExternal: false }
  }

  const base = resolveConfig(options.config, options.toolBudgets?.[exec.name])
  const config = result.isError
    ? { ...base, tailChars: Math.max(base.tailChars, options.errorTailChars ?? base.tailChars * 2) }
    : base

  const before = measureContent(candidate)
  // A pointer into another plugin's storage is not ours to rewrite: the payload
  // may be short (already spilled) or huge, and either way the marker is the
  // only handle the model has.
  const external = findExternalPointer(candidate)
  if (external.hit) {
    return { decision, changed: false, removed: 0, shape, before, collapsed: 0, protectedExternal: true, externalOwner: external.owner }
  }
  // Condense first: repeated lines are noise, and dropping them keeps the
  // shape of the payload (head, tail, first occurrence of every variant).
  const condensed = condenseContent(candidate, options.condense ?? DEFAULT_CONDENSE)
  const truncated = truncateContent(condensed.content, config)
  const finalContent = truncated.kind === 'truncated' ? truncated.content : condensed.content
  const changed = truncated.kind === 'truncated' || condensed.touched
  if (!changed) return { decision, changed: false, removed: 0, shape, before, collapsed: 0, protectedExternal: false }

  const after = measureContent(finalContent)
  if (after >= before) return { decision, changed: false, removed: 0, shape, before, collapsed: 0, protectedExternal: false }

  const next: PostToolDecision = {
    kind: 'accept',
    content: [...finalContent],
    ...(decision.additionalContexts === undefined ? {} : { additionalContexts: decision.additionalContexts }),
  }
  return { decision: next, changed: true, removed: before - after, shape, before, collapsed: condensed.collapsed, protectedExternal: false }
}
