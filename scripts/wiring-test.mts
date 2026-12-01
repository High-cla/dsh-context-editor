// M2 wiring: prove the real DSH loader imports this package by bare name from a
// profile root, activates it with the composed config, and installs /context-inspect.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const DSH_NM = 'C:/Users/11/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'
const repoRoot = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))

const ROOT_CONFIG = `- id: context-editor
  name: dsh-context-editor
  config:
    admission:
      enabled: true
      thresholdChars: 8192
      headChars: 4096
      tailChars: 1024
`

const root = mkdtempSync(join(tmpdir(), 'dsh-wiring-'))
let failed = 0
const check = (ok: boolean, label: string): void => {
  console.log((ok ? 'ok   ' : 'FAIL ') + label)
  if (!ok) failed += 1
}

try {
  mkdirSync(join(root, 'node_modules'), { recursive: true })
  symlinkSync(repoRoot, join(root, 'node_modules', 'dsh-context-editor'), 'junction')
  writeFileSync(join(root, 'cordis.yml'), ROOT_CONFIG)

  // Host services live on the profile root, exactly like the real deployment, so
  // the config-tree entries resolve them from their ancestor chain.
  const commands: any = {
    registered: [] as any[],
    register(definition: any) {
      this.registered.push(definition)
      return () => this.registered.splice(this.registered.findIndex((d: any) => d === definition), 1)
    },
  }
  const tools: any = { registered: [] as any[], register(definition: any) { this.registered.push(definition); return () => {} } }

  const { boot } = await import('file:///' + DSH_NM + '/dsh-app-boot/lib/index.js')
  const editorModule: any = await import(new URL('../src/index.ts', import.meta.url).href)
  const ctx = await boot('wiring-test', join(root, 'cordis.yml'), [], (hostCtx: any) => {
    hostCtx.provide('commands', commands)
    hostCtx.provide('tools', tools)
  })
  const wire: any = { commands }
  const names: string[] = (wire?.commands?.registered ?? []).map((definition: any) => definition.name)
  check(names.includes('context-inspect'), 'context-editor activated; registered commands = ' + JSON.stringify(names))
  check(names.includes('context-prune'), 'M5 prune command registered next to the inspector')
  check(ctx.get('commands') === wire.commands, 'the plugin bound the host commands service')

  // The pruner is per-agent-preset, so the command must resolve it from the agent first.
  const fakePruner: any = { guarded: true }
  check(editorModule.resolvePrunerFor(ctx, { ctx: { get: (n: string) => (n === 'toolResultPruner' ? fakePruner : undefined) } }) === fakePruner,
    'resolvePrunerFor prefers the agent-scoped pruner')
  check(editorModule.resolvePrunerFor({ get: (n: string) => (n === 'toolResultPruner' ? fakePruner : undefined) }, {}) === fakePruner,
    'resolvePrunerFor falls back to the mounting scope')
  check(editorModule.resolvePrunerFor({ get: () => undefined }, {}) === undefined,
    'resolvePrunerFor reports an absent pruner instead of throwing')
  const loaderRef: any = ctx.loader
  await ctx.fiber.dispose()
  console.log('disposed the plugin tree cleanly')

  // Second scenario: the M3 service entry resolves through the "./pruner" subpath
  // export and provides ctx.toolResultPruner in its mounting scope.
  writeFileSync(join(root, 'cordis-pruner.yml'), `- id: context-editor-pruner
  name: dsh-context-editor/pruner
  config:
    enabled: true
    thresholdChars: 4096
    headChars: 2048
    tailChars: 512
`)
  const prunerCtx: any = await boot('wiring-test', join(root, 'cordis-pruner.yml'), [], (hostCtx: any) => {
    hostCtx.provide('tokenMeter', { estimateMessage: () => 7 })
  })
  const service: any = prunerCtx.get('toolResultPruner')
  check(service !== undefined, 'pruner subpath entry provided ctx.toolResultPruner')
  check(service?.config?.thresholdChars === 4096, 'service received the composed config (thresholdChars 4096)')
  check(typeof service?.pruneSession === 'function', 'service exposes pruneSession')
  check(editorModule.resolvePrunerFor({ get: () => undefined }, {}) !== undefined,
    'a root-scope command reaches the isolated pruner through the registry')
  await prunerCtx.fiber.dispose()
  check(editorModule.resolvePrunerFor({ get: () => undefined }, {}) === undefined,
    'disposing the pruner entry unregisters it')

  // Third scenario: the drop-in shim answers the built-in package name, so a profile
  // that resolves '@deepseek-ai/dsh-compaction-tool-result-pruner' lands in our code.
  mkdirSync(join(root, 'node_modules', '@deepseek-ai'), { recursive: true })
  symlinkSync(join(repoRoot, 'packages', 'pruner-shim'), join(root, 'node_modules', '@deepseek-ai', 'dsh-compaction-tool-result-pruner'), 'junction')
  writeFileSync(join(root, 'cordis-shim.yml'), `- id: tool-result-pruner
  name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
  config:
    enabled: true
    thresholdChars: 8192
    headChars: 4096
    tailChars: 1024
`)
  const shimCtx: any = await boot('wiring-test', join(root, 'cordis-shim.yml'), [], (hostCtx: any) => {
    hostCtx.provide('tokenMeter', { estimateMessage: () => 3 })
  })
  const shimService: any = shimCtx.get('toolResultPruner')
  check(shimService?.guarded === true, 'built-in package name resolves to the guarded implementation')
  check(shimService?.config?.thresholdChars === 8192, 'shim received the built-in entry config unchanged')
  await shimCtx.fiber.dispose()

  // Fourth: export shape. The loader unwraps an ESM module to its `default`
  // (cordis-plugin-loader/lib/index.js:812) before reading `plugin.inject`, so the
  // default export must be the plugin object, never a bare apply function.
  const shimModule: any = await import(new URL('../packages/pruner-shim/index.ts', import.meta.url).href)
  check(Array.isArray(shimModule.default?.inject), 'shim default export carries inject (survives unwrapExports)')
  check(Array.isArray(editorModule.default?.inject), 'context-editor default export carries inject')
  const prunerModule: any = await import(new URL('../src/pruner.ts', import.meta.url).href)
  check(Array.isArray(prunerModule.default?.inject), 'pruner module default export carries inject')

  // Fifth: a dependency that arrives late must keep the entry pending instead of
  // activating early and reading a missing service.
  writeFileSync(join(root, 'cordis-late.yml'), `- id: tool-result-pruner
  name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
  config:
    enabled: true
    thresholdChars: 2048
`)
  const lateCtx: any = await boot('wiring-test', join(root, 'cordis-late.yml'), [], (hostCtx: any) => {
    setTimeout(() => hostCtx.provide('tokenMeter', { estimateMessage: () => 5 }), 50)
  })
  check(lateCtx.get('toolResultPruner') === undefined, 'entry stays pending while tokenMeter is still missing')
  await new Promise((resolve) => setTimeout(resolve, 300))
  check(lateCtx.get('toolResultPruner')?.guarded === true, 'entry activates once tokenMeter arrives late')
  await lateCtx.fiber.dispose()

  // Sixth: drive the loader's own unwrap on both shapes. This is the mechanism
  // behind "cannot get property \"tokenMeter\" without inject": a bare-apply default
  // activates immediately (boot only warns "1 entry did not activate"), while the
  // plugin object keeps its inject and stays pending instead.
  const fixtureModule: any = await import(new URL('./fixtures/bare-apply-plugin.ts', import.meta.url).href)
  check(loaderRef.unwrapExports(shimModule)?.inject?.includes('tokenMeter') === true, 'real loader unwrap keeps inject on the shim default')
  check(loaderRef.unwrapExports(fixtureModule)?.inject === undefined, 'real loader unwrap strips inject from a bare-apply default')
} catch (error) {
  const detail = error instanceof Error ? String(error.message).split('\n')[0] : String(error)
  check(false, 'boot threw: ' + detail)
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(failed === 0 ? 'WIRING OK' : 'WIRING FAILED: ' + failed)
if (failed > 0) process.exitCode = 1
