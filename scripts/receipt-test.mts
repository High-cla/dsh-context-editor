// Receipts and diagnostics: deterministic numbers, stable ids, no transcript text.
import assert from 'node:assert/strict'
import { DEFAULT_OPERATION_LENGTH, cacheLine, charsOf, cutReceipt, formatCount, operationId, providerLine, statusReport } from '../src/receipt.ts'
import type { CutPoint } from '../src/cut-store.ts'

/** One message with text the receipt must never print. */
function message(id: string, text = 'TOPSECRET BODY') {
  return { id, role: 'user', content: [{ type: 'text', text }] }
}

/** A recorded cut. */
const cut: CutPoint = {
  afterMessageId: 'keep-1',
  droppedIds: ['drop-a', 'drop-b'],
  turn: 3,
  keptMessages: 2,
  droppedMessages: 2,
  createdAt: '2026-01-01T00:00:00.000Z',
}

// 1. Deterministic thousands separators, independent of the host locale.
{
  assert.equal(formatCount(0), '0')
  assert.equal(formatCount(999), '999')
  assert.equal(formatCount(1000), '1,000')
  assert.equal(formatCount(1234567), '1,234,567')
  assert.equal(formatCount(-1234), '-1,234')
  assert.equal(formatCount(1234.7), '1,234')
  assert.equal(formatCount(Number.NaN), 'unknown')
  assert.equal(formatCount(undefined), 'unknown')
}

// 2. Character counting sums the same projection the estimate uses.
{
  assert.equal(charsOf([message('a', 'abcd'), message('b', 'ef')]), 6)
  assert.equal(charsOf([]), 0)
}

// 3. Operation id: stable for the same cut, bounded length, sensitive to the cut.
{
  const first = operationId('session-1', cut)
  assert.equal(first.length, DEFAULT_OPERATION_LENGTH)
  assert.equal(operationId('session-1', cut), first)
  assert.notEqual(operationId('session-2', cut), first)
  assert.notEqual(operationId('session-1', { ...cut, afterMessageId: 'keep-2' }), first)
  assert.equal(operationId('session-1', cut, 1).length, 4)
  assert.equal(operationId('session-1', cut, 64).length, 64)
}

// 4. Success receipt: facts only, no message text, no dropped id list.
{
  const receipt = cutReceipt({
    sessionId: 'session-1',
    cut,
    kept: [message('keep-1'), message('keep-2')],
    dropped: [message('drop-a'), message('drop-b')],
    cutFile: 'C:/tmp/cuts.json',
  })
  assert.match(receipt, /^cut point set after turn 3 · boundary message keep-1$/m)
  assert.match(receipt, /kept 2 model-visible message\(s\) · approximately 28 characters \(~8 tokens, estimated · characters\/4\)/)
  assert.match(receipt, /dropped 2 message\(s\) after it/)
  assert.match(receipt, /anything you send afterwards is never dropped/)
  assert.match(receipt, /the stored log is untouched/)
  assert.match(receipt, /cut point: C:\/tmp\/cuts\.json/)
  assert.match(receipt, /cache: not priced/)
  assert.match(receipt, /^operation [0-9a-f]{16}$/m)
  assert.equal(receipt.includes('TOPSECRET'), false)
  assert.equal(receipt.includes('drop-a'), false)
  assert.equal(receipt.includes('drop-b'), false)
  // The provider line is optional and needs an explicit probe.
  assert.equal(receipt.includes('billion-context:'), false)
  const withProbe = cutReceipt({
    sessionId: 'session-1',
    cut,
    kept: [message('keep-1')],
    dropped: [message('drop-a')],
    cutFile: 'C:/tmp/cuts.json',
    probe: { mode: 'native', generation: 4 } as any,
    prices: { inputPerMTok: 1, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1 },
  })
  assert.match(withProbe, /billion-context: native · generation 4/)
  assert.match(withProbe, /cache: retained ~\d+ token\(s\) re-read once at input price/)

}

// 5. Cache and provider lines on their own.
{
  assert.equal(cacheLine(undefined, 100, 50), 'cache: not priced (no cache.prices in this profile); the cut still applies')
  assert.match(cacheLine({ inputPerMTok: 1, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1 }, 1000, 2000), /^cache: retained ~1,000 token\(s\)/)
  assert.equal(providerLine(undefined), undefined)
  assert.equal(providerLine({ mode: 'proxy' } as any), 'billion-context: proxy (informational; this plugin writes no provider or log state)')
}

// 6. Status report states.
{
  const missing = { kind: 'missing' as const, cuts: {} }
  const nothing = statusReport({ sessionId: 'session-1', status: missing, cutFile: 'C:/tmp/cuts.json' })
  assert.match(nothing, /filter: not installed on this Session/)
  assert.match(nothing, /stored state: missing · C:\/tmp\/cuts\.json/)
  assert.match(nothing, /stored cut: none for this Session/)
  assert.match(nothing, /consistency: nothing is set for this Session/)
  assert.match(nothing, /status is read-only: nothing was installed, repaired or written/)

  const valid = { kind: 'valid' as const, cuts: { 'session-1': cut } }
  const live = { afterMessageId: 'keep-1', droppedIds: ['drop-a', 'drop-b'], stats: { applications: 2, lastKept: 2, lastDropped: 2, lastMissing: 0, staleReads: 0, partialStaleReads: 1 } }
  const consistent = statusReport({ sessionId: 'session-1', status: valid, cutFile: 'f', live, restoreFailure: 'disk was read-only' })
  assert.match(consistent, /filter: installed · boundary keep-1 · dropping 2 recorded id\(s\)/)
  assert.match(consistent, /request stats: 2 application\(s\) · last kept 2 · last dropped 2 · last missing 0 · fully stale 0 · partially stale 1/)
  assert.match(consistent, /consistency: consistent — the live filter matches the stored cut/)
  assert.match(consistent, /last restore failure: disk was read-only/)

  const drifted = statusReport({ sessionId: 'session-1', status: valid, cutFile: 'f', live: { ...live, afterMessageId: 'keep-9' } })
  assert.match(drifted, /consistency: mismatch — boundary differs \(live keep-9 · stored keep-1\)/)

  const idsDiffer = statusReport({ sessionId: 'session-1', status: valid, cutFile: 'f', live: { ...live, droppedIds: ['drop-a'] } })
  assert.match(idsDiffer, /consistency: mismatch — the recorded id sets differ \(1 live · 2 stored\)/)

  const damaged = statusReport({ sessionId: 'session-1', status: { kind: 'invalid', reason: 'not JSON', cuts: {} }, cutFile: 'f' })
  assert.match(damaged, /stored state: invalid · f — not JSON/)
  assert.match(damaged, /consistency: not comparable — the cut-point file is invalid/)
}

console.log('RECEIPT OK')
