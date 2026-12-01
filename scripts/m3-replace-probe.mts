// M3 probe: does surfaceOp replace behave as the design assumes on 0.2.2-rc.5?
const DSH_NM = 'C:/Users/11/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'
const { Session } = await import('file:///' + DSH_NM + '/dsh-session/lib/index.js')
const llm: any = await import('file:///' + DSH_NM + '/dsh-llm/lib/index.js')

const session: any = Session.create('m3-probe')
const turn = 1
const step = 1
session.append('turn/start', { turn })
session.append('user/message', llm.createUserMessage({
  content: [{ type: 'text', text: 'run it' }],
  source: { kind: 'user' },
}), { surfaceOp: 'append' })
session.append('assistant/message', {
  turn, step,
  message: llm.createAssistantMessage({ content: [{ type: 'text', text: 'ok' }], source: { provider: 'p', model: 'm' } }),
  stream: [],
}, { surfaceOp: 'append' })
session.append('tool/call', { turn, step, callId: 'c1', name: 'bash', arguments: '{}' })
session.append('tool/result', {
  turn, step,
  message: llm.createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: 'X'.repeat(20000) }], isError: false }),
}, { surfaceOp: 'append' })

const nodesBefore = [...session.surface.nodes]
const originalSeq = nodesBefore[nodesBefore.length - 1]
const original = session.eventAt(originalSeq)
const beforeLen = session.log.length

// 1) replacement without sourceEventSeqs must be rejected
let rejectedWithoutCite = false
try {
  session.append('tool/result', {
    ...original.data,
    message: llm.createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: 'short' }], isError: false }),
  }, { surfaceOp: { op: 'replace', startSeq: originalSeq, endSeq: originalSeq } })
} catch (error: any) {
  rejectedWithoutCite = true
  console.log('missing sourceEventSeqs ->', String(error?.message ?? error).slice(0, 120))
}

// 2) replacement citing the shadowed node
const originalMessage: any = session.deriveEventMessage(original)
const shrunk = llm.freezeMessage({ ...originalMessage, content: [{ type: 'text', text: 'short' }] })
const replacement = session.append('tool/result', {
  ...original.data,
  message: shrunk,
}, { surfaceOp: { op: 'replace', startSeq: originalSeq, endSeq: originalSeq }, sourceEventSeqs: [originalSeq] })

const nodesAfter = [...session.surface.nodes]
const projected: any = session.deriveEventMessage(session.eventAt(replacement.seq))

console.log('surface nodes before/after:', nodesBefore.join(','), '->', nodesAfter.join(','))
console.log('replacement seq:', replacement.seq, 'log grew:', beforeLen, '->', session.log.length)
console.log('original seq still on surface:', nodesAfter.includes(originalSeq))
console.log('projected text length:', projected.content[0].text.length)
console.log('replaceGeneration:', session.surface.replaceGeneration, 'contentGeneration:', session.surface.contentGeneration)

const ok =
  rejectedWithoutCite &&
  nodesAfter.length === nodesBefore.length &&
  !nodesAfter.includes(originalSeq) &&
  nodesAfter.includes(replacement.seq) &&
  projected.content[0].text === 'short'
console.log(ok ? 'REPLACE SEMANTICS OK' : 'REPLACE SEMANTICS MISMATCH')
if (!ok) process.exitCode = 1
