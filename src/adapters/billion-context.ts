/**
 * Billion Context adapter — read-only evidence about who owns provider history.
 *
 * Bili intercepts the provider wire in native DSH mode and keeps its own fold
 * ledger (~/.local/state/billion-context). It exposes no public API that maps a
 * DSH turn or seq onto its folded ranges, so this adapter never claims a mapping:
 * it reports what it could read, names the files, and lets the write gate decide.
 * Nothing here writes to, rebuilds or repairs bili state (docs/10, P2). Since the
 * cut became request-side only (docs/09), the probe is informational: it never
 * blocks a click, it only tells the receipt who else sees this Session's history.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type BillionMode = 'absent' | 'native' | 'proxy' | 'unknown'

export interface BillionProbe {
  /** Who owns the provider request, as far as the files and env prove it. */
  readonly mode: BillionMode
  /** True when bili already recorded this Session id. */
  readonly sessionSeen: boolean
  /** Bili publishes no turn/seq mapping; this stays unavailable by contract. */
  readonly mapping: 'unavailable'
  /** `lastSeen` generation for this Session, when the ledger names it. */
  readonly generation?: number
  /** Files that produced the verdict, for the audit receipt. */
  readonly sources: readonly string[]
  readonly reason?: string
}

export interface ProbeInput {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly sessionId?: string
  readonly stateDir?: string
  /** Injected reader: returns undefined for a missing file, throws for an unreadable one. */
  readonly readFile?: (path: string) => string | undefined
}

function hasValue(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function defaultRead(path: string): string | undefined {
  return readFileSync(path, 'utf8')
}

/**
 * Probe bili ownership for one Session. Never throws: an unreadable ledger is
 * `unknown`, not `absent`, so a broken state directory cannot open the gate.
 */
export function probeBillionContext(input: ProbeInput = {}): BillionProbe {
  const env = input.env ?? process.env
  const sources: string[] = []
  if (hasValue(env.BILLION_CONTEXT_PROXY) || hasValue(env.BILLION_CONTEXT_ATTACH) || env.BILI_PROVIDER_REWRITES !== undefined) {
    return {
      mode: 'proxy',
      sessionSeen: false,
      mapping: 'unavailable',
      sources,
      reason: 'Billion Context rewrites the provider request outside this Session (proxy/attach/provider rewrite); a DSH surface cut cannot be reconciled.',
    }
  }
  const dir = input.stateDir ?? join(homedir(), '.local', 'state', 'billion-context')
  const ledgerPath = join(dir, 'plugin-conversations.json')
  sources.push(ledgerPath)
  const read = input.readFile ?? defaultRead
  let text: string | undefined
  try {
    text = read(ledgerPath)
  } catch (error) {
    return {
      mode: 'unknown',
      sessionSeen: false,
      mapping: 'unavailable',
      sources,
      reason: 'Billion Context state could not be read (' + (error instanceof Error ? error.message : String(error)) + '); ownership is unverified.',
    }
  }
  if (text === undefined) {
    return { mode: 'absent', sessionSeen: false, mapping: 'unavailable', sources }
  }

  let ledger: unknown
  try {
    ledger = JSON.parse(text)
  } catch {
    return { mode: 'unknown', sessionSeen: false, mapping: 'unavailable', sources, reason: 'Billion Context conversation ledger is not valid JSON.' }
  }
  const sessions = ledger !== null && typeof ledger === 'object' && !Array.isArray(ledger)
    ? ledger as Record<string, unknown>
    : undefined
  const entry = sessions?.[input.sessionId ?? '']
  const generation = entry !== null && typeof entry === 'object'
    ? (entry as { lastSeen?: unknown }).lastSeen
    : undefined
  const sessionSeen = generation !== undefined
  const native = env.BILLION_CONTEXT_NATIVE?.trim().toLowerCase() === 'dsh'
  const mode: BillionMode = native ? 'native' : (sessionSeen ? 'unknown' : 'absent')
  return {
    mode,
    sessionSeen,
    mapping: 'unavailable',
    ...(typeof generation === 'number' ? { generation } : {}),
    sources,
    ...(mode === 'native'
      ? { reason: 'Billion Context runs in native DSH mode and sends its own provider projection for this Session.' }
      : sessionSeen
        ? { reason: 'Billion Context recorded this Session but no native marker is set; provider ownership is unverified.' }
        : {}),
  }
}

/**
 * Fail-closed verdict for one cut.
 * @returns a refusal reason, or undefined when bili does not block the write.
 */
export function assessBillionCut(
  probe: BillionProbe,
  options: { readonly attestation?: ManualContextAuthority } = {},
): string | undefined {
  if (probe.mode === 'absent') return undefined
  if (probe.mode === 'proxy') return probe.reason ?? 'Billion Context owns the provider request.'
  if (probe.mode === 'unknown') {
    return (probe.reason ?? 'Billion Context ownership could not be verified.')
      + ' Refusing to cut a surface whose provider history is unverified.'
  }
  if (options.attestation === 'dsh-surface') return undefined
  const generation = probe.generation === undefined ? 'no generation recorded' : 'generation ' + probe.generation
  return 'Billion Context owns this Session in native mode (' + generation + ', mapping unavailable): bili projects provider history itself and no public API maps a DSH turn onto its folded ranges. Set manual.contextAuthority: dsh-surface only after accepting that bili reconciles the cut as a client-side history rewrite.'
}