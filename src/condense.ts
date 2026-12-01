/**
 * Admission-time condensation: collapse repeated lines before any truncation.
 *
 * A blind head/tail window throws away signal as happily as noise: a 17K log of
 * one shape repeated 400 times loses exactly the kind of redundancy that costs
 * nothing to drop. This stage groups consecutive lines by a masked signature
 * (digits and long hex runs replaced), keeps the first and last of a long run,
 * and leaves everything else untouched. Truncation stays as the last resort for
 * genuinely unique bulk.
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { measureContent } from './truncate.ts'

/** Condensation budget for one tool result. */
export interface CondenseConfig {
  /** Collapse repeated lines at all. */
  readonly dedupe: boolean
  /** Consecutive same-shape lines needed before a run is collapsed. */
  readonly minRun: number
  /** A run must also hold at least this many characters to be worth collapsing. */
  readonly minRunChars: number
}

/** Shipped default: collapse only runs that are both long and bulky. */
export const DEFAULT_CONDENSE: CondenseConfig = { dedupe: true, minRun: 5, minRunChars: 400 }

/** Outcome of one condensation pass. */
export interface CondenseOutcome {
  readonly content: readonly ContentBlock[]
  /** Lines replaced by a marker. */
  readonly collapsed: number
  /** Characters saved. */
  readonly removed: number
  /** Whether the pass altered anything. */
  readonly touched: boolean
}

/** Mask the volatile part of a line so repeated shapes share one signature. */
export function lineSignature(line: string): string {
  return line.replace(/[0-9A-Fa-f]{8,}|\d+/g, '#')
}

/** Collapse consecutive same-shape runs in one text payload. */
function collapseRuns(text: string, config: CondenseConfig): { text: string; collapsed: number } {
  const lines = text.split('\n')
  const out: string[] = []
  let collapsed = 0
  let i = 0
  while (i < lines.length) {
    const signature = lineSignature(lines[i])
    let j = i + 1
    while (j < lines.length && lineSignature(lines[j]) === signature) j += 1
    const run = j - i
    const runChars = lines.slice(i, j).reduce((n, line) => n + line.length + 1, 0)
    if (run < config.minRun || runChars < config.minRunChars) {
      for (let k = i; k < j; k += 1) out.push(lines[k])
      i = j
      continue
    }
    const shape = signature.trim()
    const marker = shape === ''
      ? '… [context-editor: ' + run + ' blank lines] …'
      : '… [context-editor: ' + run + ' similar lines, shape: ' + shape.slice(0, 60) + '] …'
    const kept = lines[i].length + lines[j - 1].length + marker.length
    if (kept >= runChars) {
      for (let k = i; k < j; k += 1) out.push(lines[k])
      i = j
      continue
    }
    out.push(lines[i], marker, lines[j - 1])
    collapsed += run - 2
    i = j
  }
  return { text: out.join('\n'), collapsed }
}

/**
 * Condense repeated lines inside text blocks. Non-text blocks pass through in
 * place and cost nothing. Pure: never mutates the input blocks.
 */
export function condenseContent(blocks: readonly ContentBlock[], config: CondenseConfig = DEFAULT_CONDENSE): CondenseOutcome {
  if (!config.dedupe) return { content: blocks, collapsed: 0, removed: 0, touched: false }
  if (config.minRun < 3) throw new RangeError('condense minRun must be at least 3')
  const before = measureContent(blocks)
  let collapsed = 0
  const out: ContentBlock[] = []
  for (const block of blocks) {
    if (block.type !== 'text' || !block.text.includes('\n')) {
      out.push(block)
      continue
    }
    const result = collapseRuns(block.text, config)
    collapsed += result.collapsed
    out.push(result.collapsed === 0 ? block : { ...block, text: result.text })
  }
  const after = measureContent(out)
  if (collapsed === 0 || after >= before) return { content: blocks, collapsed: 0, removed: 0, touched: false }
  return { content: out, collapsed, removed: before - after, touched: true }
}
