import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8')
let registration
let component
let loaderEntry

const stateWrites = []
const React = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (initial) => [initial, (next) => stateWrites.push(next)],
  useRef: (initial) => ({ current: initial }),
}
const window = { __ModuleLoader__: { load(entry) { loaderEntry = entry } } }

runInNewContext(source, { window, Promise, Error, Object, String, Number })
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
assert.ok(!plugin.inject.includes('uiWorkspace'), 'the action does not depend on Session creation/navigation')

const calls = []
const ctx = {
  remote: {
    commands: {
      execute: async (...args) => {
        calls.push(args)
        return {
          ok: true,
          value: {
            commandId: 'command-1',
            result: { kind: 'success', text: 'truncated current Session after turn 2' },
          },
        }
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
  sessionId: 'current-session',
  messageId: 'assistant-message-2',
  useSession: () => false,
  runPruneCommand: injected.runPruneCommand,
})
assert.equal(action.type, 'button')
assert.equal(action.props['aria-label'], '从此回合之后截断上下文')
assert.equal(action.props.disabled, false)

await action.props.onClick()
assert.equal(calls.length, 1)
assert.equal(calls[0][0], 'current-session')
assert.equal(calls[0][1], '/context-prune truncate-message assistant-message-2')
assert.deepEqual(Array.from(calls[0][2]), [], 'the command has no positional arguments')
assert.equal(source.includes('forkSession('), false, 'the client never creates a child Session')
assert.equal(source.includes('openSession('), false, 'the client never navigates to another conversation')
assert.equal(source.includes('uiWorkspace'), false, 'the client has no workspace/fork dependency')
assert.ok(source.includes("'/context-prune truncate-message ' + messageId"))
assert.ok(source.includes("const ACTION_SLOT = 'conversation.chat.assistant-actions'"))
assert.ok(source.includes("const ACTION_ID = 'context-editor-manual-prune'"))
assert.ok(source.includes("envelope.ok === true ? envelope.value : envelope"), 'RemoteResult success envelope is unwrapped')
assert.ok(source.includes('envelope.ok === false'), 'RemoteResult error envelope is handled explicitly')

// Running Sessions keep the action disabled.
const runningAction = component({
  sessionId: 'current-session',
  messageId: 'assistant-message-2',
  useSession: () => true,
  runPruneCommand: injected.runPruneCommand,
})
assert.equal(runningAction.props.disabled, true)

// A RemoteResult error is surfaced to the action state rather than treated as success.
const failedAction = component({
  sessionId: 'current-session',
  messageId: 'assistant-message-2',
  useSession: () => false,
  runPruneCommand: async () => ({ ok: false, error: { message: 'remote denied' } }),
})
await failedAction.props.onClick()
assert.ok(stateWrites.includes('remote denied') || stateWrites.some((value) =>
  value && value.kind === 'error' && value.text === 'remote denied',
), 'RemoteResult { ok: false } is surfaced to the UI')

// A synchronous ref lock prevents a second click before React commits disabled state.
let releaseCommand
let lockedCalls = 0
const lockedAction = component({
  sessionId: 'current-session',
  messageId: 'assistant-message-2',
  useSession: () => false,
  runPruneCommand: () => {
    lockedCalls += 1
    return new Promise((resolve) => { releaseCommand = resolve })
  },
})
const firstClick = lockedAction.props.onClick()
const secondClick = lockedAction.props.onClick()
await secondClick
assert.equal(lockedCalls, 1, 'a fast double click dispatches only one truncate command')
releaseCommand({
  ok: true,
  value: { commandId: 'command-2', result: { kind: 'success', text: 'truncated' } },
})
await firstClick

console.log('MANUAL IN-PLACE TURN TRUNCATION UI WIRING OK')
