/**
 * Counters for the M2 admission guard.
 *
 * The guard runs inside the tool pipeline, where its work is invisible in the
 * transcript (the harness may compress the result again before the model sees
 * it). These counters give `/context-prune admission` something observable to
 * report, so "is the guard actually active" has an answer that does not depend
 * on reading the session store.
 */

/** One admission decision, aggregated. */
export interface AdmissionStats {
  /** Post-execute decisions observed. */
  checked: number
  /** Results the guard rewrote. */
  truncated: number
  /** Characters removed in total. */
  charsRemoved: number
  /** Tool name of the most recent rewrite. */
  lastTool: string
  /** Characters before/after of the most recent rewrite. */
  lastBefore: number
  lastAfter: number
  /** Admission-policy decisions left untouched. */
  shapes: { content: number; value: number; bare: number; blocked: number }
  /** Results where repeated lines were collapsed. */
  condensed: number
  /** Repeated lines collapsed in total. */
  linesCollapsed: number
  /** Lines collapsed in the most recent condensation. */
  lastCollapsed: number
  /** Results left alone because another plugin owns the payload. */
  protectedExternal: number
  /** Owner of the most recent protected payload. */
  lastExternalOwner: string
}

const state: AdmissionStats = { checked: 0, truncated: 0, charsRemoved: 0, lastTool: '', lastBefore: 0, lastAfter: 0, shapes: { content: 0, value: 0, bare: 0, blocked: 0 }, condensed: 0, linesCollapsed: 0, lastCollapsed: 0, protectedExternal: 0, lastExternalOwner: '' }

/** Record one decision. */
export function recordAdmission(outcome: {
  changed: boolean
  removed: number
  tool: string
  before: number
  after: number
  /** Shape of the decision the guard saw. */
  shape: 'content' | 'bare' | 'value' | 'blocked'
  /** Repeated lines collapsed by this decision. */
  collapsed?: number
  /** Whether another plugin owns the payload, so nothing was rewritten. */
  protectedExternal?: boolean
  /** Which owner was detected. */
  externalOwner?: string
}): void {
  state.checked += 1
  state.shapes[outcome.shape] += 1
  if (outcome.protectedExternal === true) {
    state.protectedExternal += 1
    state.lastExternalOwner = outcome.externalOwner ?? 'external'
  }
  if (!outcome.changed) return
  state.truncated += 1
  state.charsRemoved += outcome.removed
  state.lastTool = outcome.tool
  state.lastBefore = outcome.before
  state.lastAfter = outcome.after
  state.lastCollapsed = outcome.collapsed ?? 0
  if (state.lastCollapsed > 0) {
    state.condensed += 1
    state.linesCollapsed += state.lastCollapsed
  }
}

/** Snapshot of the counters. */
export function admissionStats(): AdmissionStats {
  return { ...state, shapes: { ...state.shapes } }
}

/** Human-readable report for the command surface. */
export function formatAdmissionStats(): string {
  const s = admissionStats()
  const lines = [
    'admission guard: ' + (s.checked === 0 ? 'loaded, no tool result yet in this process' : 'active'),
    '  decisions: ' + s.checked + ' · rewritten: ' + s.truncated + ' · chars removed: ' + s.charsRemoved.toLocaleString('en-US'),
  ]
  lines.push('  decision shapes: content ' + s.shapes.content + ' · bare ' + s.shapes.bare + ' · value ' + s.shapes.value + ' · blocked ' + s.shapes.blocked)
  if (s.checked === 0) {
    lines.push('  counters reset on restart: run any tool once (e.g. ask for a shell command), then re-check')
  }
  if (s.shapes.bare > 0) {
    lines.push('  bare accepts carry no content of their own; the guard bounds the result content instead')
  }
  if (s.shapes.value > 0) {
    lines.push('  {value} accepts are re-rendered by the tool definition and are not touched')
  }
  if (s.condensed > 0) {
    lines.push('  condensation: ' + s.condensed + ' results · ' + s.linesCollapsed.toLocaleString('en-US') + ' repeated lines collapsed')
  }
  if (s.protectedExternal > 0) {
    lines.push('  left alone (other plugin owns the payload): ' + s.protectedExternal + ' result(s), last: ' + s.lastExternalOwner)
  }
  if (s.truncated > 0) {
    const how = s.lastCollapsed > 0 ? ' (dedupe ' + s.lastCollapsed + ' lines)' : ''
    lines.push('  last rewrite: ' + s.lastTool + ' ' + s.lastBefore.toLocaleString('en-US') + ' → ' + s.lastAfter.toLocaleString('en-US') + ' chars' + how)
  } else if (s.checked > 0) {
    lines.push('  every result so far arrived within budget or in a shape the guard leaves alone')
  }
  return lines.join('\n')
}
