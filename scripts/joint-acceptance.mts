// Joint acceptance: what a co-install profile can prove without a restart.
//
// Read-only. Prints PASS / FAIL / UNKNOWN / MANUAL per item from
// docs/08-plugin-coordination.md §6, and exits 1 only when something is provably
// wrong. Anything that needs a running GUI is printed with the exact command.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readProviderContext, formatProviderReading } from '../src/provider-status.ts'
import { manualWriteBlockReason } from '../src/write-guard.ts'

const DSH_HOME = process.env.DSH_HOME ?? 'C:/Users/11/.dsh'
const PROFILE = process.argv[2] ?? 'web'
const profileDir = join(DSH_HOME, 'profiles', PROFILE)

type Verdict = 'PASS' | 'FAIL' | 'UNKNOWN' | 'MANUAL' | 'N/A'
let failed = 0
function report(verdict: Verdict, item: string, detail: string): void {
  if (verdict === 'FAIL') failed += 1
  console.log(verdict.padEnd(9) + item + (detail === '' ? '' : '  — ' + detail))
}

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** Version of one installed plugin, or undefined when absent. */
function installedVersion(name: string): string | undefined {
  const manifest = readJson(join(profileDir, 'node_modules', name, 'package.json'))
  return typeof manifest?.version === 'string' ? name + '@' + manifest.version : undefined
}

if (!existsSync(profileDir)) {
  console.log('profile not found: ' + profileDir)
  process.exitCode = 1
} else {
  // --- 0. what is installed -------------------------------------------------
  const declared: Record<string, string> = readJson(join(profileDir, 'package.json'))?.dependencies ?? {}
  const wanted = ['billion-context', 'dsh-live-compact', 'dsh-plugin-save-token']
  const versions = wanted.map((name) => installedVersion(name) ?? name + ' (absent)')
  const iotNames = Object.keys(declared).filter((name) => /items-of-thoughts|iot-thinking/i.test(name))
  console.log('installed: ' + versions.join(' · '))
  report(iotNames.length === 0 ? 'N/A' : 'MANUAL', 'IoT thinking rewrite', iotNames.length === 0 ? 'IoT is not installed in this profile' : 'installed: ' + iotNames.join(','))

  // --- 1/2. admission ownership --------------------------------------------
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const patch = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : ''
  const contextEditorBlock = /- id: context-editor[\s\S]*?(?=\n- |\s*$)/.exec(patch)?.[0] ?? ''
  const admissionOff = /admission:\s*(?:\n\s*[^\n]*)*?enabled:\s*false/.test(contextEditorBlock)
  const saveTokenInstalled = versions[2] !== 'dsh-plugin-save-token (absent)'
  if (!saveTokenInstalled) report('N/A', 'admission ownership', 'save-token is not installed; Context Editor may own admission')
  else report(admissionOff ? 'PASS' : 'FAIL', 'admission ownership', admissionOff ? 'context-editor admission is off, save-token owns it' : 'context-editor admission is ON while save-token is installed (docs/08 §3.3)')

  // --- 3. prune shim must not be installed next to a live-compact owner -----
  const shimName = 'dsh-context-editor-pruner-shim'
  const shimJunction = existsSync(join(profileDir, 'node_modules', '@deepseek-ai', 'dsh-compaction-tool-result-pruner', 'package.json'))
  const shimInserted = /dsh-context-editor-pruner-shim|dsh-context-editor\/pruner/.test(patch)
  const prunerEntry = /name:\s*['"]?(?:@deepseek-ai\/dsh-compaction-tool-result-pruner|dsh-context-editor\/pruner)['"]?[\s\S]{0,200}/.exec(patch)?.[0] ?? ''
  const prunerOptIn = /enabled:\s*true/.test(prunerEntry)
  if ((shimJunction || shimInserted) && prunerOptIn) {
    report('MANUAL', 'toolResultPruner ownership', 'a second pruner opted in (enabled: true); confirm it is the only provider before booting')
  } else if (shimJunction || shimInserted) {
    report('PASS', 'toolResultPruner ownership', 'the pruner entry resolves but stays inert (no enabled: true); Live Compact keeps the service')
  } else {
    report('PASS', 'toolResultPruner ownership', 'no extra pruner is wired; Live Compact keeps the service')
  }

  // --- 4. provider accounting ----------------------------------------------
  const reading = await readProviderContext({})
  report(reading.kind === 'billion-context' ? 'PASS' : 'UNKNOWN', 'provider accounting', formatProviderReading(reading).split('\n')[0])

  // --- 5. manual writes fail closed ----------------------------------------
  const fakeSession = { header: {}, log: [], surface: { nodes: [] }, eventAt: () => undefined, deriveEventMessage: () => undefined }
  const unknownReason = manualWriteBlockReason('unknown', fakeSession as never)
  const attestReason = manualWriteBlockReason('dsh-surface', fakeSession as never)
  if (unknownReason === undefined) report('FAIL', 'manual write gate', 'authority=unknown did not block writes')
  else if (process.env.BILLION_CONTEXT_NATIVE !== undefined || process.env.BILLION_CONTEXT_PROXY !== undefined) {
    report(attestReason === undefined ? 'FAIL' : 'PASS', 'manual write gate', 'Billion Context markers present; even an attestation is overridden (' + String(attestReason).slice(0, 80) + ')')
  } else report('PASS', 'manual write gate', 'authority=unknown blocks writes (' + String(unknownReason).slice(0, 70) + ')')

  // --- 6. the rest needs a running turn ------------------------------------
  report('MANUAL', 'admission counters after a big output', 'run: /context-prune admission')
  report('MANUAL', 'single compaction owner this turn', 'run: dsh-live-compact status, and compare with the Billion Context panel')
  report('MANUAL', 'protected candidates (markers/checkpoints/reasoning)', 'run: node scripts/m5-prune-command-test.mts (scenarios E2/J)')

  console.log('')
  console.log(failed === 0 ? 'JOINT ACCEPTANCE: no provable defect (see MANUAL/UNKNOWN above)' : 'JOINT ACCEPTANCE FAILED: ' + failed)
  if (failed > 0) process.exitCode = 1
}
