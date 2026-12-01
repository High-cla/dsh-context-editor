/**
 * The minimal session surface shared by the planner and the pruner, plus the
 * cheap content fingerprints both need for change detection.
 *
 * Kept in its own module so `planner.ts` and `pruner.ts` never import each other.
 */
import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { deliveredBoundary } from './delivery.ts'

/** Minimal session surface the planner reads and the pruner writes through. */
export interface PrunableSession {
  readonly log: readonly { readonly seq: number; readonly type: string; readonly data?: unknown }[]
  readonly surface: { readonly nodes: readonly number[] }
  eventAt(seq: number): any
  deriveEventMessage(event: unknown): any
  append(type: string, data: unknown, options?: unknown): { seq: number }
}

/** Stable fingerprint of one content payload; block order and types included. */
export function contentFingerprint(blocks: readonly ContentBlock[]): string {
  const hash = createHash('sha256')
  for (const block of blocks) {
    hash.update(block.type).update('\u0000')
    if (block.type === 'text') hash.update(block.text)
    hash.update('\u0001')
  }
  return hash.digest('hex').slice(0, 16)
}

/**
 * Revision token for the model-visible surface.
 *
 * Walks `surface.nodes` in surface order — replacement seqs are not monotonic,
 * so sorting by seq would miss reordering — and folds in every message payload.
 * The delivery boundary is folded in as well: dispatch alone (a new
 * `request/header`) moves nodes from "safe to rewrite" to "delivered", which
 * invalidates a preview even though the surface content is unchanged.
 */
export function surfaceRevision(session: PrunableSession): string {
  const boundary = deliveredBoundary(session)
  const hash = createHash('sha256')
  for (const seq of session.surface.nodes) {
    hash.update(String(seq)).update(':')
    try {
      const message = session.deriveEventMessage(session.eventAt(seq))
      if (Array.isArray(message?.content)) hash.update(contentFingerprint(message.content))
    } catch {
      hash.update('unreadable')
    }
    hash.update('\u0001')
  }
  hash.update('|').update(String(boundary.seq)).update(boundary.unknown ? '?' : '!')
  return hash.digest('hex').slice(0, 12)
}

/**
 * The session's creation directory, when the store recorded one. `dsh-session`
 * validates it as an absolute path, so a caller may resolve against it directly;
 * a missing or unusable value falls back to the caller's own default.
 */
export function sessionCwd(session: { readonly header?: { readonly cwd?: string } }): string | undefined {
  const cwd = session.header?.cwd
  return typeof cwd === 'string' && isAbsolute(cwd) ? cwd : undefined
}
