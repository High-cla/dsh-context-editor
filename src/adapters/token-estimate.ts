/**
 * Token estimates for the receipt, with their provenance.
 *
 * The receipt must never look like measured provider usage. Two sources exist:
 *
 * 1. The host's token meter, when the profile provides one and it answers for every
 *    message. `estimateMessage()` is still a heuristic on the host side.
 * 2. A local fallback of one token per four code points.
 *
 * `TokenMeter.measure(session)` is deliberately NOT used: it measures the Session's
 * durable replay surface, while this plugin only changes `deriveMessages()` results.
 * Measuring the log would report a total the provider never receives
 * (see docs/05-implementation-and-tests.md, token estimate section).
 */
import { measureContent } from '../surface.ts'

/** The message slice the estimator needs. */
export interface EstimableMessage {
  readonly id?: unknown
  readonly content?: unknown
}

/** The host service this adapter understands, structurally. */
export interface TokenMeterLike {
  /** Heuristic estimate of one model-visible message. */
  estimateMessage?: (message: unknown) => unknown
}

/** Where the number came from. */
export type TokenSource = 'meter' | 'heuristic' | 'mixed'

/** One estimate plus its provenance. */
export interface TokenEstimate {
  readonly tokens: number
  readonly source: TokenSource
}

/** Code points of one message's content blocks. */
export function charsOfMessage(message: unknown): number {
  if (message === null || typeof message !== 'object') return 0
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return 0
  return measureContent(content as Parameters<typeof measureContent>[0])
}

/** One token per four code points; the documented fallback. */
export function heuristicTokens(chars: number): number {
  return Math.round(chars / 4)
}

/**
 * Estimate the token count of one message list.
 * @param messages - derived model-visible messages.
 * @param meter - host token meter, when the profile provides one.
 * @returns the total and which source produced it.
 */
export function estimateTokens(messages: readonly EstimableMessage[], meter?: TokenMeterLike): TokenEstimate {
  const estimate = meter?.estimateMessage
  if (typeof estimate !== 'function') return { tokens: heuristicTotal(messages), source: 'heuristic' }
  let total = 0
  let fromMeter = 0
  let fromHeuristic = 0
  for (const message of messages) {
    const value = readEstimate(estimate, message)
    if (value === undefined) {
      total += heuristicTokens(charsOfMessage(message))
      fromHeuristic += 1
    } else {
      total += value
      fromMeter += 1
    }
  }
  const source: TokenSource = fromHeuristic === 0 ? 'meter' : fromMeter === 0 ? 'heuristic' : 'mixed'
  return { tokens: total, source }
}

function heuristicTotal(messages: readonly EstimableMessage[]): number {
  let total = 0
  for (const message of messages) total += heuristicTokens(charsOfMessage(message))
  return total
}

/** Call the host estimator without letting a broken meter break the click. */
function readEstimate(estimate: (message: unknown) => unknown, message: unknown): number | undefined {
  try {
    const value = estimate.call(undefined, message)
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined
  } catch {
    return undefined
  }
}

/** The label a receipt shows next to an estimate. */
export function tokenLabel(source: TokenSource): string {
  if (source === 'meter') return 'estimated by the host token meter'
  if (source === 'mixed') return 'estimated · host token meter + characters/4 for the rest'
  return 'estimated · characters/4'
}
