/**
 * M5 planner: turn the current surface into a prune preview.
 *
 * Pure over the session it is handed: it reads events, never writes. The plan
 * carries a `revision` token so a commit can detect that the surface moved
 * between preview and apply (stale preview → conflict, never a silent rewrite).
 */
import { deliveredBoundary } from './delivery.ts'
import { measureContent, truncateContent } from './truncate.ts'
import type { TruncateConfig } from './truncate.ts'
import { surfaceRevision } from './session-view.ts'
import type { PrunableSession } from './session-view.ts'

/** Pricing dependency; `ctx.tokenMeter` in a real deployment. */
export interface PlannerDeps {
  estimateMessage(message: unknown): number
}

/** Why a candidate is or is not offered for pruning. */
export type CandidateState = 'eligible' | 'within-budget' | 'no-removable-span' | 'not-smaller' | 'unreadable' | 'protected-external'

/** One `tool/result` node in the model-visible surface. */
export interface PruneCandidate {
  /** 1-based ordinal within this plan; what the user types when selecting. */
  readonly index: number
  readonly seq: number
  readonly tool: string
  readonly callId: string
  readonly chars: number
  readonly tokens: number
  /** True when the node sits at or before the delivery boundary. */
  readonly delivered: boolean
  readonly state: CandidateState
}

/** Preview of one prune pass. */
export interface PrunePlan {
  readonly revision: string
  readonly boundarySeq: number
  /** True when the delivery boundary cannot be derived; a pass must fail closed. */
  readonly boundaryUnknown: boolean
  readonly candidates: readonly PruneCandidate[]
  readonly eligibleCount: number
  readonly eligibleChars: number
  readonly eligibleTokens: number
  readonly surfaceChars: number
}

/** Map `tool/call` events to tool names; `tool/call` is log-only, never in the surface. */
export function toolNameByCall(session: PrunableSession): Map<string, string> {
  const names = new Map<string, string>()
  for (const event of session.log) {
    if (event.type !== 'tool/call') continue
    const data = event.data as { callId?: unknown; toolName?: unknown; name?: unknown } | undefined
    const callId = typeof data?.callId === 'string' ? data.callId : undefined
    const name = data?.toolName ?? data?.name
    if (callId !== undefined && typeof name === 'string') names.set(callId, name)
  }
  return names
}

/**
 * Build the preview for one session.
 * @param session - session to inspect; never mutated.
 * @param deps - token pricing.
 * @param config - resolved pruning budget.
 * @returns the plan, including candidates that will not be offered and why.
 */
/** save-token expansion outputs and spill markers are externally owned and must not be truncated. */
export function isSaveTokenOwnedResult(toolName: string, blocks: readonly { readonly type: string; readonly text?: string }[]): boolean {
  if (toolName.trim().toLowerCase() === 'save_token_expand') return true
  return blocks.some((block) => block.type === 'text' && typeof block.text === 'string' && block.text.includes('[save-token #'))
}

export function planPrune(session: PrunableSession, deps: PlannerDeps, config: TruncateConfig): PrunePlan {
  const boundary = deliveredBoundary(session)
  const toolNames = toolNameByCall(session)
  const candidates: PruneCandidate[] = []
  let eligibleCount = 0
  let eligibleChars = 0
  let eligibleTokens = 0
  let surfaceChars = 0

  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'tool/result') continue

    let message: any
    try {
      message = session.deriveEventMessage(event)
    } catch {
      candidates.push({ index: candidates.length + 1, seq, tool: '?', callId: '', chars: 0, tokens: 0, delivered: seq <= boundary.seq, state: 'unreadable' })
      continue
    }

    const blocks = Array.isArray(message?.content) ? message.content : []
    const chars = measureContent(blocks)
    surfaceChars += chars
    const callId = typeof message?.source?.callId === 'string' ? message.source.callId : ''
    const tool = toolNames.get(callId) ?? '?'
    const protectedExternal = isSaveTokenOwnedResult(tool, blocks)
    const outcome = protectedExternal ? undefined : truncateContent(blocks, config)
    let state: CandidateState
    if (protectedExternal) state = 'protected-external'
    else if (outcome === undefined) state = 'unreadable'
    else if (outcome.kind === 'truncated') state = 'eligible'
    else state = outcome.reason
    const tokens = deps.estimateMessage(message)
    if (state === 'eligible') {
      eligibleCount += 1
      eligibleChars += chars
      eligibleTokens += tokens
    }
    candidates.push({
      index: candidates.length + 1,
      seq,
      tool,
      callId,
      chars,
      tokens,
      delivered: seq <= boundary.seq,
      state,
    })
  }

  return {
    revision: surfaceRevision(session),
    boundarySeq: boundary.seq,
    boundaryUnknown: boundary.unknown,
    candidates,
    eligibleCount,
    eligibleChars,
    eligibleTokens,
    surfaceChars,
  }
}

/** Result of resolving a user's selection against a plan. */
export interface Selection {
  /** Candidate ordinals the user asked for. */
  readonly ordinals: readonly number[]
  /** Candidate ordinals that do not exist in this plan. */
  readonly unknown: readonly number[]
  /** Candidate ordinals that exist but cannot be pruned (and why). */
  readonly blocked: readonly { readonly index: number; readonly state: CandidateState }[]
}

/**
 * Resolve `all`, `1,3,5` or `seq:12` against a plan.
 * @param plan - plan the selection applies to.
 * @param spec - raw selection text; empty means every eligible candidate.
 */
export function resolveSelection(plan: PrunePlan, spec: string): Selection {
  const text = spec.trim()
  if (text === '' || text === 'all') {
    return { ordinals: plan.candidates.filter((c) => c.state === 'eligible').map((c) => c.index), unknown: [], blocked: [] }
  }
  const ordinals: number[] = []
  const unknown: number[] = []
  const blocked: { index: number; state: CandidateState }[] = []
  for (const token of text.split(/[\s,]+/).filter(Boolean)) {
    const bySeq = /^seq:(\d+)$/.exec(token)
    const candidate = bySeq !== null
      ? plan.candidates.find((c) => c.seq === Number(bySeq[1]))
      : plan.candidates.find((c) => c.index === Number(token))
    if (candidate === undefined) {
      const value = bySeq !== null ? Number(bySeq[1]) : Number(token)
      if (Number.isFinite(value)) unknown.push(value)
      continue
    }
    if (candidate.state !== 'eligible') {
      blocked.push({ index: candidate.index, state: candidate.state })
      continue
    }
    if (!ordinals.includes(candidate.index)) ordinals.push(candidate.index)
  }
  return { ordinals, unknown, blocked }
}
