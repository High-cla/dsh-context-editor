// M6 outline: ast-grep declaration extraction rendered as a symbol list.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatOutline, guessLanguage, normalizeLanguage, outlineRule, runOutline } from '../src/outline.ts'
import { sessionCwd } from '../src/session-view.ts'

let failures = 0
function check(label: string, ok: boolean, detail = ''): void {
  const suffix = detail === '' ? '' : '  ' + detail
  if (ok) console.log('ok   ' + label + suffix)
  else {
    failures += 1
    console.log('FAIL ' + label + suffix)
  }
}

check('language guessed from extension', guessLanguage('src/a.ts') === 'TypeScript' && guessLanguage('b.py') === 'Python')
check('shorthand languages normalize', normalizeLanguage('ts') === 'TypeScript' && normalizeLanguage('JS') === 'JavaScript' && normalizeLanguage('tsx') === 'Tsx')
check('unknown language passes through', normalizeLanguage('Python') === 'Python')
check('rule carries every pattern', outlineRule('TypeScript').includes('any:') && outlineRule('TypeScript').includes('class $NAME'))

const dir = mkdtempSync(join(tmpdir(), 'ce-outline-test-'))
try {
  const file = join(dir, 'sample.ts')
  writeFileSync(
    file,
    [
      'export interface Shape {',
      '  area(): number',
      '}',
      '',
      'export class Circle {',
      '  area(): number {',
      '    return 1',
      '  }',
      '}',
      '',
      'export function makeCircle(r: number): Circle {',
      '  return new Circle()',
      '}',
      '',
      'const helper = (x: number) => {',
      '  return x + 1',
      '}',
      '',
      'type Pair = string',
      '',
    ].join('\n'),
  )

  const result = await runOutline(file, { lang: 'TypeScript' })
  if (!('symbols' in result)) {
    check('outline runs ast-grep', false, result.message)
  } else {
    const names = result.symbols.map((symbol) => symbol.name)
    check('outline finds the interface', names.includes('Shape'), names.join(','))
    check('outline finds the class', names.includes('Circle'))
    check('outline finds the function', names.includes('makeCircle'))
    check('outline finds the arrow const', names.includes('helper'))
    check('outline finds the type alias', names.includes('Pair'))
    check('outline reports 1-based lines', result.symbols.every((symbol) => symbol.line >= 1))
    const fn = result.symbols.find((symbol) => symbol.name === 'makeCircle')
    check('outline pins the declaration line', fn?.line === 11, String(fn?.line))
    check('signature stays on one line', result.symbols.every((symbol) => !symbol.signature.includes('\n')))
    const shorthand = await runOutline(file, { lang: 'ts' })
    check('--lang ts works', 'symbols' in shorthand && shorthand.symbols.length > 0 && shorthand.lang === 'TypeScript')
    const limited = await runOutline(file, { lang: 'TypeScript', limit: 2 })
    check('limit truncates the list', 'symbols' in limited && limited.symbols.length === 2 && limited.truncated)
    check('report names the target', formatOutline(result).includes('outline:') && formatOutline(result).includes('sample.ts'))
  }

  const missing = await runOutline(join(dir, 'nope.ts'), { lang: 'TypeScript' })
  check('missing path is reported as target-missing', 'kind' in missing && missing.kind === 'target-missing', 'kind' in missing ? missing.message : '')
  check('missing path message shows the absolute path', 'kind' in missing && missing.message.includes('nope.ts'), 'kind' in missing ? missing.message : '')
  const relative = await runOutline('src', { lang: 'ts' })
  check('relative target resolves to an absolute path', 'symbols' in relative && relative.symbols.length > 0 && relative.target.startsWith(process.cwd()), 'symbols' in relative ? relative.target : relative.message)
  const viaBase = await runOutline('src', { lang: 'ts', baseDir: process.cwd() })
  check('baseDir resolves a relative target', 'symbols' in viaBase && viaBase.symbols.length > 0, 'symbols' in viaBase ? viaBase.target : viaBase.message)
  const wrongBase = await runOutline('sample.ts', { lang: 'ts', baseDir: join(dir, 'nowhere') })
  check('a miss names the resolution base', 'kind' in wrongBase && wrongBase.kind === 'target-missing' && wrongBase.message.includes('nowhere'), 'kind' in wrongBase ? wrongBase.message : '')
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// Directory mode: a whole tree scans through the same rule.
const tree = await runOutline('src', { lang: 'TypeScript', limit: 8 })
if (!('symbols' in tree)) {
  check('outline scans a directory', false, tree.message)
} else {
  check('outline scans a directory', tree.symbols.length === 8, String(tree.symbols.length))
  check('directory entries carry ts files', tree.symbols.every((symbol) => symbol.file.endsWith('.ts')), tree.symbols[0]?.file)
  check('directory scan is limited', tree.truncated && tree.matched > tree.symbols.length, String(tree.matched))
  const unsupported = await runOutline('src', { lang: 'Python' })
  check('unsupported language is a value, not a throw', 'kind' in unsupported && unsupported.kind === 'unsupported-language')
}

check('sessionCwd reads the header', sessionCwd({ header: { cwd: dir } }) === dir)
check('sessionCwd ignores a relative cwd', sessionCwd({ header: { cwd: 'relative/dir' } }) === undefined)
check('sessionCwd tolerates a missing header', sessionCwd({}) === undefined)

console.log(failures === 0 ? 'M6 ALL PASS' : 'M6 FAILED: ' + failures)
if (failures > 0) process.exitCode = 1
