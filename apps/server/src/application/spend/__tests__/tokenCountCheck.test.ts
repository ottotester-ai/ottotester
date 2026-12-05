/**
 * The token count check against a stand-in run record and stand-in
 * supplier answers: which calls match, differ, can't be checked or got no
 * answer, the exit code each mix gives, the cache share, and the printed
 * lines. The real lookups are tested in `callChargeIds.test.ts`; the real
 * saving of a run's calls in the materialization tests.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunMetricsCall } from '@server/db/biModels/RunMetrics.js'
import type { CallCountsAnswer } from '@server/infrastructure/llm/index.js'

const h = vi.hoisted(() => ({ record: null as unknown }))
vi.mock('@server/infrastructure/bi/index.js', () => ({
  getMetricsRepository: () => ({ findRunMetricsByRunId: async () => h.record }),
}))

const { checkRunTokenCounts } = await import('../tokenCountCheck.js')
const { callLines, summaryLines } = await import('../tokenCountCheck.js')

const at = (s: number) => new Date(Date.UTC(2026, 10, 22, 14, 0, s))
const counts = (input: number, output: number, cacheRead = 0, cacheWrite = 0, reasoning = 0) => ({ input, output, cacheRead, cacheWrite, reasoning })
const call = (over: Partial<RunMetricsCall> & { agent: string }): RunMetricsCall => ({ at: at(0), modelSpec: 'ottocloud:anthropic/claude-haiku-4.5', callId: 'c', counts: counts(100, 10), ...over })
const counted = (input: number | null, output: number | null, extra: Partial<Record<'cacheRead' | 'cacheWrite' | 'reasoning', number | null>> = {}, estimated = false, chargeCents?: number): CallCountsAnswer => ({
  state: 'counted',
  counts: { input, output, cacheRead: null, cacheWrite: null, reasoning: null, ...extra },
  estimated,
  ...(chargeCents !== undefined ? { chargeCents } : {}),
})

/** A clock and sleep that move only when the check waits. */
function clock() {
  let t = 0
  return { now: () => t, sleep: async (ms: number) => { t += ms } }
}

/** Run the check with each call's answers in order (the last repeats). */
async function check(calls: RunMetricsCall[], answers: Record<string, Array<CallCountsAnswer | undefined | Error>>) {
  h.record = { runId: 'run-1', orgId: 'org-1', calls }
  const asked: Record<string, number> = {}
  const c = clock()
  const result = await checkRunTokenCounts('run-1', {
    ...c,
    lookUp: async (_spec, ids) => {
      const key = ids.callId ?? ids.supplierCallId ?? '?'
      const list = answers[key] ?? [undefined]
      const n = asked[key] = (asked[key] ?? 0) + 1
      const a = list[Math.min(n - 1, list.length - 1)]
      if (a instanceof Error) throw a
      return a
    },
  })
  return { result, asked }
}

beforeEach(() => { h.record = null })

describe('the token count check', () => {
  it('matches a call whose totals agree, even when a breakdown and the amounts differ, and exits 0', async () => {
    const { result } = await check(
      [call({ agent: 'healer', callId: 'a', counts: counts(18204, 1122, 12960, 0), reportedCostCents: 1.22 })],
      { a: [counted(18204, 1122, { cacheRead: 12960, cacheWrite: 4812 }, false, 1.82)] },
    )
    expect(result.calls[0]!.result).toEqual({ kind: 'match' })
    expect(result.calls[0]!.breakdownDiffs).toEqual(['cacheWrite'])
    expect(result.calls[0]!.billedCents).toBe(1.82)
    expect(result.summary).toMatchObject({ match: 1, breakdownDiffs: 1 })
    expect(result.exitCode).toBe(0)
  })

  it('flags a total that differs and exits 1', async () => {
    const { result } = await check([call({ agent: 'healer', callId: 'a' })], { a: [counted(100, 12)] })
    expect(result.calls[0]!.result).toEqual({ kind: 'differs', totals: ['output'] })
    expect(result.exitCode).toBe(1)
  })

  it("can't check a call the run gave up on, and never asks about it or treats it as zero", async () => {
    const { result, asked } = await check([call({ agent: 'healer', callId: 'a', gaveUp: true, counts: undefined })], { a: [counted(100, 10)] })
    expect(result.calls[0]!.result.kind).toBe('cannot')
    expect(asked).toEqual({})
    expect(result.exitCode).toBe(2)
  })

  it("can't check a direct provider, an estimate, a missing total, not_charged, no counts, or a call with no id to ask by", async () => {
    const { result } = await check(
      ['d', 'e', 'm', 'n', 'x', 'i'].map((id) => call({ agent: 'planner', callId: id })),
      {
        d: [undefined],
        e: [counted(100, 10, {}, true)],
        m: [counted(null, 10)],
        n: [{ state: 'not_charged' }],
        x: [{ state: 'no_counts' }],
        i: [{ state: 'no_id' }],
      },
    )
    expect(result.calls.map((c) => c.result.kind)).toEqual(['cannot', 'cannot', 'cannot', 'cannot', 'cannot', 'cannot'])
    expect(result.summary).toMatchObject({ match: 0, differs: 0, cannot: 6 })
    expect(result.exitCode).toBe(2)
  })

  it("gives our own search model its own reason, never asks about it, and doesn't name OpenAI", async () => {
    const BUNDLED = 'openai:second-state/All-MiniLM-L6-v2-Embedding-GGUF:F16'
    const { result, asked } = await check(
      [
        call({ agent: 'embedding', callId: undefined, modelSpec: BUNDLED, reportedCostCents: 0 }),
        // The same name served from somewhere that charges is not ours.
        call({ agent: 'embedding', callId: 'x', modelSpec: BUNDLED, reportedCostCents: 0.01 }),
      ],
      { x: [undefined] },
    )
    expect(result.calls[0]!.result).toEqual({ kind: 'cannot', reason: 'Our own search model, run on this install: nothing is billed, so there is no bill to check against.' })
    expect(result.calls[1]!.result).toEqual({ kind: 'cannot', reason: 'OpenAI keeps no record of a past call that we can read back.' })
    expect(asked).toEqual({ x: 1 })
  })

  it('asks again while a supplier has no record yet, and takes the answer that comes', async () => {
    const { result, asked } = await check([call({ agent: 'generator', callId: 'a' })], { a: [{ state: 'pending' }, { state: 'pending' }, counted(100, 10)] })
    expect(asked.a).toBe(3)
    expect(result.calls[0]!.result).toEqual({ kind: 'match' })
  })

  it('lists a call whose lookup kept failing as no answer, with the plain reason, when the time runs out', async () => {
    const { result, asked } = await check(
      [call({ agent: 'generator', callId: 'a' }), call({ agent: 'generator', callId: 'b' })],
      { a: [new Error('OttoCloud answered 401 when asked what it counted for a call.')], b: [counted(100, 10)] },
    )
    expect(result.calls[0]!.result).toEqual({ kind: 'no_answer', reason: 'OttoCloud answered 401 when asked what it counted for a call.' })
    expect(asked.a).toBeGreaterThan(1)
    expect(result.summary).toMatchObject({ match: 1, noAnswer: 1 })
    // A failed lookup is never a pass on its own, but one compared match is.
    expect(result.exitCode).toBe(0)
  })

  it('stops asking when the time runs out between batches, and lists the calls not reached as no answer', async () => {
    // Each lookup takes a full 15 seconds; eight run at once, so the first
    // batch alone uses up a 2-minute limit.
    h.record = { runId: 'run-1', orgId: 'org-1', calls: Array.from({ length: 20 }, (_, i) => call({ agent: 'generator', callId: `c${i}` })) }
    let t = 0
    let asked = 0
    const result = await checkRunTokenCounts('run-1', {
      now: () => t,
      sleep: async (ms) => { t += ms },
      lookUp: async () => { asked++; t += 15_000; return counted(100, 10) },
    })
    expect(asked).toBe(8)
    expect(result.summary).toMatchObject({ match: 8, noAnswer: 12 })
    expect(result.calls[19]!.result).toEqual({ kind: 'no_answer', reason: 'The time ran out before this call could be asked about.' })
  })

  it('never shows the text of an error the lookup did not phrase itself', async () => {
    const { result } = await check([call({ agent: 'generator', callId: 'a' })], { a: [new Error('raw body: {"secret":"x"}')] })
    expect(result.calls[0]!.result).toEqual({ kind: 'no_answer', reason: 'OttoCloud could not be asked about this call.' })
  })

  it('says a run has no per-call record, or was not found, and exits 2', async () => {
    h.record = { runId: 'run-1' }
    expect(await checkRunTokenCounts('run-1')).toMatchObject({ noRecord: 'no_per_call_record', exitCode: 2 })
    // A run that made no model calls, such as a replay where every test
    // passed, is told apart from one saved before calls were kept.
    h.record = { runId: 'run-1', calls: [] }
    expect(await checkRunTokenCounts('run-1')).toMatchObject({ noRecord: 'no_model_calls', exitCode: 2 })
    h.record = null
    expect(await checkRunTokenCounts('run-1')).toMatchObject({ noRecord: 'run_not_found', exitCode: 2 })
  })

  it('gives each agent its cache share, over all its calls and over the calls the supplier counted', async () => {
    const { result } = await check(
      [
        call({ agent: 'healer', callId: 'a', counts: counts(1000, 10, 900) }),
        call({ agent: 'healer', callId: 'b', counts: counts(1000, 10, 100) }),
        call({ agent: 'planner', callId: 'c', counts: counts(0, 10, 0) }),
      ],
      { a: [counted(1000, 10, { cacheRead: 800 })], b: [counted(1000, 10)], c: [undefined] },
    )
    const healer = result.cacheShares.find((s) => s.agent === 'healer')!
    expect(healer.ours).toBe(0.5)
    expect(healer.comparable).toEqual({ calls: 1, ours: 0.9, supplier: 0.8 })
    expect(result.cacheShares.find((s) => s.agent === 'planner')!.ours).toBeNull()
  })
})

describe('what the script prints', () => {
  it('prints counts, amounts and reasons only, and the summary with the exit code', async () => {
    const { result } = await check(
      [
        call({ agent: 'healer', callId: 'a', counts: counts(18204, 1122, 12960, 0), reportedCostCents: 1.22 }),
        call({ agent: 'planner', callId: 'p', modelSpec: 'openai:gpt-5.4-mini' }),
      ],
      { a: [counted(18204, 1200, { cacheWrite: 4812 }, false, 1.82)], p: [undefined] },
    )
    const text = [...result.calls.flatMap((c, i) => callLines(c, i)), ...summaryLines(result)].join('\n')
    expect(text).toContain('DIFFERS')
    expect(text).toContain('output 1,122 ours, 1,200 theirs  <- differs')
    expect(text).toContain('cache write 0 ours, 4,812 theirs  <- differs, information only')
    // Every breakdown is shown, a matching or missing one too.
    expect(text).toContain('cache read 12,960 ours, not given theirs')
    expect(text).toContain('thinking 0 ours, not given theirs')
    // A call that couldn't be checked still shows what is known.
    expect(text).toContain('input  100 ours, not given theirs')
    expect(text).toContain('unavailable reported when made, unavailable by the lookup')
    expect(text).toContain('$0.0122 reported when made, $0.0182 by the lookup')
    expect(text).toContain("CAN'T CHECK")
    expect(text).toContain("OpenAI keeps no record of a past call that we can read back.")
    expect(text).toContain('Run run-1: 0 match · 1 differ · 1 can\'t be checked · 0 no answer')
    expect(text).toContain('Exit 1: a total differs.')
  })
})
