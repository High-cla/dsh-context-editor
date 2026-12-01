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

const calls = []
const ctx = {
  remote: {
    commands: {
      execute: async (...args) => {
        calls.push(args)
        return { commandId: 'command-1', result: { kind: 'success', text: 'preview output' } }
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

const injected = registration.inject('session-123')
const response = await injected.runPruneCommand('/context-prune')
assert.equal(response.result.text, 'preview output')
assert.equal(JSON.stringify(calls), JSON.stringify([['session-123', '/context-prune', []]]))

const action = component({
  useSession: () => false,
  runPruneCommand: injected.runPruneCommand,
})
assert.equal(action.type, 'button')
assert.equal(action.props['aria-label'], '手动裁剪上下文')
const beforeClick = calls.length
action.props.onClick()
assert.equal(calls.length, beforeClick + 1, 'clicking the action requests a fresh Host preview')
assert.equal(calls[calls.length - 1][1], '/context-prune')
assert.ok(source.includes("'/context-prune apply ' + preview.revision + ' all'"))
assert.ok(!source.includes("'/context-prune apply ' + preview.revision + ' all --force'"))

console.log('MANUAL PRUNE UI WIRING OK')
