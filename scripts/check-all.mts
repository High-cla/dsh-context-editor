// Run every executable check in this repository and report a single exit code.
import { spawnSync } from 'node:child_process'

const scripts = [
  // Request-side filter: boundary semantics, statuses, install/restore.
  'scripts/cut-filter-test.mts',
  // Filter lifecycle: one owner, exact restore, no stacked wrappers.
  'scripts/filter-registry-test.mts',
  // Cut-point selection: the refusal table, without a host Session.
  'scripts/cut-point-test.mts',
  // Receipts: deterministic numbers, stable operation ids, no transcript text.
  'scripts/receipt-test.mts',
  // Cut-point store: per-Session round trip, tolerant reads, default location.
  'scripts/cut-store-test.mts',
  // Command contract: record a cut, prove zero log writes, refuse clearly.
  'scripts/turn-cut-command-test.mts',
  // Status diagnostics: read-only, explicit states, memory-vs-disk consistency.
  'scripts/turn-cut-status-test.mts',
  // Real host Session: the filter changes its derivation and nothing else.
  'scripts/request-path-test.mts',
  // Idle gate: busy, queued input, missing atomic claim, concurrent claim.
  'scripts/turn-cut-gate-test.mts',
  // Format invariants: why the cut cannot be written into the Session log.
  'scripts/format-invariant-test.mts',
  // Real loader: bare-name import from a profile root, activation, late services.
  'scripts/wiring-test.mts',
  // Billion Context probe: mode evidence only, never a mapping claim.
  'scripts/billion-probe-test.mts',
  // Token estimates: provenance (meter vs characters/4) and hostile meters.
  'scripts/token-estimate-test.mts',
  // Cache cost model: retained prefix priced apart from the removed suffix.
  'scripts/cost-model-test.mts',
  // Release matrix and profile wiring, read-only.
  'scripts/release-acceptance.mts',
  // Profile bundle install: dependency, selection and lockfile, idempotent.
  'scripts/install-profile-bundle-test.mts',
]

let failed = 0
for (const script of scripts) {
  const run = spawnSync(process.execPath, [script], { encoding: 'utf8' })
  const ok = run.status === 0
  if (!ok) failed += 1
  const tail = (run.stdout ?? '').trim().split('\n').slice(-2).join(' | ')
  console.log((ok ? 'PASS ' : 'FAIL ') + script + '  ' + tail)
  if (!ok && run.stderr) console.error(run.stderr.trim().split('\n').slice(-5).join('\n'))
}
console.log(failed === 0 ? 'ALL CHECKS PASS' : 'FAILED: ' + failed)
if (failed > 0) process.exitCode = 1
