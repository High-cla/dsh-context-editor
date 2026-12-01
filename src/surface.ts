/**
 * Minimal Session surface for the manual turn cut.
 *
 * Only what a cut needs: the current surface node list, message projection,
 * one code-point measure and a revision fingerprint. The M2/M3 pipeline that
 * used to share these helpers is gone (docs/10-follow-up-roadmap.md P1), so this
 * module has no dependency on truncation, delivery boundaries or token meters.
 */
import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

/** The slice of a Session this feature reads, plus the one append it writes. */
export interface CutSession {
  readonly log: readonly { readonly seq: number; readonly type: string; readonly data?: unknown }[]
  readonly surface: { readonly nodes: readonly number[] }
  readonly header?: { readonly cwd?: string }
  eventAt(seq: number): any
  deriveEventMessage(event: unknown): any
  append(type: string, data: unknown, options?: unknown): { seq: number }
}

/** Count Unicode code points across text blocks; non-text blocks cost zero. */
export function measureContent(blocks: readonly ContentBlock[]): number {
  let n = 0
  for (const block of blocks) {
    if (block.type === 'text') for (const _ of block.text) n += 1
  }
  return n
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
 * so sorting by seq would miss reordering.
 * @param session - session to fingerprint; never mutated.
 */
export function surfaceRevision(session: CutSession): string {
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
  return hash.digest('hex').slice(0, 16)
}

/**
 * The session's creation directory, when the store recorded one.
 * @param session - session header source.
 */
export function sessionCwd(session: { readonly header?: { readonly cwd?: string } }): string | undefined {
  const cwd = session.header?.cwd
  return typeof cwd === 'string' && isAbsolute(cwd) ? cwd : undefined
}
