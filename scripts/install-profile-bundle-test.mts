// Cover scripts/install-profile-bundle.mts against a throwaway profile: the four
// edits it plans, idempotency, and that a dry run writes nothing.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

let failures = 0
let checks = 0
function assert(condition: boolean, label: string): void {
  checks += 1
  if (!condition) {
    failures += 1
    console.error("FAIL " + label)
  }
}

const repoRoot = dirname(fileURLToPath(new URL("../package.json", import.meta.url)))
const script = join(repoRoot, "scripts", "install-profile-bundle.mts")
const fixture = mkdtempSync(join(tmpdir(), "dsh-install-bundle-"))
const home = join(fixture, "home")
const profile = join(home, "profiles", "test")
mkdirSync(profile, { recursive: true })

const manifest = {
  name: "dsh-profile-test",
  private: true,
  dependencies: { "billion-context": "0.1.218" },
  dsh: { profile: { bundles: ["billion-context"] } },
}
writeFileSync(join(profile, "package.json"), JSON.stringify(manifest, null, 2) + "\n")

const patch = [
  "# keep me",
  "- insert:",
  "    - id: context-editor",
  "      name: dsh-context-editor",
  "      config: {}",
  "",
  "- insert:",
  "    - id: keep-me",
  "      name: another-plugin",
  "",
].join("\n")
writeFileSync(join(profile, "cordis.patch.yml"), patch)

const lock = [
  "lockfileVersion: '9.0'",
  "",
  "settings:",
  "  excludeLinksFromLockfile: false",
  "",
  "importers:",
  "",
  "  .:",
  "    dependencies:",
  "      billion-context:",
  "        specifier: 0.1.218",
  "        version: 0.1.218",
  "      dsh-context:",
  "        specifier: 0.90.0",
  "        version: 0.90.0",
  "",
  "packages: {}",
  "",
].join("\n")
writeFileSync(join(profile, "pnpm-lock.yaml"), lock)

const run = (args: string[]) => spawnSync(process.execPath, [script, "--home", home, "--profile", "test", "--target", repoRoot, ...args], { encoding: "utf8" })

const dry = run([])
assert(dry.status === 0, "dry run exits 0: " + (dry.stderr ?? "").trim())
assert((dry.stdout ?? "").includes("dry run; pass --apply to write"), "dry run says nothing was written")
const untouched = JSON.parse(readFileSync(join(profile, "package.json"), "utf8")) as { dependencies: Record<string, string> }
assert(untouched.dependencies["dsh-context-editor"] === undefined, "dry run leaves the dependency absent")
assert(readFileSync(join(profile, "cordis.patch.yml"), "utf8") === patch, "dry run leaves the patch byte-identical")

const applied = run(["--apply"])
assert(applied.status === 0, "apply exits 0: " + (applied.stderr ?? "").trim())
const written = readFileSync(join(profile, "package.json"), "utf8")
const parsed = JSON.parse(written) as { dependencies: Record<string, string>; dsh: { profile: { bundles: string[] } } }
const expected = "link:" + repoRoot.replace(/\\/g, "/")
assert(parsed.dependencies["dsh-context-editor"] === expected, "dependency recorded as " + expected)
assert(parsed.dependencies["billion-context"] === "0.1.218", "existing dependency untouched")
assert(parsed.dsh.profile.bundles.join(",") === "billion-context,dsh-context-editor", "bundle selection appended")
assert(written.endsWith("}\n"), "manifest keeps its trailing newline")

const patched = readFileSync(join(profile, "cordis.patch.yml"), "utf8")
assert(!patched.includes("name: dsh-context-editor"), "raw insert for this package removed")
assert(!patched.includes("id: context-editor"), "the removed block left no entry id behind")
assert(patched.includes("id: keep-me"), "unrelated insert block kept")
assert(patched.includes("# dsh-context-editor is installed as a profile bundle"), "a comment records why the insert is gone")

const locked = readFileSync(join(profile, "pnpm-lock.yaml"), "utf8")
const billion = locked.indexOf("      billion-context:")
const context = locked.indexOf("      dsh-context:")
const editor = locked.indexOf("      dsh-context-editor:")
assert(editor > 0, "lock entry written")
assert(billion < context && context < editor, "lock entry inserted in sorted order")
assert(locked.includes("        specifier: " + expected) && locked.includes("        version: " + expected), "lock specs mirror the manifest")
assert(locked.includes("packages: {}"), "the rest of the lockfile survives")

const before = [readFileSync(join(profile, "package.json"), "utf8"), readFileSync(join(profile, "cordis.patch.yml"), "utf8"), readFileSync(join(profile, "pnpm-lock.yaml"), "utf8")]
const again = run(["--apply"])
assert(again.status === 0, "second apply exits 0")
assert((again.stdout ?? "").includes("already installed; nothing to change"), "second apply reports no work")
const after = [readFileSync(join(profile, "package.json"), "utf8"), readFileSync(join(profile, "cordis.patch.yml"), "utf8"), readFileSync(join(profile, "pnpm-lock.yaml"), "utf8")]
assert(before.every((text, index) => text === after[index]), "second apply is byte-identical")

const broken = join(fixture, "broken")
mkdirSync(join(broken, "profiles", "test"), { recursive: true })
writeFileSync(join(broken, "profiles", "test", "package.json"), "{}\n")
const missing = spawnSync(process.execPath, [script, "--home", broken, "--profile", "test", "--target", repoRoot], { encoding: "utf8" })
assert(missing.status === 1, "a profile without cordis.patch.yml or a lockfile is refused")
assert((missing.stderr ?? "").includes("install-profile-bundle:"), "the refusal names the script")

rmSync(fixture, { recursive: true, force: true })
if (failures > 0) {
  console.error("FAILED: " + failures + " of " + checks)
  process.exitCode = 1
} else {
  console.log("PASS install-profile-bundle: " + checks + " assertions")
}
