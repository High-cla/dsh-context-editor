/**
 * Minimal text measurement used by the request-side cut receipt.
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

/** Count Unicode code points across text blocks; non-text blocks cost zero. */
export function measureContent(blocks: readonly ContentBlock[]): number {
  let n = 0
  for (const block of blocks) {
    if (block.type === 'text') for (const _ of block.text) n += 1
  }
  return n
}
