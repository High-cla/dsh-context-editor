#!/usr/bin/env node
// Link the host packages this plugin imports at runtime into ./node_modules.
//
// A locally linked plugin is resolved to this checkout's real path, so it does not
// inherit the profile's node_modules and cannot see the host's own dependencies.
// Peer packages therefore need a local link; run this once per checkout.
import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Peer packages imported at runtime (type-only imports need no link). */
const PACKAGES = ['schemastery']

const hostRoot = process.env.DSH_HOST_PACKAGES
  ?? 'C:/Users/11/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'
const repoRoot = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))
const scopeDir = join(repoRoot, 'node_modules', '@deepseek-ai')
mkdirSync(scopeDir, { recursive: true })

let failed = 0
for (const pkg of PACKAGES) {
  const source = join(hostRoot, pkg)
  const link = join(scopeDir, pkg)
  if (!existsSync(source)) {
    console.error('missing host package: ' + source)
    failed += 1
    continue
  }
  rmSync(link, { recursive: true, force: true })
  symlinkSync(source, link, 'junction')
  console.log('linked ' + link + ' -> ' + source)
}
if (failed > 0) process.exitCode = 1
