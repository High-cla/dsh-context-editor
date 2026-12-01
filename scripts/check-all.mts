// Run every executable check in this repository and report a single exit code.
import { spawnSync } from 'node:child_process'

const scripts = [
  // Writer contract: in-place suffix replacement, idempotence, boundary refusal.
  'scripts/cut-writer-test.mts',
  // Safety contract: lineage/size/time limits, atomic idle gate, command refusals.
  'scripts/turn-cut-safety-test.mts',
  // Persisted format: the written log must reload through the installed validator.
  'scripts/session-format-legality-test.mts',
  // Real Session surface: replacement semantics against the vendored session code.
  'scripts/session-replace-probe.mts',
  // Real loader: bare-name import from a profile root, activation, late services.
  'scripts/wiring-test.mts',
  // P2: Billion Context / spine probes and their fail-closed verdicts.
  'scripts/p2-adapters-test.mts',
  // P3: retained-prefix cost model, scheduling and reconciliation.
  'scripts/p3-cache-test.mts',
  // P4: audit receipt, deferral and cross-plugin refusals through the command.
  'scripts/p4-audit-test.mts',
  // P4: release matrix and profile wiring, read-only.
  'scripts/release-acceptance.mts',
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
