#!/usr/bin/env node
// Token estimates carry their provenance; a broken meter never breaks a click.
import assert from 'node:assert/strict'
import { estimateTokens, heuristicTokens, tokenLabel } from '../src/adapters/token-estimate.ts'

const text = (value: string) => [{ type: 'text', text: value }]
const message = (id: string, chars: number) => ({ id, content: text('x'.repeat(chars)) })

// 1. Without a meter the estimate is characters/4 and says so.
const plain = estimateTokens([message('a', 400), message('b', 100)])
assert.equal(plain.tokens, 125)
assert.equal(plain.source, 'heuristic')
assert.equal(heuristicTokens(400), 100)
assert.equal(tokenLabel('heuristic'), 'estimated · characters/4')

// 2. A meter that answers every message wins, and the label still says estimated.
const meter = { estimateMessage: (m: { id?: string }) => (m.id === 'a' ? 7 : m.id === 'b' ? 3 : undefined) }
const metered = estimateTokens([message('a', 400), message('b', 100)], meter)
assert.equal(metered.tokens, 10)
assert.equal(metered.source, 'meter')
assert.match(tokenLabel('meter'), /estimated by the host token meter/)

// 3. Partial answers fall back per message and are reported as mixed.
const partial = estimateTokens([message('a', 400), message('b', 100)], { estimateMessage: (m: { id?: string }) => (m.id === 'a' ? 7 : undefined) })
assert.equal(partial.tokens, 7 + 25)
assert.equal(partial.source, 'mixed')
assert.match(tokenLabel('mixed'), /characters\/4 for the rest/)

// 4. A meter that throws, lies, or returns junk is treated as unanswered.
const hostile = {
  estimateMessage: (m: { id?: string }) => {
    if (m.id === 'a') throw new Error('meter exploded')
    return -5
  },
}
const survived = estimateTokens([message('a', 400), message('b', 100)], hostile)
assert.equal(survived.tokens, 125)
assert.equal(survived.source, 'heuristic')
assert.equal(estimateTokens([message('a', 400)], { estimateMessage: () => Number.NaN }).source, 'heuristic')
assert.equal(estimateTokens([], { estimateMessage: () => 9 }).tokens, 0)
assert.equal(estimateTokens([]).source, 'heuristic')

// 5. The receipt shows the source, and the cache line is priced from those tokens.
const { createCutCommand } = await import('../src/turn-cut-command.ts')
const { mkdtempSync, rmSync } = await import('node:fs')
const { tmpdir } = await import('node:os')
const { join } = await import('node:path')
const dir = mkdtempSync(join(tmpdir(), 'token-estimate-'))
const messages = [
  { id: 'system-1', role: 'system', content: text('prompt') },
  { id: 'user-1', role: 'user', content: text('first question') },
  { id: 'assistant-1', role: 'assistant', content: text('first answer') },
  { id: 'user-2', role: 'user', content: text('x'.repeat(400)) },
]
const session = {
  id: 'session-estimate',
  log: [],
  surface: { nodes: [] },
  eventAt() { return undefined },
  deriveEventMessage() { return null },
  deriveMessages() { return messages },
}
const command = createCutCommand({
  runIdleWrite: async (_agent: unknown, task: (signal: AbortSignal) => Promise<unknown>) => await task(new AbortController().signal),
  cutFile: () => join(dir, 'cuts.json'),
  // Every message of this Session gets a meter answer, so the receipt must say so.
  tokenMeter: { estimateMessage: (m: { id?: string }) => (typeof m.id === 'string' ? 5 : undefined) },
  cache: { prices: { inputPerMTok: 1, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1 } },
  now: () => new Date('2026-12-02T00:00:00.000Z'),
})
const result = await command.handler({ agent: { session, status: 'idle', inbox: { nextTurn: [], nextStep: [] } }, rawInput: ' truncate-message assistant-1' } as never)
const receipt = String((result as { text?: string }).text ?? '')
assert.match(receipt, /kept 3 model-visible message\(s\)/)
assert.match(receipt, /tokens, estimated by the host token meter\)/)
assert.match(receipt, /cache: retained ~/)
assert.doesNotMatch(receipt, /tokens, estimated\)/)
rmSync(dir, { recursive: true, force: true })

console.log('TOKEN ESTIMATE OK')
