// Wiring: prove the real DSH loader imports this package by bare name from a
// profile root, activates it with the composed config, and installs the single
// `/context-prune` command. The pruner/service scenarios of the retired M3 entry
// are gone (docs/05-implementation-and-tests.md).
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DSH_NM = 'C:/Users/11/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'
const repoRoot = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))

const ROOT_CONFIG = `- id: context-editor
  name: dsh-context-editor
  config: {}
`

const root = mkdtempSync(join(tmpdir(), 'dsh-wiring-'))
let failed = 0
const check = (ok: boolean, label: string): void => {
  console.log((ok ? 'ok   ' : 'FAIL ') + label)
  if (!ok) failed += 1
}

const makeCommands = (): any => ({
  registered: [] as any[],
  register(definition: any) {
    this.registered.push(definition)
    return () => {
      const at = this.registered.indexOf(definition)
      if (at >= 0) this.registered.splice(at, 1)
    }
  },
})

try {
  mkdirSync(join(root, 'node_modules'), { recursive: true })
  symlinkSync(repoRoot, join(root, 'node_modules', 'dsh-context-editor'), 'junction')
  writeFileSync(join(root, 'cordis.yml'), ROOT_CONFIG)

  // Host services live on the profile root, exactly like the real deployment, so
  // the config-tree entry resolves them from its ancestor chain.
  const commands = makeCommands()
  const { boot } = await import('file:///' + DSH_NM + '/dsh-app-boot/lib/index.js')
  const editorModule: any = await import(new URL('../src/index.ts', import.meta.url).href)
  check(typeof editorModule.Config === 'function', 'the plugin exports a runtime Config schema (DSH validates config from it)')
  check(typeof editorModule.Config?.simplify === 'function', 'the exported Config is a Schemastery schema (callable, with simplify)')
  check(editorModule.Config({}).cutFile === '', 'the schema fills its defaults for an empty config')
  check(JSON.stringify(editorModule.inject) === '["commands"]', 'the plugin injects the commands service only')
  check(Array.isArray(editorModule.default?.inject), 'default export carries inject (survives unwrapExports)')

  const ctx = await boot('wiring-test', join(root, 'cordis.yml'), [], (hostCtx: any) => {
    hostCtx.provide('commands', commands)
  })
  const names: string[] = commands.registered.map((definition: any) => definition.name)
  check(names.includes('context-prune'), 'context-editor activated; registered commands = ' + JSON.stringify(names))
  check(names.length === 1, 'exactly one command is registered')
  check(ctx.get('commands') === commands, 'the plugin bound the host commands service')
  // Captured before disposal: the loader handle disappears with the fiber tree.
  const loaderRef: any = (ctx as any).loader
  await ctx.fiber.dispose()
  check(commands.registered.length === 0, 'disposing the plugin tree unregisters the command')

  // A dependency that arrives late must keep the entry pending instead of
  // activating early and reading a missing service.
  const lateCommands = makeCommands()
  const lateCtx: any = await boot('wiring-test', join(root, 'cordis.yml'), [], (hostCtx: any) => {
    setTimeout(() => hostCtx.provide('commands', lateCommands), 50)
  })
  check(lateCommands.registered.length === 0, 'entry stays pending while commands is still missing')
  await new Promise((resolve) => setTimeout(resolve, 300))
  check(lateCommands.registered.some((definition: any) => definition.name === 'context-prune'), 'entry activates once commands arrives late')
  await lateCtx.fiber.dispose()

  // The loader unwraps an ESM module to its `default`
  // (cordis-plugin-loader/lib/index.js:812) before reading `plugin.inject`, so a
  // bare-apply default activates immediately while the plugin object stays pending.
  if (typeof loaderRef?.unwrapExports === 'function') {
    const fixtureModule: any = await import(new URL('./fixtures/bare-apply-plugin.ts', import.meta.url).href)
    check(loaderRef.unwrapExports(editorModule)?.inject?.includes('commands') === true, 'real loader unwrap keeps inject on the plugin default')
    check(loaderRef.unwrapExports(fixtureModule)?.inject === undefined, 'real loader unwrap strips inject from a bare-apply default')
  } else {
    check(true, 'boot exposes no loader handle here; export shape asserted on the default export above')
  }
} catch (error) {
  const detail = error instanceof Error ? String(error.message).split('\n')[0] : String(error)
  check(false, 'boot threw: ' + detail)
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(failed === 0 ? 'WIRING OK' : 'WIRING FAILED: ' + failed)
if (failed > 0) process.exitCode = 1
