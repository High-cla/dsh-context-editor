#!/usr/bin/env node
// Billion Context probe: mode evidence only, never a mapping claim, never a throw.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { probeBillionContext } from '../src/adapters/billion-context.ts'

const SESSION = 'session-a'
const ledger = JSON.stringify({ 'session-a': { lastSeen: 1790662649762 }, 'session-b': { lastSeen: 1 } })
const readLedger = (text: string | undefined) => () => text
const stateDir = 'C:/state/billion-context'

// 1. Proxy/attach/rewrite markers win: bili owns the provider request.
for (const env of [{ BILLION_CONTEXT_PROXY: 'http://127.0.0.1:8787' }, { BILLION_CONTEXT_ATTACH: '1' }, { BILI_PROVIDER_REWRITES: '' }]) {
  const probe = probeBillionContext({ env, sessionId: SESSION, stateDir, readFile: readLedger(ledger) })
  assert.equal(probe.mode, 'proxy')
  assert.equal(probe.mapping, 'unavailable')
  assert.match(probe.reason ?? '', /outside this Session/)
}

// 2. No ledger file at all: absent, still no mapping claim.
const absent = probeBillionContext({ env: {}, sessionId: SESSION, stateDir, readFile: () => undefined })
assert.equal(absent.mode, 'absent')
assert.equal(absent.sessionSeen, false)
assert.deepEqual(absent.sources, [join(stateDir, 'plugin-conversations.json')])

// 3. Native marker: mode native plus the recorded generation.
const native = probeBillionContext({ env: { BILLION_CONTEXT_NATIVE: 'dsh' }, sessionId: SESSION, stateDir, readFile: readLedger(ledger) })
assert.equal(native.mode, 'native')
assert.equal(native.sessionSeen, true)
assert.equal(native.generation, 1790662649762)
assert.equal(native.mapping, 'unavailable')

// 4. Ledger names the Session but no native marker: ownership unverified, never 'absent'.
const seen = probeBillionContext({ env: {}, sessionId: SESSION, stateDir, readFile: readLedger(ledger) })
assert.equal(seen.mode, 'unknown')
assert.equal(seen.sessionSeen, true)
assert.match(seen.reason ?? '', /no native marker/)

// 5. Ledger readable but this Session unseen: nothing owns it.
const unseen = probeBillionContext({ env: {}, sessionId: 'session-z', stateDir, readFile: readLedger(ledger) })
assert.equal(unseen.mode, 'absent')
assert.equal(unseen.sessionSeen, false)

// 6. An unreadable state directory is 'unknown' — never 'absent'.
const broken = probeBillionContext({ env: {}, sessionId: SESSION, stateDir, readFile: () => { throw new Error('EACCES') } })
assert.equal(broken.mode, 'unknown')
assert.match(broken.reason ?? '', /could not be read \(EACCES\)/)

// 7. Damaged JSON is 'unknown' too.
const corrupt = probeBillionContext({ env: {}, sessionId: SESSION, stateDir, readFile: readLedger('{oops') })
assert.equal(corrupt.mode, 'unknown')
assert.match(corrupt.reason ?? '', /not valid JSON/)

// 8. A non-object ledger never crashes.
const scalar = probeBillionContext({ env: { BILLION_CONTEXT_NATIVE: 'dsh' }, sessionId: SESSION, stateDir, readFile: readLedger('42') })
assert.equal(scalar.mode, 'native')
assert.equal(scalar.generation, undefined)

console.log('BILLION PROBE OK')
