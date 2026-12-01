// Run every executable check in this repository and report a single exit code.
import { spawnSync } from 'node:child_process'

const scripts = [
  'scripts/m1-smoke.mts',
  'scripts/m2-admission-test.mts',
  'scripts/m3-replace-probe.mts',
  'scripts/m3-pruner-test.mts',
  'scripts/m5-prune-command-test.mts',
  'scripts/m6-outline-test.mts',
  'scripts/m7-provider-status-test.mts',
  'scripts/wiring-test.mts',
  'scripts/manual-prune-ui-test.mts',
  'scripts/manual-truncate-test.mts',
  'scripts/turn-cut-safety-test.mts',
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
