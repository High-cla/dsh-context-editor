// Read-only release acceptance for the current request-side manual turn cut (docs/11).
//
// Every row is PASS, FAIL, MANUAL or INFO. FAIL sets the exit code; MANUAL means
// this machine cannot prove the row (missing CLI, missing profile), and it is
// never reported as a pass. The script writes nothing and loads no plugin.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dshHome = process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.dsh')
const profile = process.env.DSH_PROFILE ?? 'web'
const profileDir = join(dshHome, 'profiles', profile)
const rows = []

function row(status, name, detail) {
  rows.push([status, name, detail])
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return undefined }
}

function read(path) {
  try { return readFileSync(path, 'utf8') } catch { return undefined }
}

// 1. Supported runtime matrix: Node floor from the manifest, versions as installed.
const manifest = readJson(join(repo, 'package.json'))
const nodeMajor = Number(process.versions.node.split('.')[0])
const nodeMinor = Number(process.versions.node.split('.')[1])
const floorMajor = 22
const floorMinor = 18
if (nodeMajor > floorMajor || (nodeMajor === floorMajor && nodeMinor >= floorMinor)) {
  row('PASS', 'node runtime', process.versions.node + ' satisfies engines ' + (manifest?.engines?.node ?? '?'))
} else {
  row('FAIL', 'node runtime', process.versions.node + ' is below engines ' + (manifest?.engines?.node ?? '?'))
}

// 2. Installed DSH and the peer versions this plugin was built against.
const dshManifest = readJson(join(dshHome, '..', 'AppData', 'Roaming', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
const dshVersion = dshManifest?.version
const peers = manifest?.peerDependencies ?? {}
if (typeof dshVersion === 'string') {
  const dshPeers = Object.entries(peers).filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
  const drifted = dshPeers.filter(([, range]) => String(range) !== dshVersion)
  if (drifted.length === 0) row('PASS', 'dsh version', 'installed ' + dshVersion + ' matches every dsh peer range')
  else row('MANUAL', 'dsh version', 'installed ' + dshVersion + ' vs peer ranges ' + drifted.map(([n, r]) => n + '@' + r).join(', ') + ': rc drift must be re-verified, not assumed')
} else {
  row('MANUAL', 'dsh version', 'dsh is not installed where this script looks; record the matrix by hand')
}

// 3. Profile wiring: the entry must be present, and its attestation must be explicit.
const dump = spawnSync('dsh', ['--profile', profile, '--dump-config'], { encoding: 'utf8', shell: true, timeout: 180_000 })
const config = dump.status === 0 ? (dump.stdout ?? '') : undefined
if (config === undefined) {
  row('MANUAL', 'profile wiring', 'dsh --profile ' + profile + ' --dump-config failed; wiring unverified on this machine')
} else if (!/id:\s*context-editor/.test(config)) {
  row('FAIL', 'profile wiring', 'no context-editor entry in the composed config of profile ' + profile)
} else {
  const leftover = /contextAuthority:\s*/.test(config)
  row('PASS', 'profile wiring', 'entry present in profile ' + profile + (leftover ? ' · a leftover contextAuthority key is still set (unused since 0.3.0)' : ''))
}

// 3b. Profile bundle listing: the Web Plugins page enumerates profile dependencies plus
// dsh.profile.bundles, so the row exists only when both carry this package.
const profileManifest = readJson(join(profileDir, 'package.json'))
const bundleName = manifest?.name
if (profileManifest === undefined) {
  row('MANUAL', 'profile bundle', 'no package.json in ' + profileDir + '; the Plugins page listing is unverified')
} else {
  const dependency = profileManifest.dependencies?.[bundleName]
  const selected = (profileManifest.dsh?.profile?.bundles ?? []).includes(bundleName)
  if (dependency === undefined) row('INFO', 'profile bundle', bundleName + ' is not a profile dependency; the Plugins page lists bundles only (scripts/install-profile-bundle.mts)')
  else if (!selected) row('INFO', 'profile bundle', bundleName + ' is installed but not selected in dsh.profile.bundles; its Plugins toggle reads as off')
  else row('PASS', 'profile bundle', bundleName + ' is a selected profile bundle (' + String(dependency) + ')')
}
// 4. Third-party context owners installed in the same profile, for the record.
for (const pkg of ['billion-context', 'dsh-live-compact', 'dsh-plugin-save-token', 'dsh-plugin-iot-thinking']) {
  const installed = readJson(join(profileDir, 'node_modules', pkg, 'package.json'))?.version
  if (installed === undefined) row('INFO', 'profile dependency', pkg + ' not installed')
  else if (pkg === 'dsh-live-compact' && installed !== '1.1.15') {
    row('MANUAL', 'spine version', 'dsh-live-compact ' + installed + ' (1.1.15 adds stand-down/read-only recovery; verify checkpoint shapes with the installed version)')
  } else row('INFO', 'profile dependency', pkg + ' ' + installed)
}

// 5. Single ownership: no admission hook, no second pruner, no fork/navigation.
const entryText = read(join(repo, 'src', 'index.ts')) ?? ''
if (entryText.includes('post-execute')) {
  row('FAIL', 'single ownership', 'the plugin entry still registers an admission path')
} else {
  row('PASS', 'single ownership', 'no tools/post-execute admission in the entry')
}

const sources = ['index.ts', 'turn-cut-command.ts', 'cut-point.ts', 'receipt.ts', 'cut-filter.ts', 'cut-store.ts', 'turn-cut-gate.ts', 'restore-log.ts', 'surface.ts', 'adapters/billion-context.ts', 'adapters/token-estimate.ts', 'cache/cost-model.ts']
const forbidden = []
const writes = []
for (const file of sources) {
  const text = read(join(repo, 'src', file)) ?? ''
  for (const needle of ['sessions.fork', 'forkSession', 'openSession']) {
    if (text.includes(needle)) forbidden.push(file + ':' + needle)
  }
  // The request-side cut must never touch the log: no append, no surface replacement.
  for (const needle of ['session.append(', 'surfaceOp']) {
    if (text.includes(needle)) writes.push(file + ':' + needle)
  }
}
if (forbidden.length === 0) row('PASS', 'no fork / no navigation', 'no fork, forkSession or openSession call in the plugin sources')
else row('FAIL', 'no fork / no navigation', forbidden.join(', '))
if (writes.length === 0) row('PASS', 'log stays closed', 'no session.append or surfaceOp in the ' + sources.length + ' plugin source(s)')
else row('FAIL', 'log stays closed', 'the cut must not write the log: ' + writes.join(', '))

// 5b. The seam this plugin wraps: the host request builder must still derive messages there.
// It is a documented public method, not a plugin extension point, so drift is a release risk.
{
  const hostRoot = join(dshHome, '..', 'AppData', 'Roaming', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai')
  const loopText = read(join(hostRoot, 'dsh-agent-loop', 'lib', 'index.js'))
  const sessionText = read(join(hostRoot, 'dsh-session', 'lib', 'index.js'))
  if (loopText === undefined || sessionText === undefined) {
    row('MANUAL', 'request seam', 'the installed dsh-agent-loop/dsh-session build is unreadable here; confirm by hand that the request builder still calls Session.deriveMessages()')
  } else {
    const callsDerive = /session\.deriveMessages\(\)/.test(loopText)
    const marksRequest = /markAgentLoopRequest/.test(loopText)
    const sessionExposes = /deriveMessages\(\) \{/.test(sessionText)
    if (callsDerive && marksRequest && sessionExposes) {
      row('PASS', 'request seam', 'the agent loop still builds its request from session.deriveMessages() and marks it with markAgentLoopRequest')
    } else if (!callsDerive) {
      row('FAIL', 'request seam', 'dsh-agent-loop no longer calls session.deriveMessages(); the request-side cut would silently stop applying')
    } else {
      row('FAIL', 'request seam', 'the seam shape changed (markAgentLoopRequest ' + String(marksRequest) + ', Session.deriveMessages ' + String(sessionExposes) + '); re-verify before release')
    }
  }
}

// 6. Documentation required by the release: implementation, behavior, acceptance.
for (const doc of ['docs/05-implementation-and-tests.md', 'docs/09-manual-prune-button.md', 'docs/11-release-acceptance.md']) {
  row(existsSync(join(repo, doc)) ? 'PASS' : 'FAIL', 'documentation', doc)
}

// 7. The repository runs its own checks: every registered script must exist.
const checkAll = read(join(repo, 'scripts', 'check-all.mts')) ?? ''
const registered = [...checkAll.matchAll(/'(scripts\/[^']+\.mts)'/g)].map((m) => m[1])
const missing = registered.filter((script) => !existsSync(join(repo, script)))
if (missing.length === 0) row('PASS', 'check registry', registered.length + ' registered script(s) exist')
else row('FAIL', 'check registry', 'missing ' + missing.join(', '))

// 8. Canary and provider accounting stay manual: this machine cannot prove them.
row('MANUAL', 'isolated canary', 'click the action in a throwaway Session and confirm: the next request omits the dropped messages, the log grows by none, and the GUI keeps the text')
row('MANUAL', 'provider reconciliation', 'compare the receipt estimate with the next request usage; keep unknown when the provider reports none')

const width = Math.max(...rows.map(([status]) => status.length))
for (const [status, name, detail] of rows) {
  console.log(status.padEnd(width) + '  ' + name.padEnd(24) + '  ' + detail)
}
const failed = rows.filter(([status]) => status === 'FAIL').length
const manual = rows.filter(([status]) => status === 'MANUAL').length
console.log('RELEASE ACCEPTANCE ' + (failed === 0 ? 'OK' : 'FAILED') + ' · ' + manual + ' manual row(s)')
if (failed > 0) process.exitCode = 1