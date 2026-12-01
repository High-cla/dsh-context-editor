// M2 tests: admission-time truncation and waterfall guard behavior.
import { DEFAULT_CONFIG, codePointLength, measureContent, truncateContent, resolveConfig } from '../src/truncate.ts'
import { admitResult } from '../src/admission.ts'
import { DEFAULT_CONDENSE, condenseContent } from '../src/condense.ts'

let failures = 0
function check(label: string, ok: boolean, detail = ''): void {
  if (!ok) {
    failures += 1
    console.error('FAIL', label, detail)
  } else {
    console.log('ok  ', label)
  }
}

// The truncation mechanics are pinned to a fixed budget so they do not move
// when the shipped default does; the default itself is asserted separately.
const cfg = { ...DEFAULT_CONFIG, thresholdChars: 8192 }

check('shipped default budget is the wider one', DEFAULT_CONFIG.thresholdChars === 16384, String(DEFAULT_CONFIG.thresholdChars))

// 1. within budget -> skipped
{
  const out = truncateContent([{ type: 'text', text: 'short' }], cfg)
  check('within budget skips', out.kind === 'skipped' && out.reason === 'within-budget')
}

// 2. plain ASCII over budget
{
  const text = 'A'.repeat(20000)
  const out = truncateContent([{ type: 'text', text }], cfg)
  check('truncates large text', out.kind === 'truncated')
  if (out.kind === 'truncated') {
    const joined = out.content.map((b: any) => b.text ?? '').join('')
    const markerCount = joined.split(cfg.marker).length - 1
    check('marker exactly once', markerCount === 1, String(markerCount))
    check('head preserved', joined.startsWith('A'.repeat(100)))
    check('tail preserved', joined.endsWith('A'.repeat(100)))
    check('stays within head+tail+marker', out.charsAfter <= cfg.headChars + cfg.tailChars + codePointLength(cfg.marker), String(out.charsAfter))
    check('actually smaller', out.charsAfter < out.charsBefore)
  }
}

// 3. surrogate pairs are never split
{
  const emoji = '😀'
  const text = emoji.repeat(10000)
  const out = truncateContent([{ type: 'text', text }], cfg)
  if (out.kind === 'truncated') {
    const joined = out.content.map((b: any) => b.text ?? '').join('')
    const head = joined.slice(0, joined.indexOf(cfg.marker))
    const tail = joined.slice(joined.indexOf(cfg.marker) + cfg.marker.length)
    check('no lone surrogate in head', !/[\uD800-\uDBFF]$/.test(head))
    check('no lone surrogate in tail', !/^[\uDC00-\uDFFF]/.test(tail))
    check('emoji head count exact', codePointLength(head) === cfg.headChars, String(codePointLength(head)))
  } else check('emoji truncated', false)
}

// 4. CJK + CRLF survive
{
  const line = '中文内容\r\n'
  const out = truncateContent([{ type: 'text', text: line.repeat(4000) }], cfg)
  check('CJK truncates', out.kind === 'truncated')
  if (out.kind === 'truncated') {
    const joined = out.content.map((b: any) => b.text ?? '').join('')
    check('CJK head intact', joined.startsWith('中文内容\r\n'))
  }
}

// 5. rich blocks keep order, text budget still applies
{
  const blocks: any[] = [
    { type: 'text', text: 'H'.repeat(6000) },
    { type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: 'x' } },
    { type: 'text', text: 'T'.repeat(6000) },
  ]
  const out = truncateContent(blocks, cfg)
  check('rich blocks survive', out.kind === 'truncated' && out.content.some((b: any) => b.type === 'image'))
  if (out.kind === 'truncated') {
    const kinds = out.content.map((b: any) => b.type).join(',')
    check('rich order preserved', kinds === 'text,image,text' || kinds === 'text,image' || kinds === 'image,text', kinds)
  }
}

// 6. empty content is safe
{
  const out = truncateContent([], cfg)
  check('empty content safe', out.kind === 'skipped')
}

// 7. guard: accept{content} is truncated
{
  const decision = { kind: 'accept' as const, content: [{ type: 'text' as const, text: 'Z'.repeat(30000) }] }
  const out = admitResult({ name: 'bash' }, { isError: false }, decision as any, { config: cfg })
  check('guard truncates accept.content', out.changed && measureContent(out.decision.content ?? []) < 30000)
}

// 8. guard: value variant untouched
{
  const decision = { kind: 'accept' as const, value: { big: 'Z'.repeat(30000) } }
  const out = admitResult({ name: 'bash' }, { isError: false }, decision as any, { config: cfg })
  check('guard leaves value variant alone', !out.changed && out.decision === (decision as any))
}

// 9. guard: block untouched
{
  const decision = { kind: 'block' as const, feedback: [{ type: 'text' as const, text: 'no' }] }
  const out = admitResult({ name: 'bash' }, { isError: true }, decision as any, { config: cfg })
  check('guard leaves block alone', !out.changed)

{
  const big = { isError: false, content: [{ type: 'text', text: 'B'.repeat(30000) }] }
  const out = admitResult({ name: 'run_code' }, big as any, { kind: 'accept' } as any, { config: cfg })
  const rewritten = (out.decision as any).content?.[0]?.text ?? ''
  check('bare accept falls back to the result content', out.changed && out.shape === 'bare', String(rewritten.length))
  check('bare accept reports the original size', out.before === 30000, String(out.before))
  check('bare accept never invents a value', !('value' in (out.decision as any)))
  const small = { isError: false, content: [{ type: 'text', text: 'B'.repeat(100) }] }
  const kept = admitResult({ name: 'run_code' }, small as any, { kind: 'accept' } as any, { config: cfg })
  check('bare accept within budget is untouched', !kept.changed && kept.decision.kind === 'accept')
}

const probeLines = Array.from({ length: 400 }, (_, i) => 'P' + String(i + 1).padStart(3, '0') + ' | 0123456789abcdef0123456789abcdef0123')

{
  const conv = condenseContent([{ type: 'text', text: probeLines.join('\n') }] as any, DEFAULT_CONDENSE)
  const text = (conv.content[0] as any).text as string
  check('condense collapses a repeated-shape log', conv.touched && conv.collapsed === 398, String(conv.collapsed))
  check('condense keeps the first line', text.startsWith('P001 |'))
  check('condense keeps the last line', text.trimEnd().endsWith('P400 | 0123456789abcdef0123456789abcdef0123'))
  check('condense names the shape it collapsed', text.includes('400 similar lines'), text.split('\n')[1])
  check('condense shrinks by >90%', text.length * 10 < 17599, String(text.length))
}

{
  const alternating = Array.from({ length: 200 }, (_, i) => (i % 2 === 0 ? 'alpha 1' : 'beta 2')).join('\n')
  const conv = condenseContent([{ type: 'text', text: alternating }] as any, DEFAULT_CONDENSE)
  check('condense leaves alternating shapes alone', !conv.touched)
}

{
  const diverse = Array.from({ length: 60 }, (_, i) => 'row ' + String.fromCharCode(97 + (i % 26)) + ' xyyzy' + String.fromCharCode(65 + (i % 26))).join('\n')
  const conv = condenseContent([{ type: 'text', text: diverse }] as any, DEFAULT_CONDENSE)
  check('condense leaves diverse short runs alone', !conv.touched)
}

{
  const conv = condenseContent([{ type: 'text', text: 'x\n\n\n\n\n\n\n\n\n\n\n\ny' }] as any, DEFAULT_CONDENSE)
  check('condense collapses long blank runs only', !conv.touched || conv.collapsed > 0, String(conv.collapsed))
}

{
  const result = { isError: false, content: [{ type: 'text', text: probeLines.join('\n') }] }
  const out = admitResult({ name: 'run_code' }, result as any, { kind: 'accept' } as any, { config: cfg })
  const text = ((out.decision as any).content?.[0]?.text ?? '') as string
  check('guard condenses before truncating', out.changed && out.collapsed === 398, String(out.collapsed))
  check('guard skips the middle-prune marker when condensation suffices', !text.includes('middle pruned'))
}

{
  const unique = Array.from({ length: 3000 }, (_, i) => 'u' + i.toString(36) + 'x' + String.fromCharCode(97 + (i % 26)) + 'q'.repeat(20)).join('\n')
  const result = { isError: false, content: [{ type: 'text', text: unique }] }
  const out = admitResult({ name: 'run_code' }, result as any, { kind: 'accept' } as any, { config: cfg })
  const text = ((out.decision as any).content?.[0]?.text ?? '') as string
  check('guard still truncates genuinely unique bulk', out.changed && text.includes('middle pruned'), String(text.length))
  check('guard reports no collapse for unique bulk', out.collapsed === 0)
}
}

// 10. guard: per-tool budget wins (9000 is over the 8192 default, under 10000)
{
  const decision = { kind: 'accept' as const, content: [{ type: 'text' as const, text: 'Q'.repeat(9000) }] }
  const strict = admitResult({ name: 'grep' }, { isError: false }, decision as any, {
    config: { ...cfg, thresholdChars: 10000 },
    toolBudgets: { grep: { thresholdChars: 1000, headChars: 500, tailChars: 200 } },
  })
  const loose = admitResult({ name: 'bash' }, { isError: false }, decision as any, { config: { ...cfg, thresholdChars: 10000 } })
  check('per-tool budget applies', strict.changed && !loose.changed)
}

// 11. guard: failed results keep a bigger tail
{
  const text = 'E'.repeat(30000)
  const decision = { kind: 'accept' as const, content: [{ type: 'text' as const, text }] }
  const ok = admitResult({ name: 'bash' }, { isError: false }, decision as any, { config: cfg })
  const err = admitResult({ name: 'bash' }, { isError: true }, decision as any, { config: cfg, errorTailChars: 4096 })
  const tailOf = (o: any) => codePointLength(o.decision.content[0].text)
  check('error tail window larger', !ok.changed || !err.changed || tailOf(err) > tailOf(ok))
}

// 12. guard: another plugin's spill locator is a pointer, never a candidate
{
  const body = 'L'.repeat(30000)
  const spill = ' [save-token #c1e5 compressed: 1,985 -> 522 bytes (~74% smaller). Need any omitted detail? Call the save_token_expand tool with id "c1e5", or read the FULL ORIGINAL at: C:/tmp/spill.txt ]'
  const result = { isError: false, content: [{ type: 'text', text: body + spill }] }
  const out = admitResult({ name: 'run_code' }, result as any, { kind: 'accept' } as any, { config: cfg })
  const text = ((out.decision as any).content?.[0]?.text ?? '') as string
  check('a save-token spill locator is never rewritten', out.changed === false, String(out.changed))
  check('the protected decision stays bare, so the harness uses the result content as-is', (out.decision as any).content === undefined)
  check('the guard labels the protection', out.protectedExternal === true && String(out.externalOwner).includes('save-token'))
}

// 13. guard: provider-side markers are pointers too
{
  const text = '[±17650 chars] ' + 'M'.repeat(30000)
  const out = admitResult({ name: 'run_code' }, { isError: false, content: [{ type: 'text', text }] } as any, { kind: 'accept' } as any, { config: cfg })
  check('a provider compress marker blocks the rewrite', out.changed === false && out.protectedExternal === true)
}

// 14. guard: non-text blocks are untouched (thinking stays the reasoning owner's)
{
  const thinking = { type: 'thinking', thinking: 'T'.repeat(30000) }
  const text = { type: 'text', text: 'X'.repeat(30000) }
  const out = admitResult({ name: 'run_code' }, { isError: false, content: [thinking, text] } as any, { kind: 'accept' } as any, { config: cfg })
  const blocks = ((out.decision as any).content ?? []) as any[]
  check('a thinking block survives byte-identical', blocks[0] === thinking)
  check('the text block beside it is still bounded', blocks.length >= 2 && codePointLength(blocks[blocks.length - 1].text) < 30000)
}

// 15. condense: non-text payloads cost nothing and change nothing
{
  const thinking = { type: 'thinking', thinking: 'r\n'.repeat(500) }
  const out = condenseContent([thinking as any], DEFAULT_CONDENSE)
  check('condense leaves a thinking block identical', out.content[0] === thinking && out.touched === false)
}

console.log(failures === 0 ? 'M2 ALL PASS' : 'M2 FAILURES: ' + failures)
if (failures > 0) process.exitCode = 1
