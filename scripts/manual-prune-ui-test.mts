import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8')
let registration
let component
let loaderEntry

const React = {
  Fragment: Symbol.for('react.fragment'),
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (initial) => [initial, () => {}],
  useId: () => 'manual-prune-title-test',
}
const window = { __ModuleLoader__: { load(entry) { loaderEntry = entry } } }

runInNewContext(source, { window, Promise, Error, Object, String, RegExp, Number })
assert.equal(loaderEntry?.id, 'dsh-context-editor')
assert.equal(typeof loaderEntry?.factory, 'function')

const plugin = loaderEntry.factory((id) => {
  assert.equal(id, 'react')
  return React
})
assert.equal(plugin.name, 'dsh-context-editor')
assert.ok(plugin.inject.includes('slots'))
assert.ok(plugin.inject.includes('remote'))
assert.ok(plugin.inject.includes('remote.commands'))
assert.ok(plugin.inject.includes('uiWorkspace'))

const forks = []
const calls = []
let openSessionCalls = 0
const ctx = {
  uiWorkspace: {
    forkSession: async (sessionId, onCreated) => {
      forks.push(sessionId)
      onCreated?.('child-session')
      return 'child-session'
    },
    openSession: () => { openSessionCalls++ },
  },
  remote: {
    commands: {
      execute: async (...args) => {
        calls.push(args)
        return { commandId: 'command-1', result: { kind: 'success', text: [
          'surface: revision abc123',
          'candidates: 3 · eligible 2',
        ].join('\n') } }
      },
    },
  },
  slots: {
    inject(name, install) {
      assert.equal(name, 'conversation.chat.assistant-actions')
      install()
    },
    register(config, render) {
      registration = config
      component = render
      return () => {}
    },
  },
}
plugin.apply(ctx)
assert.equal(registration?.name, 'conversation.chat.assistant-actions')
assert.equal(registration?.id, 'context-editor-manual-prune')
assert.equal(registration?.order, Number.MAX_SAFE_INTEGER)
assert.equal(typeof component, 'function')

const injected = registration.inject()
const action = component({
  sessionId: 'source-session',
  useSession: () => false,
  forkWithoutOpening: injected.forkWithoutOpening,
  runPruneCommand: injected.runPruneCommand,
})
assert.equal(action.type, 'button')
assert.equal(action.props['aria-label'], '手动裁剪上下文')

await action.props.onClick()
assert.deepEqual(forks, ['source-session'], 'click forks the current session through DSH UI Workspace helper')
assert.deepEqual(calls, [
  ['child-session', '/context-prune', []],
], 'preview is executed against the child, not the source session')
assert.equal(openSessionCalls, 0, 'the action never opens or selects the child conversation')
assert.ok(source.includes("'/context-prune apply ' + preview.revision + ' all"))
assert.ok(!source.includes("'/context-prune apply ' + preview.revision + ' all --force"))
assert.ok(!source.includes('openSession('), 'the client bundle must never navigate to the fork')

console.log('MANUAL PRUNE NON-NAVIGATING FORK WIRING OK')
