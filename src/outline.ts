/**
 * Structural outline for large sources: a symbol list instead of raw text.
 *
 * A big file rarely needs to enter the context whole — what the reader needs is
 * "what is in here and where". ast-grep already knows the syntax tree, so the
 * outline is a declaration match rendered as `file:line  signature`. This runs
 * on demand from a slash command (never inside the tool pipeline, which must
 * stay pure and synchronous).
 */
import { spawn } from 'node:child_process'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

/** One declaration found by the outline scan. */
export interface OutlineSymbol {
  readonly file: string
  /** 1-based line of the declaration. */
  readonly line: number
  readonly name: string
  readonly signature: string
}

/** A successful outline scan. */
export interface OutlineResult {
  readonly target: string
  readonly lang: string
  readonly symbols: readonly OutlineSymbol[]
  /** Declaration matches before de-duplication and limiting. */
  readonly matched: number
  readonly truncated: boolean
}

/** A failed outline scan. */
export interface OutlineFailure {
  readonly kind: 'sg-failed' | 'output-unreadable' | 'unsupported-language' | 'target-missing'
  readonly message: string
}

/** Options for {@link runOutline}. */
export interface OutlineOptions {
  /** ast-grep language id; guessed from the extension when omitted. */
  readonly lang?: string
  /** Cap on returned symbols. */
  readonly limit?: number
  /**
   * Directory a relative `target` resolves against; defaults to `process.cwd()`.
   * A command handler passes the *session's* working directory: the host process
   * cwd is wherever the daemon was launched, which is rarely where the user is.
   */
  readonly baseDir?: string
  /** ast-grep executable name or absolute path; defaults to `ast-grep` then `sg`. */
  readonly binary?: string
}

/** Candidate executables, most current first: `sg` prints a deprecation banner. */
const BINARIES = ['ast-grep', 'sg']

/** Quote one argument for the Windows shell, where spawn does not quote for us. */
function quoteArg(argument: string): string {
  return /[\s"]/.test(argument) ? '"' + argument.replace(/"/g, '\\"') + '"' : argument
}

/**
 * Declaration patterns, grouped by the languages they actually parse in.
 *
 * A pattern is parsed with the rule's own language grammar, so one shared list
 * fails outright: a Python `def` pattern makes the whole TypeScript rule
 * unparseable ("Cannot parse rule"). Languages without a validated set are
 * refused instead of half-supported.
 */
const TS_LIKE_PATTERNS = [
  'function $NAME($$$A) { $$$B }',
  'function $NAME($$$A): $R { $$$B }',
  'async function $NAME($$$A) { $$$B }',
  'async function $NAME($$$A): $R { $$$B }',
  'class $NAME { $$$B }',
  'class $NAME extends $BASE { $$$B }',
  'interface $NAME { $$$B }',
  'const $NAME = ($$$A) => { $$$B }',
  'const $NAME = async ($$$A) => { $$$B }',
  'type $NAME = $RHS',
]

/** Languages with a validated pattern set. */
export const SUPPORTED_LANGUAGES = ['TypeScript', 'Tsx', 'JavaScript', 'Jsx'] as const

/** Shorthand -> canonical ast-grep language id. */
const LANGUAGE_ALIASES: Record<string, string> = {
  ts: 'TypeScript',
  typescript: 'TypeScript',
  mts: 'TypeScript',
  cts: 'TypeScript',
  tsx: 'Tsx',
  js: 'JavaScript',
  javascript: 'JavaScript',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  jsx: 'Jsx',
}

/**
 * Accept the shorthand people actually type (`--lang ts`) as well as the
 * canonical ast-grep id. Unknown values pass through unchanged so the caller
 * reports them instead of silently picking a language.
 */
export function normalizeLanguage(value: string): string {
  const trimmed = value.trim()
  return LANGUAGE_ALIASES[trimmed.toLowerCase()] ?? trimmed
}

/** Build the ast-grep rule that matches declarations in `lang`. */
export function outlineRule(lang: string): string {
  if (!(SUPPORTED_LANGUAGES as readonly string[]).includes(lang)) {
    throw new RangeError('outline supports ' + SUPPORTED_LANGUAGES.join('/') + ', not ' + lang)
  }
  const rules = TS_LIKE_PATTERNS.map((pattern) => "    - pattern: '" + pattern + "'").join('\n')
  return ['id: context-editor-outline', 'language: ' + lang, 'rule:', '  any:', rules].join('\n') + '\n'
}

/** Guess an ast-grep language id from a file extension. */
export function guessLanguage(target: string): string {
  const extension = target.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? ''
  const table: Record<string, string> = {
    ts: 'TypeScript',
    mts: 'TypeScript',
    cts: 'TypeScript',
    tsx: 'Tsx',
    js: 'JavaScript',
    mjs: 'JavaScript',
    cjs: 'JavaScript',
    jsx: 'JavaScript',
    py: 'Python',
    go: 'Go',
    rs: 'Rust',
    java: 'Java',
    c: 'C',
    h: 'C',
    cpp: 'Cpp',
    hpp: 'Cpp',
  }
  return table[extension] ?? 'TypeScript'
}

/** First line of a match, whitespace-collapsed and length-capped. */
function signatureOf(text: string): string {
  const firstLine = text.split('\n')[0] ?? ''
  const collapsed = firstLine.replace(/\s+/g, ' ').trim()
  return collapsed.length > 140 ? collapsed.slice(0, 139) + '…' : collapsed
}

/** Parse ast-grep stdout, accepting both a JSON array and JSONL. */
function parseMatches(stdout: string): unknown[] {
  const text = stdout.trim()
  if (text === '') return []
  if (text.startsWith('[')) return JSON.parse(text) as unknown[]
  const rows: unknown[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    rows.push(JSON.parse(trimmed))
  }
  return rows
}

/**
 * Scan `target` for declarations and return a compact outline.
 * Runs ast-grep as a child process; safe to call from a command handler.
 */
export async function runOutline(target: string, options: OutlineOptions = {}): Promise<OutlineResult | OutlineFailure> {
  const lang = options.lang === undefined ? guessLanguage(target) : normalizeLanguage(options.lang)
  if (!(SUPPORTED_LANGUAGES as readonly string[]).includes(lang)) {
    return {
      kind: 'unsupported-language',
      message:
        'outline supports TypeScript/Tsx/JavaScript for now; got "' + lang + '". ' +
        'Accepted --lang values: ts, tsx, js, jsx (or the full language id).',
    }
  }
  // A relative target resolves against `baseDir` — the session's working
  // directory when the caller knows it, since the host process cwd is wherever
  // the daemon was launched. Resolve once and name the absolute path in every
  // message, so a miss reads as a wrong path instead of "no declarations".
  const baseDir = options.baseDir === undefined || !isAbsolute(options.baseDir) ? process.cwd() : options.baseDir
  const absolute = resolve(baseDir, target)
  try {
    await stat(absolute)
  } catch {
    return {
      kind: 'target-missing',
      message: 'no such path: ' + absolute + ' (resolved against ' + baseDir + '; pass an absolute path or a path relative to that directory)',
    }
  }
  const directory = await mkdtemp(join(tmpdir(), 'context-editor-outline-'))
  const rulePath = join(directory, 'outline.yml')
  try {
    await writeFile(rulePath, outlineRule(lang), 'utf8')
    const useShell = process.platform === 'win32'
    const argv = ['scan', '--rule', rulePath, '--json', absolute]
    const runOnce = async (binary: string): Promise<{ code: number | null; stdout: string; stderr: string; error?: string }> =>
      new Promise((resolve) => {
      const child = spawn(binary, useShell ? argv.map(quoteArg) : argv, {
        shell: useShell,
        windowsHide: true,
        timeout: 20_000,
      })
      let stdout = ''
      let stderr = ''
      child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
      child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
      child.on('error', (error: Error) => resolve({ code: null, stdout, stderr, error: error.message }))
      child.on('close', (code) => resolve({ code, stdout, stderr }))
    })

    const candidates = options.binary === undefined ? BINARIES : [options.binary]
    const failures: string[] = []
    let outcome: { code: number | null; stdout: string; stderr: string; error?: string } | undefined
    for (const binary of candidates) {
      const attempt = await runOnce(binary)
      // Exit 1 is "no matches", so only 0 and 1 are usable results.
      if (attempt.error === undefined && (attempt.code === 0 || attempt.code === 1)) {
        outcome = attempt
        break
      }
      const firstLine = attempt.stderr.trim().split('\n').find((line) => line.trim() !== '') ?? ''
      failures.push(binary + ': ' + (attempt.error ?? 'exit ' + String(attempt.code) + (firstLine === '' ? '' : ' — ' + firstLine)))
    }
    if (outcome === undefined) return { kind: 'sg-failed', message: 'no usable ast-grep (' + failures.join('; ') + ')' }
    // Exit 1 is "no matches", not a failure.
    if (outcome.code !== 0 && outcome.code !== 1) {
      return { kind: 'sg-failed', message: 'ast-grep exited ' + String(outcome.code) + ': ' + outcome.stderr.trim().split('\n').slice(0, 3).join(' | ') }
    }
    let rows: unknown[]
    try {
      rows = parseMatches(outcome.stdout)
    } catch (error) {
      return { kind: 'output-unreadable', message: 'cannot read ast-grep output: ' + (error instanceof Error ? error.message : String(error)) }
    }

    const seen = new Set<string>()
    const symbols: OutlineSymbol[] = []
    for (const row of rows) {
      const entry = row as {
        file?: string
        text?: string
        lines?: string
        range?: { start?: { line?: number } }
        metaVariables?: { single?: Record<string, { text?: string }> }
      }
      const line = (entry.range?.start?.line ?? -1) + 1
      if (line <= 0) continue
      const name = entry.metaVariables?.single?.NAME?.text ?? ''
      const key = (entry.file ?? target) + ':' + String(line)
      if (seen.has(key)) continue
      seen.add(key)
      symbols.push({
        file: entry.file ?? absolute,
        line,
        name,
        signature: signatureOf(entry.lines ?? entry.text ?? name),
      })
    }
    symbols.sort((left, right) => (left.file === right.file ? left.line - right.line : left.file < right.file ? -1 : 1))
    const limit = options.limit !== undefined && options.limit > 0 ? options.limit : symbols.length
    return {
      target: absolute,
      lang,
      symbols: symbols.slice(0, limit),
      matched: symbols.length,
      truncated: limit < symbols.length,
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

/** Render an outline as report text. */
export function formatOutline(result: OutlineResult): string {
  const lines = [
    'outline: ' + result.symbols.length + ' of ' + result.matched + ' declaration(s) · ' + result.target + ' · lang ' + result.lang +
      (result.truncated ? ' (limited)' : ''),
  ]
  for (const symbol of result.symbols) lines.push('  ' + symbol.file + ':' + symbol.line + '  ' + symbol.signature)
  if (result.symbols.length === 0) {
    lines.push('  … no declarations matched: try --lang js|ts|tsx|py|go|rs, or a narrower path')
  }
  return lines.join('\n')
}
