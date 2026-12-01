/**
 * Fail-closed gate for manual session writes.
 *
 * DSH has no stable cross-plugin contract that proves which plugin owns the
 * provider-visible conversation, so a profile-level attestation is required.
 *
 * Two classes of evidence, deliberately ordered:
 *  - external provider rewriting (launcher proxy / attach / provider URL rewrite)
 *    means the provider request is NOT derived from this Session, so a surface cut
 *    cannot be reconciled. Always refused, whatever the attestation says.
 *  - Billion Context running in native DSH mode intercepts the provider wire and
 *    sends its own projection, but it has an explicit acceptance path for client
 *    history rewrites (detectUnannouncedHistoryRewrite → markCompactionBoundary →
 *    reserveRefsThrough → pruneRefsToLiveIds, dist/agent/dsh-native.js). With an
 *    explicit `dsh-surface` attestation that class is allowed; the writer still
 *    refuses to empty the model-visible context, which would hit bili's
 *    recoverEvictedView restore path.
 */
import type { CutSession } from './surface.ts'

export type ManualContextAuthority = 'unknown' | 'dsh-surface' | 'billion-context'

export type RuntimeEnv = Readonly<Record<string, string | undefined>>

const BILLION_TOOLS = new Set(['compress', 'decompress', 'search_context', 'acp_status'])

function hasValue(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

/** True when Billion Context runs inside this DSH process (native mode). */
function billionNative(env: RuntimeEnv): boolean {
  return env.BILLION_CONTEXT_NATIVE?.trim().toLowerCase() === 'dsh'
}

/** Name of the first Billion Context tool that already ran in this session. */
function billionToolInHistory(session: Pick<CutSession, 'log'>): string | undefined {
  if (!Array.isArray(session.log)) return undefined
  for (const event of session.log) {
    if (event.type !== 'tool/call') continue
    const data = event.data as { toolName?: unknown; name?: unknown } | undefined
    const name = typeof data?.toolName === 'string' ? data.toolName : data?.name
    if (typeof name === 'string' && BILLION_TOOLS.has(name.trim().toLowerCase())) return name
  }
  return undefined
}

/** Return a reason when a cut must not write, or undefined when it may. */
export function manualWriteBlockReason(
  authority: ManualContextAuthority = 'unknown',
  session?: Pick<CutSession, 'log'>,
  env: RuntimeEnv = process.env,
): string | undefined {
  // Class 1: the provider request is rewritten outside this Session.
  if (hasValue(env.BILLION_CONTEXT_PROXY)) {
    return 'Billion Context launcher proxy is configured (BILLION_CONTEXT_PROXY); the provider request is not derived from this DSH surface.'
  }
  if (hasValue(env.BILLION_CONTEXT_ATTACH)) {
    return 'Billion Context proxy attach is configured (BILLION_CONTEXT_ATTACH); DSH surface ownership is not verified.'
  }
  if (env.BILI_PROVIDER_REWRITES !== undefined) {
    return 'Billion Context provider URL rewriting is enabled (BILI_PROVIDER_REWRITES); provider history is externally managed.'
  }

  // Class 2: an explicit operator attestation is the only way past the remaining
  // (reconcilable) evidence. Without it, every reason is reported verbatim.
  if (authority !== 'dsh-surface') {
    if (billionNative(env)) {
      return 'Billion Context runs in native DSH mode (BILLION_CONTEXT_NATIVE=dsh) and sends its own provider projection. Set manual.contextAuthority: dsh-surface only after accepting that bili reconciles a client-side history rewrite as a compaction boundary.'
    }
    if (session !== undefined) {
      try {
        const tool = billionToolInHistory(session)
        if (tool !== undefined) {
          return `Billion Context tool "${tool}" has appeared in this session; manual DSH surface writes are disabled without a dsh-surface attestation.`
        }
      } catch {
        return 'session tool-call history could not be inspected; external context ownership cannot be ruled out.'
      }
    }
    if (authority === 'billion-context') {
      return 'Billion Context is configured as the context owner; provider-to-surface range mapping is not implemented.'
    }
    return 'context authority is unknown. Set manual.contextAuthority: dsh-surface only after verifying Billion Context is inactive for this profile/session.'
  }
  return undefined
}
