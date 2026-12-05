/**
 * Tests for `getDetailedRunTests` — the per-test detail query that
 * powers the detailed-test-results PDF (and a future native screen
 * view). Pins the sort order, the fixture-filter defense, and the
 * empty-row response shape.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const testExecFindLeanSpy = vi.fn<() => Promise<unknown[]>>()
const runSummaryFindOneLeanSpy = vi.fn<() => Promise<{ runType: 'discovery' | 'replay' } | null>>()
runSummaryFindOneLeanSpy.mockResolvedValue(null)
// TestScript lookup for the testCaseId join. Defaults to
// empty so existing tests (which don't set testScriptId on rows)
// continue to resolve testCaseId as undefined.
const testScriptFindLeanSpy = vi.fn<() => Promise<Array<{ _id: string; testCaseId: string }>>>()
testScriptFindLeanSpy.mockResolvedValue([])

vi.mock('@server/db/models/TestExecution.js', () => ({
  TestExecution: {
    find: () => ({ lean: () => testExecFindLeanSpy() }),
  },
}))

vi.mock('@server/db/models/RunExecutionSummary.js', () => ({
  RunExecutionSummary: {
    findOne: () => ({ lean: () => runSummaryFindOneLeanSpy() }),
  },
}))

vi.mock('@server/db/models/TestScript.js', () => ({
  TestScript: {
    find: () => ({ lean: () => testScriptFindLeanSpy() }),
  },
}))

// FIXTURE_PATH_REGEX is exported by the playwright fixtureFilter
// module; the test doesn't care what the regex IS, only that the
// query passes it to Mongo (asserted by inspecting `find` args
// in the regression-style test elsewhere). For these tests we just
// need the import to resolve.
vi.mock('@server/infrastructure/playwright/fixtureFilter.js', () => ({
  FIXTURE_PATH_REGEX: /\/_fixtures\//,
}))

import { getDetailedRunTests, RunTypeIndeterminateError } from '../detailedRun.js'

function row(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    _id: 't1',
    testName: 'a test',
    testFile: 'tests/example.spec.ts',
    status: 'passed',
    durationMs: 100,
    retryCount: 0,
    attachments: [],
    runType: 'replay',
    ...overrides,
  }
}

beforeEach(() => {
  testExecFindLeanSpy.mockReset()
  runSummaryFindOneLeanSpy.mockReset().mockResolvedValue(null)
  testScriptFindLeanSpy.mockReset().mockResolvedValue([])
})

describe('getDetailedRunTests', () => {
  it('returns an empty response when no executions exist but the summary doc has runType', async () => {
    // Empty executions + summary present → use summary's runType.
    // The summary doc is the canonical source.
    runSummaryFindOneLeanSpy.mockResolvedValueOnce({ runType: 'replay' })
    testExecFindLeanSpy.mockResolvedValueOnce([])

    const out = await getDetailedRunTests({
      workspaceId: 'ws-1',
      runId: 'run-1',
    })

    expect(out).toEqual({ runId: 'run-1', runType: 'replay', tests: [] })
  })

  it('throws RunTypeIndeterminateError when neither summary nor any execution exists', async () => {
    // No summary, no rows — there's no signal to classify the run.
    // Throw so the route fails closed rather than defaulting to
    // 'replay' and generating a report for a possibly-discovery run.
    runSummaryFindOneLeanSpy.mockResolvedValueOnce(null)
    testExecFindLeanSpy.mockResolvedValueOnce([])

    await expect(
      getDetailedRunTests({ workspaceId: 'ws-1', runId: 'run-1' }),
    ).rejects.toBeInstanceOf(RunTypeIndeterminateError)
  })

  it('prefers RunExecutionSummary.runType over any TestExecution row probe', async () => {
    // Canonical source (summary) says 'discovery'; rows say 'replay'.
    // Summary wins.
    runSummaryFindOneLeanSpy.mockResolvedValueOnce({ runType: 'discovery' })
    testExecFindLeanSpy.mockResolvedValueOnce([
      row({ _id: 't1', runType: 'replay', status: 'passed' }),
    ])

    const out = await getDetailedRunTests({
      workspaceId: 'ws-1',
      runId: 'run-1',
    })

    expect(out.runType).toBe('discovery')
  })

  it('falls back to the first row runType when the summary doc is missing', async () => {
    runSummaryFindOneLeanSpy.mockResolvedValueOnce(null)
    testExecFindLeanSpy.mockResolvedValueOnce([
      row({ _id: 't1', runType: 'discovery', status: 'passed' }),
    ])

    const out = await getDetailedRunTests({
      workspaceId: 'ws-1',
      runId: 'run-1',
    })

    expect(out.runType).toBe('discovery')
  })

  it('sorts deterministically: testFile asc → status priority (failing first) → name asc', async () => {
    // Intentionally jumbled input — the query must produce stable
    // output regardless of source order.
    testExecFindLeanSpy.mockResolvedValueOnce([
      row({ _id: 'z-passed-late', testFile: 'b.spec.ts', testName: 'z test', status: 'passed' }),
      row({ _id: 'a-failed-late', testFile: 'b.spec.ts', testName: 'z fail', status: 'failed' }),
      row({ _id: 'mid-pass', testFile: 'a.spec.ts', testName: 'm pass', status: 'passed' }),
      row({ _id: 'mid-fail', testFile: 'a.spec.ts', testName: 'm fail', status: 'failed' }),
      row({ _id: 'mid-skip', testFile: 'a.spec.ts', testName: 'm skip', status: 'skipped' }),
    ])

    const out = await getDetailedRunTests({
      workspaceId: 'ws-1',
      runId: 'run-1',
    })

    // a.spec.ts comes first (file asc), within it failing → skipped → passing.
    // Then b.spec.ts, same priority.
    expect(out.tests.map((t) => t.testId)).toEqual([
      'mid-fail',
      'mid-skip',
      'mid-pass',
      'a-failed-late',
      'z-passed-late',
    ])
  })

  it('treats timedOut + interrupted as failing for sort purposes', async () => {
    testExecFindLeanSpy.mockResolvedValueOnce([
      row({ _id: 'pass', testName: 'a pass', status: 'passed' }),
      row({ _id: 'timed', testName: 'a timed', status: 'timedOut' }),
      row({ _id: 'intr', testName: 'a intr', status: 'interrupted' }),
    ])

    const out = await getDetailedRunTests({
      workspaceId: 'ws-1',
      runId: 'run-1',
    })

    // Both non-passed terminals should sort before passed.
    const passedIdx = out.tests.findIndex((t) => t.testId === 'pass')
    const timedIdx = out.tests.findIndex((t) => t.testId === 'timed')
    const intrIdx = out.tests.findIndex((t) => t.testId === 'intr')
    expect(timedIdx).toBeLessThan(passedIdx)
    expect(intrIdx).toBeLessThan(passedIdx)
  })

  it('preserves attachments verbatim from the row', async () => {
    testExecFindLeanSpy.mockResolvedValueOnce([
      row({
        _id: 't1',
        status: 'failed',
        attachments: [
          { name: 'screenshot', path: '/abs/run-1/test-results/foo/screenshot.png', contentType: 'image/png' },
          { name: 'trace', path: '/abs/run-1/test-results/foo/trace.zip', contentType: 'application/zip' },
        ],
      }),
    ])

    const out = await getDetailedRunTests({
      workspaceId: 'ws-1',
      runId: 'run-1',
    })

    expect(out.tests[0].attachments).toHaveLength(2)
    expect(out.tests[0].attachments[0]).toEqual({
      name: 'screenshot',
      path: '/abs/run-1/test-results/foo/screenshot.png',
      contentType: 'image/png',
    })
  })

  it('omits optional error fields when the row has no error', async () => {
    testExecFindLeanSpy.mockResolvedValueOnce([
      row({ _id: 't1', status: 'passed' }),
    ])

    const out = await getDetailedRunTests({
      workspaceId: 'ws-1',
      runId: 'run-1',
    })

    expect(out.tests[0]).not.toHaveProperty('errorType')
    expect(out.tests[0]).not.toHaveProperty('errorMessage')
    expect(out.tests[0]).not.toHaveProperty('errorStack')
  })

  it('normalizes missing testFile to null on the response', async () => {
    testExecFindLeanSpy.mockResolvedValueOnce([
      row({ _id: 't1', testFile: undefined }),
    ])

    const out = await getDetailedRunTests({
      workspaceId: 'ws-1',
      runId: 'run-1',
    })

    expect(out.tests[0].testFile).toBeNull()
  })

  describe('testCaseId resolution', () => {
    it('joins testCaseId via batched TestScript lookup when rows carry testScriptId', async () => {
      runSummaryFindOneLeanSpy.mockResolvedValueOnce({ runType: 'replay' })
      testExecFindLeanSpy.mockResolvedValueOnce([
        row({ _id: 't1', testName: 'create', testScriptId: 'script-1' }),
        row({ _id: 't2', testName: 'search', testScriptId: 'script-2' }),
      ])
      testScriptFindLeanSpy.mockResolvedValueOnce([
        { _id: 'script-1', testCaseId: 'tc-create' },
        { _id: 'script-2', testCaseId: 'tc-search' },
      ])

      const out = await getDetailedRunTests({
        workspaceId: 'ws-1',
        runId: 'run-1',
      })

      const byName = new Map(out.tests.map((t) => [t.testName, t]))
      expect(byName.get('create')?.testCaseId).toBe('tc-create')
      expect(byName.get('search')?.testCaseId).toBe('tc-search')
    })

    it('leaves testCaseId undefined when the row has no testScriptId', async () => {
      // No testScriptId on the row → no script to look up → no
      // testCaseId attribution. The consumer treats absent as "not
      // in any workflow."
      runSummaryFindOneLeanSpy.mockResolvedValueOnce({ runType: 'replay' })
      testExecFindLeanSpy.mockResolvedValueOnce([
        row({ _id: 't1', testName: 'orphan' }),
      ])

      const out = await getDetailedRunTests({
        workspaceId: 'ws-1',
        runId: 'run-1',
      })

      expect(out.tests[0].testCaseId).toBeUndefined()
    })

    it('leaves testCaseId undefined when the linked TestScript is missing (cascade-orphan)', async () => {
      runSummaryFindOneLeanSpy.mockResolvedValueOnce({ runType: 'replay' })
      testExecFindLeanSpy.mockResolvedValueOnce([
        row({ _id: 't1', testName: 'orphan', testScriptId: 'script-gone' }),
      ])
      // TestScript.find returns nothing — the script was deleted
      // after the run completed.
      testScriptFindLeanSpy.mockResolvedValueOnce([])

      const out = await getDetailedRunTests({
        workspaceId: 'ws-1',
        runId: 'run-1',
      })

      expect(out.tests[0].testCaseId).toBeUndefined()
    })

    it('does not call TestScript.find when no row carries testScriptId (saves a round-trip)', async () => {
      runSummaryFindOneLeanSpy.mockResolvedValueOnce({ runType: 'replay' })
      testExecFindLeanSpy.mockResolvedValueOnce([
        row({ _id: 't1', testName: 'no-script' }),
        row({ _id: 't2', testName: 'also-no-script' }),
      ])

      await getDetailedRunTests({ workspaceId: 'ws-1', runId: 'run-1' })

      expect(testScriptFindLeanSpy).not.toHaveBeenCalled()
    })
  })

  // `issuesSummary` plumb-through. The detailedRun query is what
  // powers the row pill and the run-report tile. The field must
  // travel from the TestExecution doc through the projection +
  // mapping without getting stripped.
  describe('issuesSummary pass-through', () => {
    const summary = {
      console: { errors: 2, warns: 1, pageErrors: 0 },
      network: { count: 3, severe: 1 },
    }

    it('surfaces issuesSummary on the output row when populated on the TestExecution', async () => {
      runSummaryFindOneLeanSpy.mockResolvedValueOnce({ runType: 'replay' })
      testExecFindLeanSpy.mockResolvedValueOnce([
        row({ _id: 't-with-summary', testName: 't', issuesSummary: summary }),
      ])

      const out = await getDetailedRunTests({ workspaceId: 'ws-1', runId: 'run-1' })

      expect(out.tests[0].issuesSummary).toEqual(summary)
    })

    it('omits issuesSummary from the output row when absent on the TestExecution', async () => {
      // Legacy docs (older than the summary) OR tests run from a
      // template with both reporting flags off → no `issuesSummary` on
      // the underlying doc. Output must reflect absence (no key) so
      // the consumer's optional-field check is the gate.
      runSummaryFindOneLeanSpy.mockResolvedValueOnce({ runType: 'replay' })
      testExecFindLeanSpy.mockResolvedValueOnce([
        row({ _id: 't-no-summary', testName: 't' }),
      ])

      const out = await getDetailedRunTests({ workspaceId: 'ws-1', runId: 'run-1' })

      expect('issuesSummary' in out.tests[0]).toBe(false)
    })

    it('preserves zero-counts summary (distinct from absence)', async () => {
      // A test from a template with reporting on but no captured
      // events writes a zero-counts summary; the consumer sees the
      // field present with all-zero counters. The row pill renders
      // nothing in this case (zero events), but future surfaces
      // could distinguish "captured but quiet" from "not captured."
      const zeros = {
        console: { errors: 0, warns: 0, pageErrors: 0 },
        network: { count: 0, severe: 0 },
      }
      runSummaryFindOneLeanSpy.mockResolvedValueOnce({ runType: 'replay' })
      testExecFindLeanSpy.mockResolvedValueOnce([
        row({ _id: 't-zeros', testName: 't', issuesSummary: zeros }),
      ])

      const out = await getDetailedRunTests({ workspaceId: 'ws-1', runId: 'run-1' })

      expect(out.tests[0].issuesSummary).toEqual(zeros)
    })
  })

  // `runIssuesSummary` is the run-level aggregate the fifth tile on
  // the run-report header reads. Computed from the per-test summaries
  // server-side so the consumer doesn't walk tests[] to render the
  // headline number.
  describe('runIssuesSummary aggregate', () => {
    it('sums per-test summaries into a single run-level counter', async () => {
      runSummaryFindOneLeanSpy.mockResolvedValueOnce({ runType: 'replay' })
      testExecFindLeanSpy.mockResolvedValueOnce([
        row({
          _id: 't1',
          testName: 'a',
          issuesSummary: {
            console: { errors: 2, warns: 1, pageErrors: 0 },
            network: { count: 1, severe: 0 },
          },
        }),
        row({
          _id: 't2',
          testName: 'b',
          issuesSummary: {
            console: { errors: 0, warns: 0, pageErrors: 1 },
            network: { count: 3, severe: 2 },
          },
        }),
      ])

      const out = await getDetailedRunTests({ workspaceId: 'ws-1', runId: 'run-1' })

      expect(out.runIssuesSummary).toEqual({
        console: { errors: 2, warns: 1, pageErrors: 1 },
        network: { count: 4, severe: 2 },
      })
    })

    it('omits runIssuesSummary entirely when NO test in the run carries a summary', async () => {
      // Legacy run (every test older than the summary) → no field on
      // output so the tile renderer treats absence as silence, matching
      // the row-pill semantic at the run level.
      runSummaryFindOneLeanSpy.mockResolvedValueOnce({ runType: 'replay' })
      testExecFindLeanSpy.mockResolvedValueOnce([
        row({ _id: 't1', testName: 'a' }),
        row({ _id: 't2', testName: 'b' }),
      ])

      const out = await getDetailedRunTests({ workspaceId: 'ws-1', runId: 'run-1' })

      expect('runIssuesSummary' in out).toBe(false)
    })

    it('aggregates only the tests that carry summaries, ignoring legacy peers', async () => {
      // Mixed-generation run: some tests landed during a deployment
      // window where the reporter writes summary, some didn't. The
      // aggregate sums the populated ones; the unpopulated ones
      // count as zero (their absence isn't taken as a positive
      // signal of "no issues").
      runSummaryFindOneLeanSpy.mockResolvedValueOnce({ runType: 'replay' })
      testExecFindLeanSpy.mockResolvedValueOnce([
        row({ _id: 't-legacy', testName: 'a' }),
        row({
          _id: 't-modern',
          testName: 'b',
          issuesSummary: {
            console: { errors: 1, warns: 0, pageErrors: 0 },
            network: { count: 0, severe: 0 },
          },
        }),
      ])

      const out = await getDetailedRunTests({ workspaceId: 'ws-1', runId: 'run-1' })

      expect(out.runIssuesSummary).toEqual({
        console: { errors: 1, warns: 0, pageErrors: 0 },
        network: { count: 0, severe: 0 },
      })
    })

    it('returns a zero-counts aggregate when every test has a zero-counts summary', async () => {
      // All tests captured but quiet. Distinct from "no test has
      // a summary" → field present with zero counters, the
      // consumer can render "Issues: 0" rather than omit the tile.
      const zeros = {
        console: { errors: 0, warns: 0, pageErrors: 0 },
        network: { count: 0, severe: 0 },
      }
      runSummaryFindOneLeanSpy.mockResolvedValueOnce({ runType: 'replay' })
      testExecFindLeanSpy.mockResolvedValueOnce([
        row({ _id: 't1', testName: 'a', issuesSummary: zeros }),
        row({ _id: 't2', testName: 'b', issuesSummary: zeros }),
      ])

      const out = await getDetailedRunTests({ workspaceId: 'ws-1', runId: 'run-1' })

      expect(out.runIssuesSummary).toEqual(zeros)
    })
  })
})
