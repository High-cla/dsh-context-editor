// M7 provider status: read Billion Context's own context figures, split from the DSH surface estimate.
import { formatProviderLine, formatProviderReading, readProviderContext } from '../src/provider-status.ts'
import { createPruneCommand, formatPlan } from '../src/prune-command.ts'
import type { PruneCommandDeps } from '../src/prune-command.ts'

let failures = 0
function check(label: string, ok: boolean, detail = ''): void {
  const suffix = detail === '' ? '' : '  ' + detail
  if (ok) console.log('ok   ' + label + suffix)
  else {
    failures += 1
    console.log('FAIL ' + label + suffix)
  }
}

type FetchArgs = { url: string; status: number; body?: unknown }

function fakeFetch(plan: FetchArgs[]): { calls: string[]; impl: typeof fetch } {
  const calls: string[] = []
  const impl = (async (input: unknown) => {
    const url = String(input)
    calls.push(url)
    const match = plan.find((entry) => url.startsWith(entry.url))
    if (match === undefined) return new Response('{"error":"not found"}', { status: 404 })
    const body = match.body === undefined ? '{}' : JSON.stringify(match.body)
    return new Response(body, { status: match.status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { calls, impl }
}

const BILI_STATUS = 'http://127.0.0.1:8787/__bili/status'

// --- happy path: provider reports its own figures -------------------------
{
  const { impl, calls } = fakeFetch([
    { url: BILI_STATUS, status: 200, body: { context: { totalTokens: 12345, compactedTokens: 4321 }, compress: { savedTokens: 500 } } },
  ])
  const reading = await readProviderContext({ fetchImpl: impl, env: {}, endpoints: [BILI_STATUS] })
  check('provider reading is attributed to billion-context', reading.kind === 'billion-context')
  check('provider numeric fields are collected', reading.kind === 'billion-context' && reading.fields['context.totalTokens'] === 12345)
  check('provider fields are flattened with their path', reading.kind === 'billion-context' && reading.fields['compress.savedTokens'] === 500)
  const line = formatProviderLine(reading)
  check('provider line is one line and names the source', !line.includes('\n') && line.includes('billion-context'), line)
  check('provider line shows a humanised figure', line.includes('12,345'), line)
  const report = formatProviderReading(reading)
  check('provider report lists every field', report.includes('context.totalTokens') && report.includes('compress.savedTokens'))
  check('provider probe hit the configured endpoint once', calls.length === 1 && calls[0] === BILI_STATUS, String(calls.length))
}

// --- every endpoint missing: unknown, not a guess --------------------------
{
  const { impl, calls } = fakeFetch([])
  const reading = await readProviderContext({ fetchImpl: impl, env: {}, endpoints: [BILI_STATUS, 'http://127.0.0.1:8788/__bili/status'] })
  check('missing provider stays unknown', reading.kind === 'unknown')
  check('unknown explains that every endpoint failed', reading.kind === 'unknown' && reading.reason.includes('no /__bili endpoint answered'))
  check('unknown lists what was tried', reading.kind === 'unknown' && reading.tried.length === 2)
  check('both endpoints were probed', calls.length === 2)
  const line = formatProviderLine(reading)
  check('unknown line says unknown', line.startsWith('provider: unknown'), line)
}

// --- transport failure is unknown, never a throw --------------------------
{
  const throwing = (async () => {
    throw new Error('connect ECONNREFUSED 127.0.0.1:8787')
  }) as unknown as typeof fetch
  const reading = await readProviderContext({ fetchImpl: throwing, env: {}, endpoints: [BILI_STATUS] })
  check('fetch failure becomes unknown', reading.kind === 'unknown')
  check('fetch failure keeps the transport message', reading.kind === 'unknown' && reading.reason.includes('ECONNREFUSED'))
}

// --- an endpoint that answers without figures is still unknown -----------
{
  const { impl } = fakeFetch([{ url: BILI_STATUS, status: 200, body: { ok: true, sessions: 3 } }])
  const reading = await readProviderContext({ fetchImpl: impl, env: {}, endpoints: [BILI_STATUS] })
  check('answered-without-figures is unknown', reading.kind === 'unknown')
  check('answered-without-figures names the endpoint', reading.kind === 'unknown' && reading.reason.includes('no context figures'))
}

// --- endpoint discovery: explicit config, then env, then defaults ----------
{
  const { impl, calls } = fakeFetch([{ url: 'http://127.0.0.1:9001/__bili/status', status: 200, body: { totalTokens: 7 } }])
  const reading = await readProviderContext({
    fetchImpl: impl,
    env: { BILLION_CONTEXT_STATUS_URL: 'http://127.0.0.1:9999/__bili/status' },
    endpoints: ['http://127.0.0.1:9001/__bili/status'],
  })
  check('explicit endpoints win over env', reading.kind === 'billion-context' && calls[0] === 'http://127.0.0.1:9001/__bili/status')
}
{
  const { impl, calls } = fakeFetch([{ url: 'http://127.0.0.1:9999/__bili/status', status: 200, body: { totalTokens: 7 } }])
  const reading = await readProviderContext({ fetchImpl: impl, env: { BILLION_CONTEXT_STATUS_URL: 'http://127.0.0.1:9999/__bili/status' } })
  check('env status url beats the defaults', reading.kind === 'billion-context' && calls[0] === 'http://127.0.0.1:9999/__bili/status')
}
{
  const { impl, calls } = fakeFetch([{ url: 'http://127.0.0.1:9300/__bili/status', status: 200, body: { totalTokens: 7 } }])
  const reading = await readProviderContext({ fetchImpl: impl, env: { BILLION_CONTEXT_PROXY: 'http://127.0.0.1:9300' } })
  check('proxy base is expanded with the status path', reading.kind === 'billion-context' && calls[0] === 'http://127.0.0.1:9300/__bili/status')
}

// --- the plan header carries the provider line separately ----------------
{
  const plan = {
    revision: 'abc123',
    surfaceChars: 1000,
    boundarySeq: 10,
    boundaryUnknown: false,
    candidates: [],
    eligibleCount: 0,
    eligibleChars: 0,
    eligibleTokens: 0,
  } as never
  const text = formatPlan(plan, { providerLine: 'provider: unknown — no data' })
  const lines = text.split('\n')
  check('surface and provider are separate lines', lines[0].startsWith('surface:') && lines[1].startsWith('provider:'), lines.slice(0, 2).join(' | '))
}

// --- the command exposes the provider verb without a pruner --------------
{
  const deps: PruneCommandDeps = {
    resolvePruner: () => undefined,
    resolveProvider: async () => ({ kind: 'unknown', reason: 'no /__bili endpoint answered (test)', tried: [BILI_STATUS] }),
  }
  const command = createPruneCommand(deps)
  const result = await command.handler({ rawInput: 'provider', agent: { session: {} } } as never)
  check('provider verb answers without a pruner', result.kind === 'success' && result.text.includes('provider: unknown'), result.text)
  const help = await command.handler({ rawInput: 'nonsense', agent: { session: {} } } as never)
  check('unknown verb lists provider in the help text', help.kind === 'error' && help.text.includes('provider'))
}

if (failures > 0) {
  console.log('M7 FAILED: ' + failures)
  process.exitCode = 1
} else {
  console.log('M7 ALL PASS')
}
