/**
 * Receipts and diagnostics: every user-visible line the command prints.
 *
 * Kept out of the handler so the wording, the number formatting and the ordering are
 * testable without a host, and so the handler stays orchestration only
 * (docs/12-follow-up-development-roadmap.md, P2-B).
 */
import { createHash } from 'node:crypto'
import { charsOfMessage, estimateTokens, tokenLabel } from './adapters/token-estimate.ts'
import type { TokenEstimate, TokenMeterLike } from './adapters/token-estimate.ts'
import { estimateCutCost } from './cache/cost-model.ts'
import type { ProviderPrices } from './cache/cost-model.ts'
import type { BillionProbe } from './adapters/billion-context.ts'
import type { CutFilterState, MessageLike } from './cut-filter.ts'
import type { CutPoint, CutStoreStatus } from './cut-store.ts'

/** Hex characters kept from the operation fingerprint. */
export const DEFAULT_OPERATION_LENGTH = 16
/** Shortest fingerprint that still distinguishes neighbouring clicks. */
export const MIN_OPERATION_LENGTH = 4

/**
 * Thousands-separated integer, independent of the host locale.
 * @param value - the number, or undefined when unknown.
 * @returns the formatted digits, or 'unknown'.
 */
export function formatCount(value: number | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'unknown'
  const negative = value < 0
  const digits = String(Math.abs(Math.trunc(value)))
  let out = ''
  for (let index = 0; index < digits.length; index += 1) {
    if (index > 0 && (digits.length - index) % 3 === 0) out += ','
    out += digits[index]
  }
  return negative ? '-' + out : out
}

/**
 * Code points of one message list.
 * @param messages - derived messages.
 * @returns the character count.
 */
export function charsOf(messages: readonly MessageLike[]): number {
  let total = 0
  for (const message of messages) total += charsOfMessage(message)
  return total
}

/**
 * Operation id: a short fingerprint of the cut that is stable across clicks.
 * @param sessionId - Session identity.
 * @param cut - the recorded cut.
 * @param length - hex characters to keep.
 * @returns the fingerprint.
 */
export function operationId(sessionId: string, cut: CutPoint, length: number = DEFAULT_OPERATION_LENGTH): string {
  const digest = createHash('sha256')
    .update(sessionId).update('\u0000')
    .update(cut.afterMessageId).update('\u0000')
    .update(String(cut.turn ?? '')).update('\u0000')
    .update(String(cut.keptMessages))
  return digest.digest('hex').slice(0, Math.max(MIN_OPERATION_LENGTH, length))
}

/**
 * Cost line; unpriced unless the profile supplies prices.
 * @param prices - price table, when configured.
 * @param keptTokens - retained token estimate.
 * @param droppedTokens - removed token estimate.
 * @returns the line.
 */
export function cacheLine(prices: ProviderPrices | undefined, keptTokens: number, droppedTokens: number): string {
  if (prices === undefined) return 'cache: not priced (no cache.prices in this profile); the cut still applies'
  const estimate = estimateCutCost({ retainedTokens: keptTokens, removedTokens: droppedTokens, prices, cacheState: 'unknown' })
  return 'cache: retained ~' + formatCount(estimate.retainedTokens) + ' token(s) re-read once at input price after the cut ('
    + estimate.confidence + '); dropped ~' + formatCount(estimate.removedTokens) + ' token(s) per request'
}

/**
 * The provider-ownership line; purely informational now that nothing is written.
 * @param probe - the probe result, when the adapter ran.
 * @returns the line, or undefined.
 */
export function providerLine(probe: BillionProbe | undefined): string | undefined {
  if (probe === undefined) return undefined
  const generation = probe.generation === undefined ? '' : ' · generation ' + probe.generation
  return 'billion-context: ' + probe.mode + generation + ' (informational; this plugin writes no provider or log state)'
}

/** Everything the success receipt shows. */
export interface CutReceiptInput {
  readonly sessionId: string
  readonly cut: CutPoint
  readonly kept: readonly MessageLike[]
  readonly dropped: readonly MessageLike[]
  readonly cutFile: string
  readonly tokenMeter?: TokenMeterLike
  readonly prices?: ProviderPrices
  readonly probe?: BillionProbe
  readonly operationLength?: number
}

/**
 * The success receipt; one fact per line, no message text, no dropped id list.
 * @param input - the recorded cut and its inputs.
 * @returns the text.
 */
export function cutReceipt(input: CutReceiptInput): string {
  const keptChars = charsOf(input.kept)
  const droppedChars = charsOf(input.dropped)
  const keptTokens: TokenEstimate = estimateTokens(input.kept, input.tokenMeter)
  const droppedTokens: TokenEstimate = estimateTokens(input.dropped, input.tokenMeter)
  const cut = input.cut
  const lines = [
    'cut point set after ' + (cut.turn === undefined ? 'the message' : 'turn ' + String(cut.turn)) + ' · boundary message ' + cut.afterMessageId,
    'kept ' + formatCount(input.kept.length) + ' model-visible message(s) · approximately ' + formatCount(keptChars)
      + ' characters (~' + formatCount(keptTokens.tokens) + ' tokens, ' + tokenLabel(keptTokens.source) + ')',
    'dropped ' + formatCount(input.dropped.length) + ' message(s) after it · approximately ' + formatCount(droppedChars)
      + ' characters (~' + formatCount(droppedTokens.tokens) + ' tokens, ' + tokenLabel(droppedTokens.source) + ')'
      + ' — every later request in this Session omits exactly these messages, and anything you send afterwards is never dropped',
    'the stored log is untouched: nothing was appended or replaced, so reload, forking and the other plugins stay unaffected',
    'the GUI transcript keeps every message (DSH cannot delete transcript text in place; a session fork is the only way)',
    'cut point: ' + input.cutFile + ' (this Session only; /context-prune clear removes it)',
    cacheLine(input.prices, keptTokens.tokens, droppedTokens.tokens),
    providerLine(input.probe) ?? '',
    'operation ' + operationId(input.sessionId, cut, input.operationLength),
  ]
  return lines.filter((line) => line !== '').join('\n')
}

/** Everything the status report shows. */
export interface StatusReportInput {
  readonly sessionId: string
  readonly live?: CutFilterState
  readonly status: CutStoreStatus
  readonly cutFile: string
  readonly restoreFailure?: string
}

/**
 * Read-only diagnostic: live filter, stored cut, and whether they agree.
 * @param input - the observed state.
 * @returns the report, one fact per line, without message text or id lists.
 */
export function statusReport(input: StatusReportInput): string {
  const lines: string[] = []
  const live = input.live
  if (live === undefined) {
    lines.push('filter: not installed on this Session (no request filter is active)')
  } else {
    lines.push('filter: installed · boundary ' + live.afterMessageId
      + ' · dropping ' + formatCount(live.droppedIds.length) + ' recorded id(s)')
    const stats = live.stats
    lines.push('request stats: ' + formatCount(stats.applications) + ' application(s) · last kept ' + formatCount(stats.lastKept)
      + ' · last dropped ' + formatCount(stats.lastDropped) + ' · last missing ' + formatCount(stats.lastMissing)
      + ' · fully stale ' + formatCount(stats.staleReads) + ' · partially stale ' + formatCount(stats.partialStaleReads))
  }
  const status = input.status
  const stored = status.kind === 'missing' || status.kind === 'valid' ? status.cuts[input.sessionId] : undefined
  if (status.kind === 'missing' || status.kind === 'valid') {
    lines.push('stored state: ' + status.kind + ' · ' + input.cutFile)
  } else {
    lines.push('stored state: ' + status.kind + ' · ' + input.cutFile + ' — ' + status.reason)
  }
  if (stored === undefined) {
    lines.push('stored cut: none for this Session')
  } else {
    lines.push('stored cut: boundary ' + stored.afterMessageId + ' · dropping ' + formatCount(stored.droppedIds.length)
      + ' recorded id(s) · recorded at ' + (stored.createdAt === '' ? 'unknown' : stored.createdAt))
  }
  if (status.kind !== 'missing' && status.kind !== 'valid') {
    lines.push('consistency: not comparable — the cut-point file is ' + status.kind)
  } else if (live === undefined && stored === undefined) {
    lines.push('consistency: nothing is set for this Session')
  } else if (live === undefined) {
    lines.push('consistency: stored only — the file has a cut and no filter is installed yet (installed on the next request, or run truncate again)')
  } else if (stored === undefined) {
    lines.push('consistency: mismatch — a live filter exists but the file records no cut for this Session')
  } else if (live.afterMessageId !== stored.afterMessageId) {
    lines.push('consistency: mismatch — boundary differs (live ' + live.afterMessageId + ' · stored ' + stored.afterMessageId + ')')
  } else if (live.droppedIds.join('\u0000') !== stored.droppedIds.join('\u0000')) {
    lines.push('consistency: mismatch — the recorded id sets differ (' + formatCount(live.droppedIds.length) + ' live · ' + formatCount(stored.droppedIds.length) + ' stored)')
  } else {
    lines.push('consistency: consistent — the live filter matches the stored cut')
  }
  if (input.restoreFailure !== undefined) lines.push('last restore failure: ' + input.restoreFailure)
  lines.push('status is read-only: nothing was installed, repaired or written')
  return lines.join('\n')
}
