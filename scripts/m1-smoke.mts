// M1 smoke: build a real Session with the installed DSH packages and inspect it read-only.
const DSH_NM = 'C:/Users/11/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'

const { Session } = await import('file:///' + DSH_NM + '/dsh-session/lib/index.js')
const llm: any = await import('file:///' + DSH_NM + '/dsh-llm/lib/index.js')
const { inspectSurface, formatReport } = await import('../src/inspector.ts')

const session: any = Session.create('m1-smoke')
const turn = 1
const step = 1

const user = llm.createUserMessage({
  content: [{ type: 'text', text: 'Please summarise the repository layout.' }],
  source: { kind: 'user' },
})
session.append('turn/start', { turn })
session.append('user/message', user, { surfaceOp: 'append' })

const assistant = llm.createAssistantMessage({
  content: [{ type: 'text', text: 'Reading files.' }],
  source: { provider: 'smoke', model: 'smoke-model' },
})
session.append('assistant/message', { turn, step, message: assistant, stream: [] }, { surfaceOp: 'append' })
session.append('tool/call', { turn, step, callId: 'call-1', name: 'bash', arguments: '{"command":"cat big"}' })
const toolResult = llm.createToolResultMessage({
  callId: 'call-1',
  content: [{ type: 'text', text: 'A'.repeat(12000) }],
  isError: false,
})
session.append('tool/result', { turn, step, message: toolResult }, { surfaceOp: 'append' })
session.append('turn/end', { turn, reason: 'complete' })

const before = session.log.length
const report = inspectSurface(session)
const after = session.log.length

console.log(formatReport(report))
console.log('log length before/after inspect:', before, after, before === after ? 'READ-ONLY OK' : 'WROTE!')
if (before !== after) process.exitCode = 1
if (report.nodeCount !== 3) {
  console.error('expected 3 surface nodes, got', report.nodeCount)
  process.exitCode = 1
}
const toolRow: any = report.rows.find((r: any) => r.toolName !== undefined)
if (!toolRow || toolRow.chars !== 12000 || toolRow.toolName !== 'bash') {
  console.error('tool row resolution failed', toolRow)
  process.exitCode = 1
}
