/**
 * M2 admission-time truncation.
 *
 * Deterministic head/middle/tail truncation applied to tool-result content
 * BEFORE it enters the session surface. Unlike the built-in surface pruner,
 * this never rewrites delivered nodes: the model receives the bounded text
 * exactly once, so no later replacement can invalidate the prefix cache.
 *
 * Text is sliced by Unicode code point, never by UTF-16 code unit, so a
 * retained boundary cannot split a surrogate pair. Rich (non-text) blocks keep
 * their original order and cost zero budget.
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

/** Truncation budget for one tool result. */
export interface TruncateConfig {
  /** Truncate when total text exceeds this many Unicode code points. */
  readonly thresholdChars: number
  /** Maximum leading code points retained. */
  readonly headChars: number
  /** Maximum trailing code points retained. */
  readonly tailChars: number
  /** Marker inserted exactly once at the removed middle. */
  readonly marker: string
}

/** Per-tool override of the default budget. */
export type ToolBudget = Partial<TruncateConfig>

/** Why a result was left untouched. */
export type TruncateSkip = 'within-budget' | 'no-removable-span' | 'not-smaller'

/** Outcome of one truncation attempt. */
export type TruncateOutcome =
  | { readonly kind: 'truncated'; readonly content: readonly ContentBlock[]; readonly charsBefore: number; readonly charsAfter: number; readonly removed: number }
  | { readonly kind: 'skipped'; readonly reason: TruncateSkip; readonly chars: number }

/** Shipped default budget: condensation runs first, so truncation is the rare fallback. */
export const DEFAULT_CONFIG: TruncateConfig = {
  thresholdChars: 16384,
  headChars: 4096,
  tailChars: 1024,
  marker: '\n… [context-editor: middle pruned] …\n',
}

/** Count Unicode code points across text blocks; non-text blocks cost zero. */
export function measureContent(blocks: readonly ContentBlock[]): number {
  let n = 0
  for (const block of blocks) {
    if (block.type === 'text') for (const _ of block.text) n += 1
  }
  return n
}

/** Code points in a string, surrogate-pair safe. */
export function codePointLength(text: string): number {
  let n = 0
  for (const _ of text) n += 1
  return n
}

/**
 * Truncate over-budget content, or explain why it was left alone.
 * Pure: never mutates the input blocks.
 */
export function truncateContent(blocks: readonly ContentBlock[], config: TruncateConfig): TruncateOutcome {
  const charsBefore = measureContent(blocks)
  if (charsBefore <= config.thresholdChars) {
    return { kind: 'skipped', reason: 'within-budget', chars: charsBefore }
  }

  const dropStart = config.headChars
  const dropEnd = charsBefore - config.tailChars
  const out: ContentBlock[] = []
  let consumed = 0
  let markerInserted = false

  for (const block of blocks) {
    if (block.type !== 'text') {
      out.push(block)
      continue
    }
    const points = Array.from(block.text)
    const blockStart = consumed
    const blockEnd = blockStart + points.length
    const headEnd = Math.min(points.length, Math.max(0, dropStart - blockStart))
    const tailStart = Math.min(points.length, Math.max(0, dropEnd - blockStart))
    const intersects = blockStart < dropEnd && blockEnd > dropStart
    const marker = intersects && !markerInserted ? config.marker : ''
    if (marker.length > 0) markerInserted = true
    const text = points.slice(0, headEnd).join('') + marker + points.slice(tailStart).join('')
    if (text.length > 0) out.push({ ...block, text })
    consumed = blockEnd
  }

  // No removable text span means the budget cannot be met without dropping
  // content the caller did not ask to drop; fail closed and keep the original.
  if (!markerInserted) return { kind: 'skipped', reason: 'no-removable-span', chars: charsBefore }

  const charsAfter = measureContent(out)
  if (charsAfter >= charsBefore) return { kind: 'skipped', reason: 'not-smaller', chars: charsBefore }

  return { kind: 'truncated', content: out, charsBefore, charsAfter, removed: charsBefore - charsAfter }
}

/** Resolve a per-tool budget over the shipped default. */
export function resolveConfig(base: TruncateConfig, override?: ToolBudget): TruncateConfig {
  if (override === undefined) return base
  return {
    thresholdChars: override.thresholdChars ?? base.thresholdChars,
    headChars: override.headChars ?? base.headChars,
    tailChars: override.tailChars ?? base.tailChars,
    marker: override.marker ?? base.marker,
  }
}
