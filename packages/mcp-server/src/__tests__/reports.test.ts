/**
 * The report tools, against a fake API: what each asks the test-reporting
 * routes for, and that each reply names its fields, cleans free text and
 * says what it left out.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { fakeApi } from './fakeApi.js'

const { routes, sent, call, reset } = fakeApi()
beforeEach(reset)

const R = '/api/runs/v1'
const query = (i: number) => new URL(sent[i]!.path, 'http://x').searchParams

const trendRun = (n: number) => ({
  runId: `run-${n}`,
  createdAt: `2026-11-${String((n % 28) + 1).padStart(2, '0')}T10:00:00.000Z`,
  tags: { release: 'v2.3' },
  runType: 'replay',
  totalTests: 10,
  passed: 9,
  failed: 1,
  skipped: 0,
  flaky: 0,
  durationMs: 1000,
  passRate: 0.9,
})

describe('get_pass_rate_trend', () => {
  it('asks for one run more than it shows, and says there are more when it comes back', async () => {
    routes[`GET ${R}/trends`] = () => ({ body: { windowStart: '2026-10-16T00:00:00.000Z', windowEnd: '2026-11-15T00:00:00.000Z', runs: Array.from({ length: 51 }, (_, n) => trendRun(n)) } })
    const { data } = await call('get_pass_rate_trend', { variantId: 'v1' })
    expect(data.runs).toHaveLength(50)
    expect(data.moreRuns).toBe(true)
    expect(data.runs[0]).toEqual({
      runId: 'run-0', date: '2026-11-01T10:00:00.000Z', kind: 'replay', release: 'v2.3',
      total: 10, passed: 9, failed: 1, skipped: 0, flaky: 0, passRatePct: 90, durationMs: 1000,
    })
    expect([query(0).get('limit'), query(0).get('window')]).toEqual(['51', '30d'])
  })

  it('says nothing about more runs when they all fit, and names generation runs plainly', async () => {
    routes[`GET ${R}/trends`] = () => ({ body: { runs: [{ ...trendRun(1), runType: 'discovery' }] } })
    const { data } = await call('get_pass_rate_trend', { variantId: 'v1', days: 7, runs: 'generation' })
    expect(data.moreRuns).toBe(false)
    expect(data.runs[0].kind).toBe('generation')
    expect([query(0).get('runType'), query(0).get('window')]).toEqual(['discovery', '7d'])
  })
})

describe('get_test_triage', () => {
  it("returns the flaky group's names, flake rates and streaks, with the route's cursor", async () => {
    routes[`GET ${R}/triage`] = () => ({
      body: {
        runsConsidered: 20,
        buckets: { flaky: [{ testCaseId: 't1', testName: 'Checkout', status: 'passed', streakLength: 2, flakeRate: 0.25, last12Outcomes: ['pass', 'fail'], last12RunIds: ['r1', 'r2'], errorPreview: 'password=hunter2 rejected' }] },
        bucketMeta: { flaky: { total: 7, returned: 1, nextCursor: 'c2' } },
      },
    })
    const { data, text } = await call('get_test_triage', { variantId: 'v1', group: 'flaky', limit: 1 })
    expect(data).toEqual({
      group: 'flaky',
      tests: [{ testId: 't1', name: 'Checkout', latest: 'passed', failureReason: 'password=[redacted] rejected', inARow: 2, flakeRatePct: 25, recent: ['pass', 'fail'] }],
      total: 7,
      nextCursor: 'c2',
      runsConsidered: 20,
    })
    expect(text).not.toContain('hunter2')
    expect([query(0).get('bucket'), query(0).get('bucketLimit')]).toEqual(['flaky', '1'])
  })

  it("maps the screen's group names to the API's", async () => {
    routes[`GET ${R}/triage`] = () => ({ body: { buckets: {}, bucketMeta: {} } })
    await call('get_test_triage', { variantId: 'v1', group: 'ongoing-failures', cursor: 'c2' })
    await call('get_test_triage', { variantId: 'v1', group: 'fixed' })
    expect([query(0).get('bucket'), query(0).get('cursor'), query(1).get('bucket')]).toEqual(['persistentFailures', 'c2', 'resolved'])
  })
})

describe('compare_runs', () => {
  const comparison = {
    axis: 'release',
    a: { release: 'v2.2', runCount: 3, testCount: 10, capped: false },
    b: { release: 'v2.3', runCount: 2, testCount: 11, capped: false },
    counts: { regressions: 1, fixes: 1, stablePass: 8, stableFail: 0, added: 1, removed: 0 },
    rows: {
      regressions: [{ testScriptId: 's1', testName: 'Checkout', aStatus: 'passed', bStatus: 'failed', flakeA: false, flakeB: false }],
      fixes: [{ testScriptId: 's2', testName: 'Sign in', aStatus: 'failed', bStatus: 'passed', flakeA: true, flakeB: false }],
      stablePass: [{ testScriptId: 's3', testName: 'Search' }],
      added: [{ testScriptId: 's4', testName: 'Reset a password', aStatus: null, bStatus: 'passed', flakeA: false, flakeB: false }],
      removed: [],
    },
  }

  it('returns the regressions, fixes, added and removed tests between two releases', async () => {
    routes[`GET ${R}/comparison`] = () => ({ body: comparison })
    const { data } = await call('compare_runs', { variantId: 'v1', releaseA: 'v2.2', releaseB: 'v2.3' })
    expect(data).toEqual({
      a: { release: 'v2.2', runs: 3, tests: 10 },
      b: { release: 'v2.3', runs: 2, tests: 11 },
      counts: { regressions: 1, fixes: 1, stillPassing: 8, stillFailing: 0, added: 1, removed: 0 },
      regressions: [{ name: 'Checkout', before: 'passed', after: 'failed' }],
      fixes: [{ name: 'Sign in', before: 'failed', after: 'passed', flakyBefore: true }],
      added: [{ name: 'Reset a password', after: 'passed' }],
      removed: [],
    })
    expect([query(0).get('axis'), query(0).get('a'), query(0).get('b')]).toEqual(['release', 'v2.2', 'v2.3'])
  })

  it("counts what was left out from the route's total, which is more than the rows it sends", async () => {
    const row = (n: number) => ({ testScriptId: `s${n}`, testName: `Test ${n}`, aStatus: 'passed', bStatus: 'failed', flakeA: false, flakeB: false })
    routes[`GET ${R}/comparison`] = () => ({
      body: { ...comparison, counts: { ...comparison.counts, regressions: 350 }, rows: { ...comparison.rows, regressions: Array.from({ length: 200 }, (_, n) => row(n)) } },
    })
    const { data } = await call('compare_runs', { variantId: 'v1', releaseA: 'v2.2', releaseB: 'v2.3' })
    expect(data.regressions).toHaveLength(100)
    expect(data.regressionsNotShown).toBe(250)
    expect(data.counts.regressions).toBe(350)
  })

  it('compares two date ranges', async () => {
    routes[`GET ${R}/comparison`] = () => ({ body: { ...comparison, axis: 'date' } })
    await call('compare_runs', { variantId: 'v1', aFrom: '2026-10-01T00:00:00Z', aTo: '2026-10-31T00:00:00Z', bFrom: '2026-11-01T00:00:00Z', bTo: '2026-11-15T00:00:00Z' })
    expect([query(0).get('axis'), query(0).get('aFrom'), query(0).get('bTo')]).toEqual(['date', '2026-10-01T00:00:00Z', '2026-11-15T00:00:00Z'])
  })

  it('refuses releases and dates together, or neither, without calling the API', async () => {
    expect((await call('compare_runs', { variantId: 'v1', releaseA: 'v2.2', aFrom: '2026-10-01T00:00:00Z' })).isError).toBe(true)
    expect((await call('compare_runs', { variantId: 'v1' })).isError).toBe(true)
    expect(sent).toHaveLength(0)
  })
})

describe('list_releases', () => {
  it('lists the release names', async () => {
    routes[`GET ${R}/releases`] = () => ({ body: { variantId: 'v1', releases: ['v2.2', 'v2.3'] } })
    expect((await call('list_releases', { variantId: 'v1' })).data).toEqual({ releases: ['v2.2', 'v2.3'] })
  })
})

describe('get_coverage', () => {
  it('returns requirements and defects with counts and percentages, and proposed tests written and passing', async () => {
    routes['GET /api/workspaces/w1/applications/a1/coverage'] = () => ({
      body: {
        requirements: {
          total: 4, coveredCount: 1, coveredPct: 25,
          byIssue: [
            { source: 'issue', displayKey: 'acme/web#12', summary: 'Reset a password', state: 'covered', ideaCount: 2, scriptedCount: 1, hasFailingTest: false, externalId: '9001', connectionId: 'c-1', provider: 'github' },
            { source: 'document', displayKey: 'PIM 1', summary: 'Find an employee', state: 'no-test', ideaCount: 0, scriptedCount: 0, hasFailingTest: false, documentId: 'd1', documentFilename: 'PIM story.md', partId: 'p1', partTitle: 'Find' },
          ],
        },
        defects: { total: 0, coveredCount: 0, coveredPct: 0, byIssue: [] },
        proposedTests: { total: 6, scripted: 3, passing: 2, scriptedPct: 50, passingPct: 33 },
      },
    })
    const { data } = await call('get_coverage', { workspaceId: 'w1', appId: 'a1', variantId: 'v1' })
    expect(data).toEqual({
      requirements: {
        total: 4, covered: 1, coveredPct: 25,
        items: [
          { key: 'acme/web#12', title: 'Reset a password', state: 'covered', from: 'issue', proposedTests: 2, withTests: 1 },
          { key: 'p1', title: 'Find an employee', state: 'no-test', from: 'reference', reference: 'PIM story.md', proposedTests: 0, withTests: 0 },
        ],
      },
      defects: { total: 0, covered: 0, coveredPct: 0, items: [] },
      proposedTests: { total: 6, written: 3, passing: 2, writtenPct: 50, passingPct: 33 },
    })
    expect(query(0).get('variantId')).toBe('v1')
  })

  it('keys each item from a reference by its own id, so items of one reference can be told apart', async () => {
    const part = (partId: string, summary: string) => ({
      source: 'document', displayKey: 'PIM story.md', summary, state: 'no-test', ideaCount: 0, scriptedCount: 0,
      hasFailingTest: false, documentId: 'd1', documentFilename: 'PIM story.md', partId,
    })
    routes['GET /api/workspaces/w1/applications/a1/coverage'] = () => ({
      body: {
        requirements: { total: 2, coveredCount: 0, coveredPct: 0, byIssue: [part('p1', 'Find an employee'), part('p2', 'Add an employee')] },
        defects: { total: 0, coveredCount: 0, coveredPct: 0, byIssue: [] },
      },
    })
    const { data } = await call('get_coverage', { workspaceId: 'w1', appId: 'a1', variantId: 'v1' })
    expect(data.requirements.items.map((i: { key: string; reference: string }) => [i.key, i.reference])).toEqual([
      ['p1', 'PIM story.md'],
      ['p2', 'PIM story.md'],
    ])
  })
})

describe('get_coverage_trend', () => {
  it('returns three series, each the latest 50 points oldest first, with how many earlier ones were left out', async () => {
    const point = (n: number) => ({ runId: `r${n}`, capturedAt: `2026-11-01T10:${String(n % 60).padStart(2, '0')}:00.000Z`, totalActiveCandidates: 6, authoredCount: 3, passingCount: 2, authoredPct: 50, passingPct: 33 })
    routes[`GET ${R}/coverage-trend`] = () => ({ body: { points: Array.from({ length: 53 }, (_, n) => point(n)) } })
    routes[`GET ${R}/issue-coverage-trend`] = s =>
      new URL(s.path, 'http://x').searchParams.get('dimension') === 'requirement'
        ? { body: { points: [{ runId: 'r1', capturedAt: '2026-11-01T10:00:00.000Z', dimension: 'requirement', total: 4, coveredCount: 1, coveredPct: 25 }] } }
        : { body: { points: [] } }
    const { data } = await call('get_coverage_trend', { variantId: 'v1', days: 90 })
    expect(data.proposedTests.points).toHaveLength(50)
    expect(data.proposedTests.points[0].runId).toBe('r3')
    expect(data.proposedTests.points[49].runId).toBe('r52')
    expect(data.proposedTests.earlierNotShown).toBe(3)
    expect(data.requirements).toEqual({ points: [{ runId: 'r1', date: '2026-11-01T10:00:00.000Z', total: 4, covered: 1, coveredPct: 25 }] })
    expect(data.defects).toEqual({ points: [] })
    expect(sent.map(s => new URL(s.path, 'http://x').searchParams.get('window'))).toEqual(['90d', '90d', '90d'])
  })

  it("passes on the API's refusal", async () => {
    routes[`GET ${R}/coverage-trend`] = () => ({ status: 403, body: { error: 'API token is not scoped to this workspace' } })
    routes[`GET ${R}/issue-coverage-trend`] = () => ({ status: 403, body: { error: 'API token is not scoped to this workspace' } })
    const { isError, text } = await call('get_coverage_trend', { variantId: 'v1' })
    expect(isError).toBe(true)
    expect(text).toBe('API token is not scoped to this workspace')
  })
})
