/**
 * Fail-closed gate for manual session writes.
 *
 * DSH has no stable cross-plugin contract that proves whether Billion Context
 * currently owns the provider-visible conversation. A profile-level attestation
 * is therefore required; positive runtime evidence always overrides it.
 */
import type { PrunableSession } from './session-view.ts'

export type ManualContextAuthority = 'unknown' | 'dsh-surface' | 'billion-context'

export type RuntimeEnv = Readonly<Record<string, string | undefined>>

const BILLION_TOOLS = new Set(['compress', 'decompress', 'search_context', 'acp_status'])

function hasValue(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

/** Return a reason when M5 must not write, or undefined when explicitly allowed. */
export function manualWriteBlockReason(
  authority: ManualContextAuthority = 'unknown',
  session?: Pick<PrunableSession, 'log'>,
  env: RuntimeEnv = process.env,
): string | undefined {
  if (hasValue(env.BILLION_CONTEXT_PROXY)) {
    return 'Billion Context launcher proxy is configured (BILLION_CONTEXT_PROXY); DSH surface and provider history may differ.'
  }
  if (hasValue(env.BILLION_CONTEXT_ATTACH)) {
    return 'Billion Context proxy attach is configured (BILLION_CONTEXT_ATTACH); DSH surface ownership is not verified.'
  }
  if (env.BILI_PROVIDER_REWRITES !== undefined) {
    return 'Billion Context provider URL rewriting is enabled (BILI_PROVIDER_REWRITES); provider history is externally managed.'
  }
  if (env.BILLION_CONTEXT_NATIVE?.trim().toLowerCase() === 'dsh') {
    return 'Billion Context native DSH mode marker is present; provider-to-surface range mapping is not implemented.'
  }

  if (session !== undefined) {
    try {
      if (!Array.isArray(session.log)) {
        return 'session tool-call history is unavailable; external context ownership cannot be ruled out.'
      }
      for (const event of session.log) {
        if (event.type !== 'tool/call') continue
        const data = event.data as { toolName?: unknown; name?: unknown } | undefined
        const name = typeof data?.toolName === 'string' ? data.toolName : data?.name
        if (typeof name === 'string' && BILLION_TOOLS.has(name.trim().toLowerCase())) {
          return `Billion Context tool "${name}" has appeared in this session; manual DSH surface writes are disabled.`
        }
      }
    } catch {
      return 'session tool-call history could not be inspected; external context ownership cannot be ruled out.'
    }
  }

  if (authority === 'billion-context') {
    return 'Billion Context is configured as the context owner; provider-to-surface range mapping is not implemented.'
  }
  if (authority !== 'dsh-surface') {
    return 'context authority is unknown. Set manual.contextAuthority: dsh-surface only after verifying Billion Context is inactive for this profile/session.'
  }
  return undefined
}
