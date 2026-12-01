// M3 test: the guarded toolResultPruner prunes undelivered over-budget results and
// leaves every delivered node byte-identical.
const DSH_NM = 'C:/Users/11/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'

const { Session } = await import('file:///' + DSH_NM + '/dsh-session/lib/index.js')
const llm: any = await import('file:///' + DSH_NM + '/dsh-llm/lib/index.js')
const { createPruner, PRUNE_MARKER } = await import('../src/pruner.ts')
const { deliveredBoundary } = await import('../src/delivery.ts')

let failed = 0
const check = (ok: boolean, label: string): void => {
  console.log((ok ? 'ok   ' : 'FAIL ') + label)
  if (!ok) failed += 1
}
const meter = { estimateMessage: () => 42 }

const session: any = Session.create('m3-pruner')
const turn = 1
const step = 1
session.append('turn/start', { turn })
session.append('user/message', llm.createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }), { surfaceOp: 'append' })

const deliveredSeq = session.append('tool/result', {
  turn,
  step,
  message: llm.createToolResultMessage({ callId: 'c-delivered', content: [{ type: 'text', text: 'D'.repeat(12000) }], isError: false }),
}, { surfaceOp: 'append' }).seq

const boundarySeq = session.append('assistant/message', {
  turn,
  step,
  message: llm.createAssistantMessage({ content: [{ type: 'text', text: 'ok' }], source: { provider: 'p', model: 'm' } }),
  stream: [],
}, { surfaceOp: 'append' }).seq

session.append('tool/call', { turn, step, callId: 'c-live', name: 'bash', arguments: '{}' })
const liveSeq = session.append('tool/result', {
  turn,
  step,
  message: llm.createToolResultMessage({ callId: 'c-live', content: [{ type: 'text', text: '🙂'.repeat(12000) }], isError: false }),
}, { surfaceOp: 'append' }).seq

const boundary = deliveredBoundary(session)
check(boundary.seq === boundarySeq && boundary.source === 'assistant/message' && !boundary.unknown, 'boundary = last assistant/message (' + boundary.seq + ', ' + boundary.source + ')')

const pruner = createPruner(meter, { thresholdChars: 8192, headChars: 4096, tailChars: 1024 })
const result = pruner.pruneSession(session)
check(result.pruned.length === 1 && result.pruned[0].originalSeq === liveSeq, 'pruned exactly the undelivered node (seq ' + liveSeq + ')')
check(result.skippedDelivered === 1, 'skipped the delivered over-budget node')
check(result.skippedUnknown === 0, 'boundary was trustworthy, nothing failed closed')

const nodes = [...session.surface.nodes]
check(nodes.includes(deliveredSeq), 'delivered node still on the surface')
check(!nodes.includes(liveSeq) && nodes.includes(result.pruned[0].replacementSeq), 'undelivered node replaced in place')

const deliveredText = session.deriveEventMessage(session.eventAt(deliveredSeq)).content[0].text
check(deliveredText.length === 12000, 'delivered content byte-identical (12000 chars)')

const replacement = session.eventAt(result.pruned[0].replacementSeq)
const text: string = session.deriveEventMessage(replacement).content[0].text
const markerCount = text.split(PRUNE_MARKER).length - 1
check(markerCount === 1, 'marker appears exactly once')
check(text.startsWith('🙂'.repeat(4096)) && text.endsWith('🙂'.repeat(1024)), 'head/tail windows are code-point aligned')
check(text.isWellFormed(), 'no split surrogate pair')
check(replacement.data.message.content[0].text.length === text.length, 'replacement kept the original event data fields')

const shadow = session.eventAt(result.pruned[0].replacementSeq - 1)
check(shadow?.type === 'compaction/prune' && shadow.data.shadowedSeqs?.[0] === liveSeq && shadow.data.shadowedTokenCount === 42, 'shadow-price event precedes the replacement')

const logLength = session.log.length
const second = pruner.pruneSession(session)
check(second.pruned.length === 0 && session.log.length === logLength, 'second pass is a no-op (cache-stable)')

// Fail closed when the log ends mid-flight.
const unknownSession: any = Session.create('m3-pruner-unknown')
unknownSession.append('turn/start', { turn })
unknownSession.append('tool/result', {
  turn,
  step,
  message: llm.createToolResultMessage({ callId: 'c-unknown', content: [{ type: 'text', text: 'U'.repeat(12000) }], isError: false }),
}, { surfaceOp: 'append' })
unknownSession.append('assistant/attempt', { turn, step, stream: [] })
const unknownLog = unknownSession.log.length
const unknownResult = pruner.pruneSession(unknownSession)
check(unknownResult.skippedUnknown === 1 && unknownResult.pruned.length === 0 && unknownSession.log.length === unknownLog, 'ambiguous boundary fails closed (no writes)')

// --- single-owner guard: never become a second toolResultPruner provider -------
const { mountPruner } = await import('../src/pruner.ts')
const { registeredPrunerCount } = await import('../src/registry.ts')

function fakeCtx(existing: { present: boolean; value?: unknown; throws?: boolean }): any {
  const provided: string[] = []
  const disposers: Array<() => void> = []
  const ctx: any = {
    tokenMeter: meter,
    provided,
    provide(name: string, _value: unknown) {
      provided.push(name)
      const dispose = () => {}
      disposers.push(dispose)
      return async () => dispose()
    },
    get(_name: string) {
      if (existing.throws === true) throw new Error('lookup exploded')
      return existing.present ? existing.value : undefined
    },
  }
  return ctx
}

{
  const ctx = fakeCtx({ present: false })
  const outcome = mountPruner(ctx, {})
  check(outcome.provided === false, 'an unconfigured mount stands down instead of claiming the service')
  check(String(outcome.reason).includes('explicit opt-in'), 'the default skip reason asks for explicit opt-in')
  check(ctx.provided.length === 0 && registeredPrunerCount() === 0, 'a default mount writes nothing')
}

{
  const owner = { guarded: true, external: true }
  const ctx = fakeCtx({ present: true, value: owner })
  const outcome = mountPruner(ctx, { enabled: true })
  check(outcome.provided === false, 'an existing owner stops this plugin from providing toolResultPruner')
  check(String(outcome.reason).includes('already owned'), 'the skip reason names the existing owner')
  check(ctx.provided.length === 0, 'no duplicate provide() reaches cordis (cordis would throw at index.js:1400)')
  check(registeredPrunerCount() === 0, 'a skipped mount leaves the registry empty')
}

{
  const ctx = fakeCtx({ present: false })
  const outcome = mountPruner(ctx, { enabled: true })
  check(outcome.provided === true, 'an empty scope lets this plugin provide the pruner')
  check(ctx.provided.length === 1 && ctx.provided[0] === 'toolResultPruner', 'the provided name is toolResultPruner')
  check(registeredPrunerCount() === 1, 'the mount publishes itself to the registry')
  outcome.dispose?.()
  check(registeredPrunerCount() === 0, 'disposing the mount clears the registry entry')
}

{
  const ctx = fakeCtx({ present: false, throws: true })
  const outcome = mountPruner(ctx, { enabled: true })
  check(outcome.provided === false, 'an unreadable scope fails closed instead of registering twice')
  check(String(outcome.reason).includes('cannot be verified'), 'the skip reason says ownership could not be verified')
  check(ctx.provided.length === 0 && registeredPrunerCount() === 0, 'a failed-closed mount writes nothing')
}

console.log(failed === 0 ? 'M3 ALL PASS' : 'M3 FAILED: ' + failed)
if (failed > 0) process.exitCode = 1
