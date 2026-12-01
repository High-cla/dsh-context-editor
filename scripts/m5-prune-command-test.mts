// M5: preview/commit contract for /context-prune — planner, selection, revision CAS, force.
import { createPruner, PRUNE_MARKER } from '../src/pruner.ts'
import { createPruneCommand, formatPlan } from '../src/prune-command.ts'
import { planPrune, resolveSelection } from '../src/planner.ts'
import { formatAdmissionStats, recordAdmission } from '../src/admission-stats.ts'
import { resolvePrunerFor } from '../src/index.ts'
import { firstPruner, registeredPrunerCount, registerPruner } from '../src/registry.ts'

let failed = 0
const check = (ok, label) => {
  console.log((ok ? 'ok   ' : 'FAIL ') + label)
  if (!ok) failed += 1
}

/** Append-only fake session: enough of the surface API for planner + pruner. */
function makeSession() {
  const events = new Map()
  const nodes = []
  const log = []
  let next = 1
  const session = {
    log,
    surface: { nodes },
    eventAt: (seq) => events.get(seq),
    deriveEventMessage: (event) => event.data.message,
    append(type, data, options) {
      const seq = next++
      const event = { seq, type, data }
      events.set(seq, event)
      log.push({ seq, type, data })
      const op = options === undefined ? undefined : options.surfaceOp
      if (op !== undefined && op.op === 'replace') {
        const at = nodes.indexOf(op.startSeq)
        if (at >= 0) nodes[at] = seq
      } else if (type === 'tool/result') {
        nodes.push(seq)
      }
      return { seq }
    },
  }
  return {
    session,
    /** Push a tool/result node of n text characters. */
    toolResult(seq, chars, callId) {
      const text = 'a'.repeat(chars)
      events.set(seq, { seq, type: 'tool/result', data: { message: { id: 'm' + seq, role: 'tool', content: [{ type: 'text', text }], source: { callId } } } })
      nodes.push(seq)
      log.push({ seq, type: 'tool/result' })
      if (seq >= next) next = seq + 1
    },
    logEvent(seq, type) {
      log.push({ seq, type })
      if (seq >= next) next = seq + 1
    },
  }
}

const deps = { estimateMessage: (message) => 42 }
const config = { thresholdChars: 8192, headChars: 4096, tailChars: 1024, marker: '\n[... marker ...]\n' }
const pruner = createPruner(deps, { thresholdChars: 8192, headChars: 4096, tailChars: 1024 })

// --- scenario A: a delivered node, an eligible one, and a small one -------------------
const a = makeSession()
a.logEvent(1, 'tool/call')
a.toolResult(2, 12000, 'call-1')
a.logEvent(3, 'request/header')
a.logEvent(4, 'assistant/message')
a.toolResult(5, 9000, 'call-2')
a.toolResult(6, 500, 'call-3')

const plan = planPrune(a.session, deps, config)
check(plan.candidates.length === 3, 'plan lists every tool/result node: ' + plan.candidates.length)
check(plan.boundarySeq === 4 && plan.boundaryUnknown === false, 'boundary comes from assistant/message, not from the surface: seq ' + plan.boundarySeq)
check(plan.candidates[0].delivered === true && plan.candidates[0].state === 'eligible', 'delivered node is still listed as eligible (forceable)')
check(plan.candidates[1].delivered === false && plan.candidates[1].state === 'eligible', 'undelivered over-budget node is eligible')
check(plan.candidates[2].state === 'within-budget', 'small node is not offered: ' + plan.candidates[2].state)
check(plan.eligibleCount === 2 && plan.eligibleChars === 21000, 'eligible totals count only offered nodes')
check(/^[0-9a-f]{12}$/.test(plan.revision), 'revision is a 12-char hex token: ' + plan.revision)

const all = resolveSelection(plan, 'all')
check(all.ordinals.join(',') === '1,2', 'selection "all" resolves to the eligible ordinals: ' + all.ordinals.join(','))
check(resolveSelection(plan, '2').ordinals.join(',') === '2', 'selection by ordinal')
check(resolveSelection(plan, 'seq:5').ordinals.join(',') === '2', 'selection by surface seq')
check(resolveSelection(plan, '3').blocked.length === 1, 'within-budget selection is reported as blocked')
check(resolveSelection(plan, '9').unknown.join(',') === '9', 'unknown ordinal is reported')

// --- scenario B: the preview is stable until the surface moves -----------------------
const before = planPrune(a.session, deps, config).revision
a.logEvent(7, 'request/header')
const after = planPrune(a.session, deps, config).revision
check(before !== after, 'revision changes when the log/surface moves')

// --- scenario C: commit with a matching revision -------------------------------------
const c = makeSession()
c.logEvent(1, 'request/header')
c.logEvent(2, 'assistant/message')
c.toolResult(3, 20000, 'call-x')
const planC = planPrune(c.session, deps, config)
const applied = pruner.pruneSession(c.session, { revision: planC.revision, seqs: [3] })
check(applied.status === 'applied' && applied.pruned.length === 1, 'commit applies the selected node: ' + applied.status)
check(applied.pruned[0].charsAfter === 4096 + 1024 + PRUNE_MARKER.length, 'replacement keeps head+marker+tail: ' + applied.pruned[0].charsAfter)
check(c.session.eventAt(applied.pruned[0].replacementSeq).type === 'tool/result', 'replacement is a native tool/result node')

// --- scenario D: stale preview is a conflict, and writes nothing ---------------------
const d = makeSession()
d.logEvent(1, 'assistant/message')
d.toolResult(2, 20000, 'call-y')
const stale = planPrune(d.session, deps, config).revision
d.toolResult(3, 20000, 'call-z')
const conflict = pruner.pruneSession(d.session, { revision: stale, seqs: [2] })
check(conflict.status === 'conflict', 'stale revision reports conflict')
check(conflict.pruned.length === 0 && conflict.charsRemoved === 0, 'conflict writes nothing')
check(typeof conflict.currentRevision === 'string' && conflict.currentRevision !== stale, 'conflict reports the live revision')

// --- scenario E: delivered nodes need --force ----------------------------------------
const e = makeSession()
e.logEvent(1, 'tool/call')
e.toolResult(2, 20000, 'call-d')
e.logEvent(3, 'request/header')
e.logEvent(4, 'assistant/message')
const planE = planPrune(e.session, deps, config)
const guarded = pruner.pruneSession(e.session, { revision: planE.revision, seqs: [2] })
check(guarded.status === 'empty' && guarded.skippedSelection.length === 1, 'delivered node is skipped without --force')
const forced = pruner.pruneSession(e.session, { revision: planE.revision, seqs: [2], force: true })
check(forced.status === 'applied' && forced.pruned.length === 1, '--force rewrites the delivered node')

// --- scenario F: unknown boundary fails closed ---------------------------------------
const f = makeSession()
f.logEvent(1, 'assistant/message')
f.toolResult(2, 20000, 'call-u')
f.logEvent(3, 'assistant/attempt')
const refused = pruner.pruneSession(f.session)
check(refused.status === 'refused' && refused.skippedUnknown === 1, 'mid-flight log refuses a pass')

// --- scenario G: the command surface ------------------------------------------------
const g = makeSession()
g.logEvent(1, 'assistant/message')
g.toolResult(2, 20000, 'call-g')
const command = createPruneCommand({ resolvePruner: () => pruner })
const invoke = (rawInput) => command.handler({ agent: { session: g.session }, rawInput })
const preview = invoke('')
check(preview.kind === 'success' && preview.text.includes('revision'), 'preview succeeds and prints a revision')
check(preview.text.includes('apply: /context-prune apply'), 'preview prints the apply hint')
const revision = /revision ([0-9a-f]{12})/.exec(preview.text)[1]
const appliedText = invoke('apply ' + revision + ' 1')
check(appliedText.kind === 'success' && appliedText.text.includes('applied 1 replacement'), 'apply commits through the command')
const staleText = invoke('apply 000000000000 1')
check(staleText.kind === 'success' && staleText.text.includes('conflict'), 'stale apply reports a conflict through the command')
check(invoke('apply').kind === 'error', 'apply without a revision is an error')
check(invoke('frobnicate').kind === 'error', 'unknown subcommand is an error')
check(createPruneCommand({ resolvePruner: () => undefined }).handler({ agent: { session: g.session }, rawInput: '' }).kind === 'error', 'missing pruner is an error')
check(createPruneCommand({ resolvePruner: () => pruner }).handler({ agent: {}, rawInput: '' }).kind === 'error', 'agent without a session is an error')
check(formatPlan(plan).includes('candidates: 3'), 'preview prints a candidate summary line')
check(formatPlan(plan).includes('more node(s) hidden'), 'preview hides non-actionable rows by default')
check(formatPlan(plan, { verbose: true }).includes('delivered (cache risk)'), 'verbose preview flags delivered nodes as a cache risk')
const allPreview = createPruneCommand({ resolvePruner: () => pruner }).handler({ agent: { session: a.session }, rawInput: '--all' })
check(allPreview.text.includes('delivered (cache risk)'), '--all reaches the verbose preview')

// --- scenario H: the registry reaches a pruner that no scope lookup can see ----------
const mounted = { guarded: true }
const dispose = registerPruner(mounted)
check(registeredPrunerCount() === 1 && firstPruner() === mounted, 'registry exposes the mounted instance')
check(resolvePrunerFor({ get: () => undefined }, {}) === mounted, 'resolvePrunerFor falls back to the registry')
check(resolvePrunerFor({ get: (name) => (name === 'toolResultPruner' ? { guarded: true, scoped: true } : undefined) }, {}) !== mounted, 'a scoped lookup still wins over the registry')
dispose()
check(firstPruner() === undefined && resolvePrunerFor({ get: () => undefined }, {}) === undefined, 'dispose clears the registry fallback')

// --- scenario I: admission counters (the M2 guard's only observable surface) --------
check(formatAdmissionStats().includes('loaded, no tool result yet in this process'), 'admission report starts empty')
check(formatAdmissionStats().includes('counters reset on restart'), 'admission report explains an empty counter')
recordAdmission({ changed: false, removed: 0, tool: 'read', before: 100, after: 100, shape: 'content' })
recordAdmission({ changed: true, removed: 9000, tool: 'bash', before: 18010, after: 9010, shape: 'content', collapsed: 120 })
recordAdmission({ changed: false, removed: 0, tool: 'run_code', before: 0, after: 0, shape: 'value' })
recordAdmission({ changed: true, removed: 12000, tool: 'run_code', before: 17610, after: 5610, shape: 'bare' })
const admissionReport = formatAdmissionStats()
check(admissionReport.includes('rewritten: 2') && admissionReport.includes('21,000'), 'admission report counts the rewrites: ' + admissionReport.split('\n')[1])
check(admissionReport.includes('content 2') && admissionReport.includes('value 1') && admissionReport.includes('bare 1'), 'admission report separates content, bare and value accepts')
check(admissionReport.includes('bare accepts carry no content of their own'), 'admission report explains the bare-accept fallback')
check(admissionReport.includes('condensation: 1 results · 120 repeated lines collapsed'), 'admission report names the collapsed line count')
check(admissionReport.includes('last rewrite: run_code 17,610 → 5,610 chars'), 'admission report reflects the latest rewrite')
check(admissionReport.includes('{value} accepts are re-rendered'), 'admission report explains why a value accept is untouched')
check(createPruneCommand({ resolvePruner: () => undefined }).handler({ agent: { session: g.session }, rawInput: 'admission' }).kind === 'success',
  'admission report works even when no pruner is reachable')

console.log(failed === 0 ? 'M5 ALL PASS' : 'M5 FAILED: ' + failed)
if (failed > 0) process.exitCode = 1
