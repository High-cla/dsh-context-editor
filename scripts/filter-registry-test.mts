#!/usr/bin/env node
// Lifecycle of the request filter: one owner, exact restore, no stacked wrappers.
import assert from 'node:assert/strict'
import { applyCut, createFilterRegistry, cutFilterState, disposeAllCutFilters, installCutFilter } from '../src/cut-filter.ts'

const messages = [
  { id: 'system-1', role: 'system', content: [{ type: 'text', text: 'sys' }] },
  { id: 'user-1', role: 'user', content: [{ type: 'text', text: 'first' }] },
  { id: 'assistant-1', role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
  { id: 'user-2', role: 'user', content: [{ type: 'text', text: 'second' }] },
]
const cut = { afterMessageId: 'assistant-1', droppedIds: ['user-2'] }

/** A Session stub with its own deriveMessages, and a call counter. */
function makeSession(id: string, source: () => readonly unknown[] = () => messages) {
  return {
    id,
    calls: 0,
    deriveMessages(): readonly unknown[] {
      this.calls += 1
      return source()
    },
  }
}

// 1. One install, one owner: disposeAll restores the Session's own method.
{
  const registry = createFilterRegistry()
  const session = makeSession('session-a')
  const original = session.deriveMessages
  registry.install(session, cut)
  assert.equal(session.deriveMessages().length, 3)
  assert.equal(registry.liveCount(), 1)
  assert.equal(registry.disposeAll(), 1)
  assert.equal(session.deriveMessages, original)
  assert.equal(session.deriveMessages().length, 4)
  assert.equal(registry.get(session), undefined)
  assert.equal(registry.liveCount(), 0)
}

// 2. Two Sessions, two wrappers, both restored; dispose is idempotent.
{
  const registry = createFilterRegistry()
  const a = makeSession('session-a')
  const b = makeSession('session-b')
  const originals = [a.deriveMessages, b.deriveMessages]
  registry.install(a, cut)
  registry.install(b, cut)
  assert.equal(registry.liveCount(), 2)
  assert.equal(registry.disposeAll(), 2)
  assert.equal(a.deriveMessages, originals[0])
  assert.equal(b.deriveMessages, originals[1])
  assert.equal(registry.disposeAll(), 0)
}

// 3. Removing one Session leaves the other filter in place.
{
  const registry = createFilterRegistry()
  const a = makeSession('session-a')
  const b = makeSession('session-b')
  registry.install(a, cut)
  registry.install(b, cut)
  assert.equal(registry.remove(a), true)
  assert.equal(registry.remove(a), false)
  assert.equal(a.deriveMessages().length, 4)
  assert.equal(b.deriveMessages().length, 3)
  registry.disposeAll()
}

// 4. Retargeting moves the selection instead of stacking a second wrapper.
{
  const registry = createFilterRegistry()
  const session = makeSession('session-a')
  const state = registry.install(session, cut)
  const again = registry.install(session, { afterMessageId: 'user-1', droppedIds: ['user-2', 'assistant-1'] })
  assert.equal(again, state)
  session.deriveMessages()
  // One wrapper means one call of the Session's own method per derivation.
  assert.equal(session.calls, 1)
  assert.deepEqual(registry.get(session)?.droppedIds, ['user-2', 'assistant-1'])
  registry.disposeAll()
}

// 5. A wrapper another plugin installed later is never clobbered by our dispose.
{
  const registry = createFilterRegistry()
  const session = makeSession('session-a')
  registry.install(session, cut)
  const foreign = (): readonly unknown[] => []
  session.deriveMessages = foreign
  assert.equal(registry.disposeAll(), 1)
  assert.equal(session.deriveMessages, foreign)
}

// 6. A derivation that is not an array fails closed instead of leaking history.
{
  const registry = createFilterRegistry()
  const broken = { id: 'session-broken', deriveMessages: (): unknown => undefined }
  registry.install(broken, cut)
  assert.throws(() => (broken.deriveMessages as () => unknown)(), /non-array/)
  registry.disposeAll()
}

// 7. The selection is a snapshot: later mutation of the caller's array changes nothing.
{
  const registry = createFilterRegistry()
  const ids = ['user-2']
  const session = makeSession('session-a')
  const state = registry.install(session, { afterMessageId: 'assistant-1', droppedIds: ids })
  ids.push('assistant-1')
  assert.equal(session.deriveMessages().length, 3)
  assert.ok(Object.isFrozen(state.droppedIds))
  assert.deepEqual(state.droppedIds, ['user-2'])
  registry.disposeAll()
}

// 8. Stats separate 'partially stale' from 'fully stale'.
{
  const registry = createFilterRegistry()
  const session = makeSession('session-a')
  const state = registry.install(session, { afterMessageId: 'assistant-1', droppedIds: ['user-2', 'gone-9'] })
  session.deriveMessages()
  assert.equal(state.stats.applications, 1)
  assert.equal(state.stats.partialStaleReads, 1)
  assert.equal(state.stats.lastMissing, 1)
  assert.equal(state.stats.staleReads, 0)
  registry.install(session, { afterMessageId: 'assistant-1', droppedIds: ['gone-1'] })
  session.deriveMessages()
  assert.equal(state.stats.staleReads, 1)
  assert.equal(state.stats.lastDropped, 0)
  assert.equal(state.stats.lastMissing, 1)
  registry.disposeAll()
}

// 9. applyCut counts the same way the wrapper does.
{
  const partial = applyCut(messages, ['user-2', 'gone-9'])
  assert.equal(partial.missing, 1)
  assert.equal(partial.dropped, 1)
  const stale = applyCut(messages, ['gone-1'])
  assert.equal(stale.reason, 'stale')
  assert.equal(stale.missing, 1)
  assert.equal(applyCut(messages, ['user-2']).missing, 0)
}

// 10. The module-level helpers are one owner, disposed by the plugin hook.
{
  const session = makeSession('session-z')
  const original = session.deriveMessages
  installCutFilter(session, cut)
  assert.equal(session.deriveMessages().length, 3)
  assert.notEqual(cutFilterState(session), undefined)
  assert.equal(disposeAllCutFilters(), 1)
  assert.equal(session.deriveMessages, original)
  assert.equal(cutFilterState(session), undefined)
}

console.log('FILTER REGISTRY OK')
