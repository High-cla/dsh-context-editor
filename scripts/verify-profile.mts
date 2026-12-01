#!/usr/bin/env node
/**
 * Verify the live DSH profile wiring for the M3 pruner replacement (read-only).
 *
 * Proves that, starting from a real profile directory, the bare specifier
 * '@deepseek-ai/dsh-compaction-tool-result-pruner' resolves to the drop-in shim
 * and that the loaded entry really is the guarded implementation.
 *
 * No writes to the profile: the probe config lives in the OS temp dir and the
 * profile directory is passed as boot()'s bareModuleBaseUrl.
 */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const PACKAGE = '@deepseek-ai/dsh-compaction-tool-result-pruner'
const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const profileDir = join(dshHome, 'profiles', process.argv[2] ?? 'web')
const profileUrl = pathToFileURL(profileDir).href + '/'

const requireFromProfile = createRequire(join(profileDir, 'package.json'))
let resolved
try {
  resolved = requireFromProfile.resolve(PACKAGE)
} catch (error) {
  console.error('FAIL  cannot resolve ' + PACKAGE + ' from ' + profileDir + ': ' + error.message)
  process.exit(1)
}
console.log('resolved: ' + resolved)

const { boot } = await import(
  pathToFileURL(requireFromProfile.resolve('@deepseek-ai/dsh-app-boot')).href
)

const root = mkdtempSync(join(tmpdir(), 'dsh-profile-verify-'))
const configPath = join(root, 'cordis.yml')
writeFileSync(
  configPath,
  `- id: tool-result-pruner
  name: '${PACKAGE}'
  config:
    thresholdChars: 8192
    headChars: 4096
    tailChars: 1024
`,
)

let failed = false
const check = (ok, label) => {
  console.log((ok ? 'ok    ' : 'FAIL  ') + label)
  if (!ok) failed = true
}

try {
  const ctx = await boot(
    'profile-verify',
    configPath,
    [],
    (hostCtx) => {
      hostCtx.provide('tokenMeter', { estimateMessage: () => 3 })
    },
    profileUrl,
  )
  const service = ctx.get('toolResultPruner')
  const unwrapped: any = ctx.loader.unwrapExports(await import(pathToFileURL(resolved).href))
  check(Array.isArray(unwrapped?.inject) && unwrapped.inject.includes('tokenMeter'), 'default export keeps inject through the loader unwrap (cordis-plugin-loader/lib/index.js:812)')
  check(service?.guarded === true, 'profile resolution loads the guarded implementation')
  check(service?.config?.thresholdChars === 8192, 'built-in entry config reaches the shim unchanged')
  check(typeof service?.pruneSession === 'function', 'service exposes pruneSession')
  await ctx.fiber.dispose()

  // The real profile mounts this entry before token-meter finishes waiting on
  // sessionProjections, so the entry must stay pending instead of reading ctx.tokenMeter.
  const lateCtx: any = await boot('profile-verify', configPath, [], (hostCtx: any) => {
    setTimeout(() => hostCtx.provide('tokenMeter', { estimateMessage: () => 3 }), 50)
  }, profileUrl)
  check(lateCtx.get('toolResultPruner') === undefined, 'entry stays pending while tokenMeter is still missing')
  await new Promise((resolve) => setTimeout(resolve, 300))
  check(lateCtx.get('toolResultPruner')?.guarded === true, 'entry activates once tokenMeter arrives late')
  await lateCtx.fiber.dispose()
} catch (error) {
  failed = true
  console.error('FAIL  boot: ' + (error?.stack ?? error))
} finally {
  rmSync(root, { recursive: true, force: true })
}

if (failed) process.exit(1)
console.log('PROFILE WIRING OK')
