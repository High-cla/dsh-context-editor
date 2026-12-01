/**
 * M7 provider context status: read Billion Context's own context figures.
 *
 * Why this exists: when Billion Context folds provider history, the DSH surface
 * is no longer the provider's context. Any report that shows one number is
 * wrong, so the surface estimate and the provider estimate are rendered as two
 * separate lines, and an unreachable status endpoint yields `unknown` rather
 * than a guess.
 *
 * Billion Context exposes its admin surface over HTTP (`/__bili/status` and the
 * `/acp` panel). In native DSH plugin mode no separate proxy port has to exist,
 * so every probe is best-effort and the caller must tolerate `unknown`.
 */

/** One provider reading: figures came from a reachable endpoint. */
export interface BillionContextReading {
  readonly kind: 'billion-context'
  /** Endpoint that answered. */
  readonly endpoint: string
  /** Flattened numeric fields, keyed by their dotted path. */
  readonly fields: Readonly<Record<string, number>>
}

/** No trustworthy provider figures: the report must say so. */
export interface UnknownReading {
  readonly kind: 'unknown'
  /** One line explaining why no figure is available. */
  readonly reason: string
  /** Endpoints that were probed, in order. */
  readonly tried: readonly string[]
}

/** Result of probing for provider-side context figures. */
export type ProviderContextReading = BillionContextReading | UnknownReading

/** Options for one probe; every dependency is injectable so tests stay offline. */
export interface ProviderProbeOptions {
  /** Environment to read endpoint hints from; defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** `fetch` replacement for tests. */
  readonly fetchImpl?: typeof fetch
  /** Per-request budget in milliseconds. */
  readonly timeoutMs?: number
  /** Explicit endpoints (plugin config) that beat every environment hint. */
  readonly endpoints?: readonly string[]
}

/** Default per-request budget: a status probe must never stall a command. */
export const DEFAULT_PROVIDER_TIMEOUT_MS = 1500

/** Endpoints tried when nothing is configured. 8787 is Billion Context's default port. */
const DEFAULT_ENDPOINTS: readonly string[] = [
  'http://127.0.0.1:8787/__bili/status',
  'http://127.0.0.1:8788/__bili/status',
]

/** Field names worth reporting; everything else stays out of the report. */
const FIGURE_KEY = /token|context|compact|saved|usage|window/i

/** Drop a trailing slash so path joining stays predictable. */
function trimBase(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

/**
 * Resolve the endpoints to probe, most specific first.
 * @param options - probe options; `endpoints` beats every environment hint.
 */
export function discoverEndpoints(options: ProviderProbeOptions = {}): string[] {
  const explicit = (options.endpoints ?? []).map(trimBase).filter((url) => url !== '')
  if (explicit.length > 0) return Array.from(new Set(explicit))
  const env = options.env ?? process.env
  const out: string[] = []
  const statusUrl = env.BILLION_CONTEXT_STATUS_URL
  if (typeof statusUrl === 'string' && statusUrl.trim() !== '') out.push(trimBase(statusUrl))
  const proxyBase = env.BILLION_CONTEXT_PROXY
  if (typeof proxyBase === 'string' && proxyBase.trim() !== '') out.push(trimBase(proxyBase) + '/__bili/status')
  for (const fallback of DEFAULT_ENDPOINTS) out.push(fallback)
  return Array.from(new Set(out))
}

/**
 * Flatten interesting numeric fields out of a status payload.
 * @param payload - decoded JSON body.
 */
function collectFigures(payload: unknown): Record<string, number> {
  const fields: Record<string, number> = {}
  const walk = (node: unknown, prefix: string, depth: number): void => {
    if (depth > 3 || node === null || typeof node !== 'object') return
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const path = prefix === '' ? key : prefix + '.' + key
      if (typeof value === 'number' && Number.isFinite(value)) {
        if (FIGURE_KEY.test(key)) fields[path] = value
      } else if (typeof value === 'object' && value !== null) {
        walk(value, path, depth + 1)
      }
    }
  }
  walk(payload, '', 0)
  return fields
}

/**
 * Probe Billion Context for its own context figures.
 *
 * Never throws: an unreachable, unauthorized, or uninformative endpoint is an
 * `unknown` reading, because a stale or invented figure would silently justify
 * writes against a history this process does not own.
 * @param options - probe options; all dependencies are injectable.
 */
export async function readProviderContext(options: ProviderProbeOptions = {}): Promise<ProviderContextReading> {
  const endpoints = discoverEndpoints(options)
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS
  const problems: string[] = []

  for (const endpoint of endpoints) {
    let response: Response
    try {
      response = await fetchImpl(endpoint, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      } as RequestInit)
    } catch (error) {
      problems.push(endpoint + ': ' + describeError(error))
      continue
    }
    if (response.status !== 200) {
      problems.push(endpoint + ': HTTP ' + response.status)
      continue
    }
    let payload: unknown
    try {
      payload = await response.json()
    } catch (error) {
      problems.push(endpoint + ': unreadable JSON (' + describeError(error) + ')')
      continue
    }
    const fields = collectFigures(payload)
    if (Object.keys(fields).length === 0) {
      problems.push(endpoint + ': answered but reported no context figures')
      continue
    }
    return { kind: 'billion-context', endpoint, fields }
  }

  const detail = problems.length === 0 ? 'no endpoint configured' : problems.join('; ')
  return { kind: 'unknown', reason: 'no /__bili endpoint answered — ' + detail, tried: endpoints }
}

/** Message text of an unknown thrown value. */
function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** Thousands-separated integer. */
function num(value: number): string {
  return value.toLocaleString('en-US')
}

/**
 * One-line provider summary for the prune preview header.
 * @param reading - probe result.
 */
export function formatProviderLine(reading: ProviderContextReading): string {
  if (reading.kind === 'unknown') return 'provider: unknown — ' + reading.reason
  const entries = Object.entries(reading.fields)
  const shown = entries.slice(0, 3).map(([key, value]) => key + ' ' + num(value))
  const more = entries.length > shown.length ? ' (+' + (entries.length - shown.length) + ' more)' : ''
  return 'provider: billion-context via ' + reading.endpoint + ' · ' + shown.join(' · ') + more
}

/**
 * Full provider report, deliberately separate from the DSH surface estimate.
 * @param reading - probe result.
 */
export function formatProviderReading(reading: ProviderContextReading): string {
  const lines: string[] = [formatProviderLine(reading)]
  if (reading.kind === 'unknown') {
    for (const endpoint of reading.tried) lines.push('  tried ' + endpoint)
    lines.push('  provider context is unknown, so no write may treat the DSH surface as the provider history.')
    return lines.join('\n')
  }
  for (const [key, value] of Object.entries(reading.fields)) lines.push('  ' + key.padEnd(32) + num(value))
  lines.push('these are provider-side figures; the DSH surface estimate is reported separately by /context-prune.')
  return lines.join('\n')
}
