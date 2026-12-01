/**
 * External pointers: payloads whose owner is another plugin.
 *
 * A spill locator or a provider marker is a *pointer*: the recoverable original
 * sits behind it, in another plugin's storage. Rewriting the surrounding text or
 * cutting the marker out destroys the only handle the model has, so such a result
 * must be left byte-identical — the same rule M5 already applies to save-token
 * results (docs/08-plugin-coordination.md §3.3).
 */

/** One recognisable external owner pattern. */
interface ExternalPattern {
  /** Human-readable owner, used in reports and tests. */
  readonly owner: string
  /** Matcher over one text payload. */
  readonly pattern: RegExp
}

/** Patterns owned by other plugins; order matters only for reporting. */
const PATTERNS: readonly ExternalPattern[] = [
  { owner: 'save-token spill locator', pattern: /\[save-token #[0-9a-z]+/i },
  { owner: 'save-token expand tool', pattern: /save_token_expand tool with id/i },
  { owner: 'provider compress marker', pattern: /\[±\s*[\d,]+\s*chars\]/ },
  { owner: 'live-compact checkpoint', pattern: /\[live-compact[^\]]*\]/i },
]

/** Result of scanning one payload for external ownership. */
export interface ExternalPointer {
  /** Whether the payload belongs to another plugin. */
  readonly hit: boolean
  /** Which owner was detected. */
  readonly owner?: string
}

/**
 * Scan content blocks for another plugin's pointer.
 * @param blocks - model-facing content blocks.
 */
export function findExternalPointer(
  blocks: readonly { readonly type: string; readonly text?: string }[],
): ExternalPointer {
  for (const block of blocks) {
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    for (const candidate of PATTERNS) {
      if (candidate.pattern.test(block.text)) return { hit: true, owner: candidate.owner }
    }
  }
  return { hit: false }
}
