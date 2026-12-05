/**
 * The spend cap and answer times behind `run-matrix.mjs`.
 *
 * Plain JavaScript, like the module it tests, so the package's TypeScript
 * check does not need a declaration file for it.
 */
import { describe, it, expect } from 'vitest'
import {
  parseCsv, parseResults, latestByLabel, spentCents, unaccountedRuns, reservationFor, fitsUnderCap, answerStats,
} from '../../sweepLedger.mjs'

describe('parseCsv', () => {
  it('splits plain cells and keeps empty ones', () => {
    expect(parseCsv('a,,c')).toEqual([['a', '', 'c']])
  })

  it('reads a quoted cell holding a comma and a doubled quote', () => {
    expect(parseCsv('x,"ERROR: launch 500, said ""no""",y')).toEqual([['x', 'ERROR: launch 500, said "no"', 'y']])
  })

  it('keeps a quoted line break inside its cell instead of starting a new record', () => {
    expect(parseCsv('a,"line one\nline two"\r\nb,c\r\n')).toEqual([['a', 'line one\nline two'], ['b', 'c']])
  })
})

describe('parseResults', () => {
  it('keys each row by the header, with CRLF line ends', () => {
    const { header, rows } = parseResults('label,costCents\r\ngen-a-r1,40\r\ngen-a-r2,\r\n')
    expect(header).toBe('label,costCents')
    expect(rows).toEqual([{ label: 'gen-a-r1', costCents: '40' }, { label: 'gen-a-r2', costCents: '' }])
  })

  it('reads a failure note with a line break as one row', () => {
    const { rows } = parseResults('label,note\ngen-a-r1,"ERROR: launch 500\nbody"\ngen-a-r2,ok\n')
    expect(rows.map(r => r.label)).toEqual(['gen-a-r1', 'gen-a-r2'])
  })

  it('reads an empty file as no rows', () => {
    expect(parseResults('')).toEqual({ header: '', rows: [] })
  })
})

describe('latestByLabel', () => {
  it('keeps the last row written for each label', () => {
    const rows = [
      { label: 'a', note: 'PENDING: launching' },
      { label: 'b', note: 'done' },
      { label: 'a', note: 'PENDING: running' },
      { label: 'a', note: 'done' },
    ]
    expect(latestByLabel(rows).map(r => `${r.label}:${r.note}`)).toEqual(['a:done', 'b:done'])
  })
})

describe('spentCents', () => {
  it('counts a cost, else a reservation, else nothing', () => {
    expect(spentCents([
      { label: 'finished', runId: 'r1', costCents: '40', reservedCents: '900' },
      { label: 'poll gave up', runId: 'r2', costCents: '', reservedCents: '900' },
      { label: 'killed before the launch answered', runId: '', costCents: '', reservedCents: '700' },
      { label: 'seed failed', runId: '', costCents: '', reservedCents: '' },
    ])).toBe(40 + 900 + 700)
  })

  it('counts a run once, at its latest row, however many pending rows came before', () => {
    const rows = [
      { label: 'a', runId: '', costCents: '', reservedCents: '900' },
      { label: 'a', runId: 'r1', costCents: '', reservedCents: '900' },
      { label: 'a', runId: 'r1', costCents: '55', reservedCents: '900' },
    ]
    expect(spentCents(latestByLabel(rows))).toBe(55)
  })
})

describe('unaccountedRuns', () => {
  it('finds a run with neither a cost nor a reservation', () => {
    const rows = [
      { label: 'uncapped poll gave up', runId: 'r1', costCents: '', reservedCents: '' },
      { label: 'capped poll gave up', runId: 'r2', costCents: '', reservedCents: '900' },
      { label: 'finished', runId: 'r3', costCents: '40', reservedCents: '' },
    ]
    expect(unaccountedRuns(rows).map(r => r.label)).toEqual(['uncapped poll gave up'])
  })
})

describe('reservationFor', () => {
  const rows = [
    { planner: '', generator: 'ottocloud:a', healer: '', costCents: '40' },
    { planner: '', generator: 'ottocloud:a', healer: '', costCents: '60' },
    { planner: '', generator: 'ottocloud:b', healer: '', costCents: '500' },
    { planner: '', generator: 'ottocloud:a', healer: '', costCents: '' },
  ]

  it('holds the worst case for a model this sweep has not seen finish', () => {
    expect(reservationFor(1200, { generator: 'ottocloud:c' }, rows)).toBe(1200)
  })

  it('drops to 1.5 times the dearest finished run of the same model', () => {
    expect(reservationFor(1200, { generator: 'ottocloud:a' }, rows)).toBe(90)
  })

  it('never reserves more than the worst case', () => {
    expect(reservationFor(600, { generator: 'ottocloud:b' }, rows)).toBe(600)
  })

  it('matches the whole combination, so a fixed generator does not share one history across planners', () => {
    const plannerRows = [{ planner: 'ottocloud:cheap', generator: 'ottocloud:fixed', healer: '', costCents: '200' }]
    expect(reservationFor(1468, { planner: 'ottocloud:dear', generator: 'ottocloud:fixed' }, plannerRows)).toBe(1468)
    expect(reservationFor(1468, { planner: 'ottocloud:cheap', generator: 'ottocloud:fixed' }, plannerRows)).toBe(300)
  })
})

describe('fitsUnderCap', () => {
  it('allows a launch that lands exactly on the cap and refuses one past it', () => {
    expect(fitsUnderCap(1500, 1000, 2500)).toBe(true)
    expect(fitsUnderCap(1501, 1000, 2500)).toBe(false)
  })
})

describe('answerStats', () => {
  const span = (name, functionId, startS, endS, extra = {}) => ({
    name,
    start_time: new Date(Date.UTC(2026, 10, 7, 0, 0, startS)).toISOString(),
    end_time: new Date(Date.UTC(2026, 10, 7, 0, 0, endS)).toISOString(),
    status_code: 'OK',
    attributes: { 'ai.telemetry.functionId': functionId, 'ai.telemetry.metadata.ottotester.run.id': 'run-1' },
    ...extra,
  })

  it('counts only the generator answers of this run, once each, by either span name', () => {
    const stats = answerStats([
      span('ai.generateText agent:generator', 'agent:generator', 0, 10),
      span('ai.generateText.doGenerate agent:generator', 'agent:generator', 0, 9),
      span('ai.generateText.doGenerate', 'agent:generator', 0, 9),
      span('ai.generateText agent:auditor:generator-hint-adoption', 'agent:auditor', 0, 50),
      span('ai.generateText', 'agent:generator', 0, 30),
      { ...span('ai.generateText agent:generator', 'agent:generator', 0, 99),
        attributes: { 'ai.telemetry.functionId': 'agent:generator', 'ai.telemetry.metadata.ottotester.run.id': 'run-2' } },
    ], 'run-1')
    expect(stats.answers).toBe(2)
    expect(stats.medianMs).toBe(20_000)
    expect(stats.maxMs).toBe(30_000)
  })

  it('counts answers over 120s and over 240s separately, and timed-out ones apart from both', () => {
    const stats = answerStats([
      span('ai.generateText agent:generator', 'agent:generator', 0, 100),
      span('ai.generateText agent:generator', 'agent:generator', 0, 130),
      span('ai.generateText agent:generator', 'agent:generator', 0, 250),
      span('ai.generateText agent:generator', 'agent:generator', 0, 300,
        { status_code: 'ERROR', status_message: 'This operation was aborted' }),
      span('ai.generateText agent:generator', 'agent:generator', 0, 599.5),
    ], 'run-1', 600_000)
    expect(stats.over120s).toBe(4)
    expect(stats.over240s).toBe(3)
    // The aborted one, and the one that ran the whole 600s limit.
    expect(stats.timedOut).toBe(2)
    expect(stats.medianMs).toBe(250_000)
  })

  it('summarizes another agent\'s answers when asked', () => {
    const stats = answerStats([
      span('ai.generateText agent:planner', 'agent:planner', 0, 40),
      span('ai.generateText agent:generator', 'agent:generator', 0, 10),
    ], 'run-1', undefined, 'planner')
    expect(stats).toMatchObject({ answers: 1, medianMs: 40_000 })
  })

  it('leaves the times empty when the run has no generator answers', () => {
    expect(answerStats([], 'run-1')).toEqual({
      answers: 0, medianMs: undefined, maxMs: undefined, over120s: 0, over240s: 0, timedOut: 0,
    })
  })
})
