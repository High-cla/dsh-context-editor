/**
 * Normalize provider usage shapes into one record.
 *
 * Anthropic reports input/cache read/cache creation tokens; OpenAI-compatible
 * providers report prompt tokens with a cached-token detail; some adapters report
 * a compact input/cached pair. Anything else is unknown, not zero (docs/10, P3).
 */

export interface NormalizedUsage {
  readonly inputTokens: number
  readonly cachedTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly shape: 'anthropic' | 'openai' | 'compact' | 'dsh'
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** Normalize one usage payload, or undefined when it carries no reliable counts. */
export function normalizeUsage(raw: unknown): NormalizedUsage | undefined {
  const usage = record(raw)
  if (usage === undefined) return undefined

  const input = count(usage.input_tokens)
  if (input !== undefined) {
    return {
      inputTokens: input,
      cachedTokens: count(usage.cache_read_input_tokens) ?? 0,
      cacheWriteTokens: count(usage.cache_creation_input_tokens) ?? 0,
      outputTokens: count(usage.output_tokens) ?? 0,
      shape: 'anthropic',
    }
  }
  const prompt = count(usage.prompt_tokens)
  if (prompt !== undefined) {
    const details = record(usage.prompt_tokens_details)
    return {
      inputTokens: prompt,
      cachedTokens: count(details?.cached_tokens) ?? 0,
      cacheWriteTokens: 0,
      outputTokens: count(usage.completion_tokens) ?? 0,
      shape: 'openai',
    }
  }
  // DSH's own TokenUsage (dsh-llm/src/types.ts:182) rides on assistant/message.
  const dshInput = count(usage.inputTokens)
  if (dshInput !== undefined) {
    return {
      inputTokens: dshInput,
      cachedTokens: count(usage.cacheReadTokens) ?? 0,
      cacheWriteTokens: count(usage.cacheWriteTokens) ?? 0,
      outputTokens: count(usage.outputTokens) ?? 0,
      shape: 'dsh',
    }
  }
  const compact = count(usage.input)
  if (compact !== undefined) {
    return {
      inputTokens: compact,
      cachedTokens: count(usage.cached) ?? 0,
      cacheWriteTokens: 0,
      outputTokens: count(usage.output) ?? 0,
      shape: 'compact',
    }
  }
  return undefined
}

/** One provider usage sample, as the cache model consumes it. */
export interface UsageSample {
  readonly inputTokens: number
  readonly cachedTokens?: number
}

/**
 * The most recent `assistant/message` usage in this Session log.
 *
 * `assistant/message` carries the step's TokenUsage (dsh-session/src/types.ts:349-357),
 * so the cut estimate and its later reconciliation use reported numbers rather than
 * local guesses whenever the adapter reported any.
 */
export function latestUsageSample(log: readonly { readonly type: string; readonly data?: unknown }[]): UsageSample | undefined {
  if (!Array.isArray(log)) return undefined
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const event = log[index]
    if (event?.type !== 'assistant/message') continue
    const usage = record(record(event.data)?.usage)
    const input = count(usage?.inputTokens)
    if (input === undefined) continue
    return { inputTokens: input, cachedTokens: count(usage?.cacheReadTokens) ?? 0 }
  }
  return undefined
}