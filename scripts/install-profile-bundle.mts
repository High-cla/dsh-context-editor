#!/usr/bin/env node
// Install this checkout into a DSH profile as a bundle, so the Web Plugins page
// lists it and can switch it on or off like any other bundle.
//
//   node scripts/install-profile-bundle.mts [--profile web] [--home <dsh home>]
//                                          [--target <package dir>] [--apply]
//
// Three profile files carry one fact each: the dependency (package.json), the
// selection (dsh.profile.bundles) and the lockfile entry (pnpm-lock.yaml). A raw
// insert block for the same entry ids is removed, because the bundle patch already
// inserts them and a duplicate id would collide. Idempotent: a second run reports
// `already installed` and writes nothing. Without --apply nothing is written.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function option(name: string, fallback: string): string {
  const index = process.argv.indexOf('--' + name)
  if (index === -1) return fallback
  const value = process.argv[index + 1]
  return value === undefined || value.startsWith("--") ? fallback : value
}

function flag(name: string): boolean {
  return process.argv.includes('--' + name)
}

function fail(message: string): never {
  console.error('install-profile-bundle: ' + message)
  process.exit(1)
}

/** Insert one record entry in sorted position without disturbing the others. */
function withEntry<T>(record: Record<string, T>, key: string, value: T): Record<string, T> {
  const next: Record<string, T> = {}
  let placed = false
  for (const [name, current] of Object.entries(record)) {
    if (name === key) continue
    if (!placed && name > key) {
      next[key] = value
      placed = true
    }
    next[name] = current
  }
  if (!placed) next[key] = value
  return next
}

/** Entry ids a bundle patch inserts, used only for reporting. */
function insertIds(patchText: string): string[] {
  const ids: string[] = []
  let inInsert = false
  for (const line of patchText.split("\n")) {
    if (/^-\s*insert:\s*$/.test(line)) { inInsert = true; continue }
    if (/^-\s/.test(line)) { inInsert = false; continue }
    const match = inInsert ? /^\s*-\s*id:\s*(\S+)\s*$/.exec(line) : null
    if (match) ids.push(match[1] as string)
  }
  return ids
}

/** Drop raw insert blocks that mount this package, leaving a comment in place. */
function stripInsertBlocks(text: string, packageName: string, note: string[]): { text: string; removed: number } {
  const lines = text.split("\n")
  const out: string[] = []
  let removed = 0
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string
    if (!/^-\s*insert:\s*$/.test(line)) { out.push(line); continue }
    let end = index + 1
    while (end < lines.length && !/^-\s/.test(lines[end] as string)) end += 1
    const block = lines.slice(index, end)
    const mounts = block.some((row) => {
      const match = /^\s*name:\s*(\S+)\s*$/.exec(row)
      return match !== null && match[1] === packageName
    })
    if (!mounts) { out.push(line); continue }
    out.push(...note)
    removed += 1
    index = end - 1
  }
  return { text: out.join("\n"), removed }
}

/** Index of the line holding the profile importer dependency block. */
function importerDependencies(lines: string[]): number {
  const importers = lines.indexOf('importers:')
  if (importers === -1) return -1
  let dot = importers + 1
  while (dot < lines.length && !/^\s*\.:\s*$/.test(lines[dot] as string)) dot += 1
  if (dot === lines.length) return -1
  let cursor = dot + 1
  while (cursor < lines.length) {
    const line = lines[cursor] as string
    if (/^(?: {2}\S|\S)/.test(line)) return -1
    if (/^ {4}dependencies:\s*$/.test(line)) return cursor
    cursor += 1
  }
  return -1
}

/** Record the link dependency in pnpm-lock.yaml, keeping the block sorted. */
function withLockEntry(text: string, packageName: string, specifier: string): { text: string; added: boolean } {
  const lines = text.split("\n")
  const head = importerDependencies(lines)
  if (head === -1) fail('pnpm-lock.yaml has no importers.".".dependencies block')
  const entries: { name: string; start: number; end: number }[] = []
  let cursor = head + 1
  while (cursor < lines.length) {
    const match = /^ {6}(\S.*):\s*$/.exec(lines[cursor] as string)
    if (!match) break
    const start = cursor
    cursor += 1
    while (cursor < lines.length && /^ {8}\S/.test(lines[cursor] as string)) cursor += 1
    entries.push({ name: match[1] as string, start, end: cursor })
  }
  if (entries.some((entry) => entry.name === packageName)) return { text, added: false }
  const block = [
    '      ' + packageName + ':',
    '        specifier: ' + specifier,
    '        version: ' + specifier,
  ]
  const later = entries.find((entry) => entry.name > packageName)
  const at = later === undefined ? cursor : later.start
  lines.splice(at, 0, ...block)
  return { text: lines.join("\n"), added: true }
}

const repoRoot = dirname(fileURLToPath(new URL("../package.json", import.meta.url)))
const targetDir = resolve(option('target', repoRoot))
const home = resolve(option('home', process.env.DSH_HOME ?? join(homedir(), '.dsh')))
const profileName = option('profile', 'web')
const profileDir = join(home, 'profiles', profileName)
const apply = flag("apply")

if (!existsSync(join(profileDir, "package.json"))) fail("no profile at " + profileDir)

const target = JSON.parse(readFileSync(join(targetDir, "package.json"), "utf8")) as {
  name?: unknown; version?: unknown; dsh?: { bundle?: { patch?: unknown } }
}
const packageName = typeof target.name === "string" ? target.name : ""
if (packageName === "") fail("target package.json has no name: " + targetDir)
const patchFile = target.dsh?.bundle?.patch
if (typeof patchFile !== 'string') fail(packageName + ' is not a bundle: package.json needs dsh.bundle.patch')
const patchName = basename(patchFile)
const ids = insertIds(readFileSync(join(targetDir, patchFile), "utf8"))
const specifier = 'link:' + targetDir.replace(/\\/g, '/')

const manifestPath = join(profileDir, "package.json")
const manifestText = readFileSync(manifestPath, "utf8")
const manifest = JSON.parse(manifestText) as {
  dependencies?: Record<string, string>
  dsh?: { profile?: { bundles?: string[] } }
}
const dependencies = manifest.dependencies ?? {}
const wanted = withEntry(dependencies, packageName, specifier)
const dependencyChanged = dependencies[packageName] !== specifier
const bundles = manifest.dsh?.profile?.bundles ?? []
const selected = bundles.includes(packageName)
const nextBundles = selected ? bundles : [...bundles, packageName]
const manifestNext = (() => {
  if (!dependencyChanged && selected) return manifestText
  manifest.dependencies = wanted
  manifest.dsh = { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles: nextBundles } }
  return JSON.stringify(manifest, null, 2) + "\n"
})()

const patchPath = join(profileDir, "cordis.patch.yml")
if (!existsSync(patchPath)) fail("no cordis.patch.yml at " + patchPath)
const patchText = readFileSync(patchPath, "utf8")
const note = [
  '# ' + packageName + ' is installed as a profile bundle (dependency + dsh.profile.bundles);',
  '# its ' + patchName + ' inserts the entry, so no raw insert belongs here.',
]
const stripped = stripInsertBlocks(patchText, packageName, note)

const lockPath = join(profileDir, "pnpm-lock.yaml")
if (!existsSync(lockPath)) fail("no pnpm-lock.yaml at " + lockPath)
const lockText = readFileSync(lockPath, "utf8")
const locked = withLockEntry(lockText, packageName, specifier)

const changes: string[] = []
if (dependencyChanged) changes.push("package.json: dependency " + packageName + " = " + specifier)
if (!selected) changes.push("package.json: dsh.profile.bundles += " + packageName)
if (stripped.removed > 0) changes.push("cordis.patch.yml: removed " + stripped.removed + " raw insert block(s)")
if (locked.added) changes.push("pnpm-lock.yaml: added " + packageName + " = " + specifier)

console.log("profile: " + profileDir)
console.log("package: " + packageName + "@" + String(target.version ?? "?") + " -> " + targetDir)
console.log("entries: " + (ids.length === 0 ? "(none)" : ids.join(", ")))
if (changes.length === 0) {
  console.log("already installed; nothing to change")
  process.exit(0)
}
console.log("plan:")
for (const change of changes) console.log("  " + change)
if (!apply) {
  console.log("dry run; pass --apply to write")
  process.exit(0)
}

const stamp = new Date().toISOString().slice(0, 10)
const backupDir = join(home, 'backup-' + stamp + '-install-bundle')
mkdirSync(backupDir, { recursive: true })
const writes: [string, string, string][] = [
  [manifestPath, manifestText, manifestNext],
  [patchPath, patchText, stripped.text],
  [lockPath, lockText, locked.text],
]
for (const [path, before, after] of writes) {
  if (before === after) continue
  copyFileSync(path, join(backupDir, basename(path)))
  writeFileSync(path, after)
}
console.log("wrote profile files; backups in " + backupDir)
console.log("next: refresh the Web GUI Plugins page, or restart `dsh web --profile " + profileName + "` when the row stays missing")
