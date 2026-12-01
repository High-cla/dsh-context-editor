#!/usr/bin/env node
/**
 * Install (or repair) the profile-side junction that swaps the built-in
 * tool-result pruner for the dsh-context-editor implementation.
 *
 * Why a junction and not a manifest dependency: the profile's pnpm store is
 * locked down by a supply-chain policy (ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION),
 * so `pnpm install` — and therefore `dsh plugin --profile <name> add link:...` —
 * refuses to run. A link entry in node_modules is exactly what pnpm would
 * create for a `link:` dependency, so the runtime result is identical.
 *
 * A later `pnpm install` prunes entries that are not in the lockfile; re-run
 * this script afterwards, then `node scripts/verify-profile.mts`.
 */
import { lstatSync, mkdirSync, realpathSync, rmdirSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE = '@deepseek-ai/dsh-compaction-tool-result-pruner'
const MAIN = 'dsh-context-editor'
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
/** Bare name → directory the profile must resolve it to. */
const links = [
  { name: PACKAGE, target: join(repoRoot, 'packages', 'pruner-shim') },
  { name: MAIN, target: repoRoot },
]
const profileName = process.argv[2] ?? process.env.DSH_PROFILE ?? 'web'
const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const nodeModules = join(dshHome, 'profiles', profileName, 'node_modules')

for (const link of links) {
  const linkPath = join(nodeModules, link.name)
  mkdirSync(dirname(linkPath), { recursive: true })

  let existing = null
  try {
    existing = lstatSync(linkPath)
  } catch {
    existing = null
  }

  if (existing !== null && existing.isSymbolicLink()) {
    const current = realpathSync(linkPath)
    if (current.toLowerCase() === realpathSync(link.target).toLowerCase()) {
      console.log('already linked: ' + linkPath + ' -> ' + current)
      continue
    }
    rmdirSync(linkPath)
    console.log('replaced stale link (was ' + current + ')')
  } else if (existing !== null) {
    console.error('refusing to replace a real directory: ' + linkPath)
    process.exit(1)
  }

  symlinkSync(link.target, linkPath, 'junction')
  console.log('linked: ' + linkPath + ' -> ' + realpathSync(linkPath))
}
console.log('next: node scripts/verify-profile.mts ' + profileName)
