/**
 * Tests for the post-Playwright issues-summary computation.
 *
 * Mocks the loader + the Mongo cursor + `updateOne` so the test
 * exercises the per-test walk logic in isolation. Integration with
 * real trace.zips is covered transitively by the loader tests in
 * `infrastructure/playwright/__tests__/`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const hoisted = vi.hoisted(() => ({
  loadConsoleLog: vi.fn(),
  loadNetworkLog: vi.fn(),
  computeIssuesSummary: vi.fn(),
  updateOne: vi.fn(),
  rm: vi.fn(),
  /** Whether a staged doc is one a `find` filter selects. Only a heal
   * check's `runPass` is applied; the rest of the filter is checked
   * through `findFilters`. */
  selects: (filter: unknown, doc: { runPass?: string }): boolean => {
    const runPass = (filter as { runPass?: string }).runPass
    return runPass === undefined || runPass === doc.runPass
  },
  /** The filter each `find` was called with. */
  findFilters: [] as unknown[],
  cursorDocs: [] as Array<{
    _id: string
    testName: string
    status?: string
    attachments?: Array<{ name: string; path: string }>
    issuesSummary?: unknown
    runPass?: string
  }>,
}))

// The extract-then-delete path removes a passing test's trace, inside the
// run's output folder.
vi.mock('@server/infrastructure/pathSafety.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/infrastructure/pathSafety.js')>()),
  removeUnder: hoisted.rm,
}))

vi.mock('@server/infrastructure/playwright/consoleLog.js', () => ({
  loadConsoleLog: hoisted.loadConsoleLog,
  resolveConsoleLogEnabled: () => true,
  resolveConsoleLogRecentCount: () => 5,
  resolveConsoleLogGapWindowSeconds: () => 3,
  resolveConsoleLogMaxLines: () => 10,
}))

vi.mock('@server/infrastructure/playwright/networkLog.js', () => ({
  loadNetworkLog: hoisted.loadNetworkLog,
  resolveNetworkLogEnabled: () => true,
  resolveNetworkLogRecentCount: () => 5,
  resolveNetworkLogGapWindowSeconds: () => 3,
  resolveNetworkLogMaxLines: () => 10,
}))

vi.mock('@server/infrastructure/playwright/resultsReporter.js', () => ({
  computeIssuesSummary: hoisted.computeIssuesSummary,
}))

vi.mock('@server/db/models/TestExecution.js', () => ({
  TestExecution: {
    find: (filter: unknown) => {
      hoisted.findFilters.push(filter)
      return {
        // `.lean()` chained before `.cursor()`. Mock returns the same
        // query-like object so the existing fluent chain extends
        // without changing the cursor semantics below.
        lean: () => ({
          cursor: () => {
            // Yield the staged docs as an async iterable — matches
            // Mongoose's Query.cursor() shape.
            const docs = hoisted.cursorDocs.filter(d => hoisted.selects(filter, d))
            return {
              async *[Symbol.asyncIterator]() {
                for (const d of docs) yield d
              },
            }
          },
        }),
      }
    },
    updateOne: hoisted.updateOne,
  },
}))

const { computeIssuesSummaryForRun } = await import('../issuesSummaryComputation.js')
const { runOutputDir } = await import('@server/infrastructure/playwright/runFolderNames.js')

const RUN_DIR = '/run/dir'
/** A test's trace, where Playwright writes it: in the run's output folder. */
const TRACE_PATH = `${runOutputDir(RUN_DIR)}/test-results/login/trace.zip`

beforeEach(() => {
  hoisted.loadConsoleLog.mockReset()
  hoisted.loadNetworkLog.mockReset()
  hoisted.computeIssuesSummary.mockReset()
  hoisted.updateOne.mockReset().mockResolvedValue(undefined)
  hoisted.rm.mockReset().mockReturnValue(undefined)
  hoisted.cursorDocs = []
  hoisted.findFilters = []
})

afterEach(() => {
  vi.restoreAllMocks()
})

const baseFlags = { reportConsoleErrors: true, reportNetworkErrors: true }
const baseInput = (overrides: Partial<Parameters<typeof computeIssuesSummaryForRun>[0]> = {}) => ({
  runId: 'r-1',
  runDir: RUN_DIR,
  flags: baseFlags,
  ...overrides,
})

describe('computeIssuesSummaryForRun — short-circuit gates', () => {
  it('returns zero-counts immediately when BOTH template flags are off', async () => {
    hoisted.cursorDocs = [{ _id: 't-1', testName: 'a' }]
    const result = await computeIssuesSummaryForRun(
      baseInput({ flags: { reportConsoleErrors: false, reportNetworkErrors: false } }),
    )
    expect(result).toEqual({ testsInspected: 0, testsUpdated: 0, testsSkipped: 0 })
    // No work done: no loader calls, no DB writes.
    expect(hoisted.loadConsoleLog).not.toHaveBeenCalled()
    expect(hoisted.loadNetworkLog).not.toHaveBeenCalled()
    expect(hoisted.updateOne).not.toHaveBeenCalled()
  })

  it('still walks tests when at least one flag is on', async () => {
    hoisted.cursorDocs = [{ _id: 't-1', testName: 'a' }]
    hoisted.loadConsoleLog.mockReturnValueOnce({ entries: [{ kind: 'pageError' }], isGap: false })
    hoisted.computeIssuesSummary.mockReturnValueOnce({
      console: { errors: 0, warns: 0, pageErrors: 1 },
      network: { count: 0, severe: 0 },
    })
    const result = await computeIssuesSummaryForRun(
      baseInput({ flags: { reportConsoleErrors: true, reportNetworkErrors: false } }),
    )
    expect(result.testsInspected).toBe(1)
    expect(hoisted.loadConsoleLog).toHaveBeenCalledTimes(1)
    // Network-side loader stays untouched when its flag is off.
    expect(hoisted.loadNetworkLog).not.toHaveBeenCalled()
  })
})

describe('computeIssuesSummaryForRun — per-test walk', () => {
  it('updates each TestExecution with the computed summary', async () => {
    hoisted.cursorDocs = [
      { _id: 't-1', testName: 'login' },
      { _id: 't-2', testName: 'checkout' },
    ]
    hoisted.loadConsoleLog.mockReturnValue({ entries: [], isGap: false })
    hoisted.loadNetworkLog.mockReturnValue({ entries: [], isGap: false })
    const summary = {
      console: { errors: 1, warns: 0, pageErrors: 0 },
      network: { count: 2, severe: 1 },
    }
    hoisted.computeIssuesSummary.mockReturnValue(summary)

    const result = await computeIssuesSummaryForRun(baseInput())

    expect(result).toEqual({ testsInspected: 2, testsUpdated: 2, testsSkipped: 0 })
    expect(hoisted.updateOne).toHaveBeenCalledTimes(2)
    // Slice B3: full event lists land in the same write as the
    // summary so the Issues detail tab can lazy-load entries from
    // this doc without a second trace.zip walk. Empty arrays are
    // valid (signal captured, zero events) — distinct from the
    // absent-field case the "no signal" test below covers.
    expect(hoisted.updateOne).toHaveBeenNthCalledWith(
      1,
      { _id: 't-1' },
      { $set: { issuesSummary: summary, consoleLogEntries: [], networkLogEntries: [] } },
    )
    expect(hoisted.updateOne).toHaveBeenNthCalledWith(
      2,
      { _id: 't-2' },
      { $set: { issuesSummary: summary, consoleLogEntries: [], networkLogEntries: [] } },
    )
  })

  it('persists full per-event lists alongside the summary', async () => {
    // The Issues detail tab read path lazy-loads `consoleLogEntries`
    // / `networkLogEntries` from TestExecution — no second trace.zip
    // walk. This test pins that the helper writes the loader's
    // entries verbatim under those field names so the read path
    // can project them off the same doc.
    hoisted.cursorDocs = [{ _id: 't-1', testName: 'login' }]
    const consoleEntries = [
      { kind: 'pageError', message: 'boom', errorName: 'TypeError', relativeMs: -150 },
      { kind: 'console-error', message: 'oops', source: 'app.js:42', relativeMs: -80 },
    ]
    const networkEntries = [
      { method: 'GET', url: '/api/users', status: 500, durationMs: 12, relativeMs: -200, pending: false },
    ]
    hoisted.loadConsoleLog.mockReturnValueOnce({ entries: consoleEntries, isGap: false })
    hoisted.loadNetworkLog.mockReturnValueOnce({ entries: networkEntries, isGap: false })
    const summary = {
      console: { errors: 1, warns: 0, pageErrors: 1 },
      network: { count: 1, severe: 1 },
    }
    hoisted.computeIssuesSummary.mockReturnValueOnce(summary)

    await computeIssuesSummaryForRun(baseInput())

    expect(hoisted.updateOne).toHaveBeenCalledOnce()
    expect(hoisted.updateOne).toHaveBeenCalledWith(
      { _id: 't-1' },
      {
        $set: {
          issuesSummary: summary,
          consoleLogEntries: consoleEntries,
          networkLogEntries: networkEntries,
        },
      },
    )
  })

  it('clears a side-specific entries field when its loader returned undefined (one-sided capture)', async () => {
    // Network flag off (or env-var disabled), only console loader
    // ran. The write must NOT include `networkLogEntries: undefined`
    // — that would set the field to literal undefined in Mongo and
    // shadow the absent-means-no-capture rendering rule. The field is
    // unset instead, so a list an earlier run of the test left (a heal
    // check re-runs every test) never sits beside this run's counts.
    hoisted.cursorDocs = [{ _id: 't-1', testName: 'a' }]
    const consoleEntries = [
      { kind: 'console-error', message: 'oops', relativeMs: -50 },
    ]
    hoisted.loadConsoleLog.mockReturnValueOnce({ entries: consoleEntries, isGap: false })
    hoisted.loadNetworkLog.mockReturnValueOnce(undefined)
    const summary = {
      console: { errors: 1, warns: 0, pageErrors: 0 },
      network: { count: 0, severe: 0 },
    }
    hoisted.computeIssuesSummary.mockReturnValueOnce(summary)

    await computeIssuesSummaryForRun(baseInput())

    expect(hoisted.updateOne).toHaveBeenCalledOnce()
    const [filter, update] = hoisted.updateOne.mock.calls[0]!
    expect(filter).toEqual({ _id: 't-1' })
    expect(update).toEqual({
      $set: {
        issuesSummary: summary,
        consoleLogEntries: consoleEntries,
      },
      $unset: { networkLogEntries: 1 },
    })
    // Critical: the key must be absent, not present-with-undefined.
    expect('networkLogEntries' in update.$set).toBe(false)
  })

  it('reads only the results a pass saved when given one, as after a heal check', async () => {
    await computeIssuesSummaryForRun(baseInput({ runPass: 'heal-2' }))
    expect(hoisted.findFilters).toEqual([{ runId: 'r-1', runPass: 'heal-2' }])
  })

  it("reads only one later data row's results when given its row", async () => {
    await computeIssuesSummaryForRun(baseInput({ dataRowIndex: 2 }))
    expect(hoisted.findFilters).toEqual([{ runId: 'r-1', dataRowIndex: 2 }])
  })

  it('reads every test in the run when given no names', async () => {
    await computeIssuesSummaryForRun(baseInput())
    expect(hoisted.findFilters).toEqual([{ runId: 'r-1' }])
  })

  it("clears an earlier run's summary and lists when this run gave no signal", async () => {
    // A heal check re-ran the test, and its trace gave nothing: the
    // first run's counts must not stay as if they were this run's.
    hoisted.cursorDocs = [{ _id: 't-1', testName: 'a', issuesSummary: { console: { errors: 2 } } }]
    hoisted.loadConsoleLog.mockReturnValue(undefined)
    hoisted.loadNetworkLog.mockReturnValue(undefined)
    hoisted.computeIssuesSummary.mockReturnValue(undefined)

    const result = await computeIssuesSummaryForRun(baseInput())

    expect(result).toEqual({ testsInspected: 1, testsUpdated: 0, testsSkipped: 1 })
    expect(hoisted.updateOne).toHaveBeenCalledWith(
      { _id: 't-1' },
      { $unset: { issuesSummary: 1, consoleLogEntries: 1, networkLogEntries: 1 } },
    )
  })

  it('skips the DB write when computeIssuesSummary returns undefined (no signal captured)', async () => {
    // Tests where BOTH loaders returned undefined (no trace.zip, no
    // anchor) → no signal → leave issuesSummary field absent on the
    // doc so the row pill reads silence. Distinct from "signal
    // captured but zero events" which DOES write a zeros summary.
    hoisted.cursorDocs = [{ _id: 't-orphan', testName: 'no-trace' }]
    hoisted.loadConsoleLog.mockReturnValue(undefined)
    hoisted.loadNetworkLog.mockReturnValue(undefined)
    hoisted.computeIssuesSummary.mockReturnValue(undefined)

    const result = await computeIssuesSummaryForRun(baseInput())

    expect(result).toEqual({ testsInspected: 1, testsUpdated: 0, testsSkipped: 1 })
    expect(hoisted.updateOne).not.toHaveBeenCalled()
  })

  it('logs and counts a per-test compute failure without aborting the run-level pass', async () => {
    // Defense-in-depth: one bad trace.zip shouldn't drop the
    // summary write on the dozens of other tests in the run. The
    // helper logs the bad test and continues.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    hoisted.cursorDocs = [
      { _id: 't-good', testName: 'good' },
      { _id: 't-bad', testName: 'bad' },
      { _id: 't-also-good', testName: 'also-good' },
    ]
    hoisted.loadConsoleLog
      .mockReturnValueOnce({ entries: [], isGap: false })
      .mockImplementationOnce(() => { throw new Error('zip corrupted') })
      .mockReturnValueOnce({ entries: [], isGap: false })
    hoisted.loadNetworkLog.mockReturnValue({ entries: [], isGap: false })
    hoisted.computeIssuesSummary.mockReturnValue({
      console: { errors: 0, warns: 0, pageErrors: 0 },
      network: { count: 0, severe: 0 },
    })

    const result = await computeIssuesSummaryForRun(baseInput())

    expect(result.testsInspected).toBe(3)
    expect(result.testsUpdated).toBe(2)
    expect(result.testsSkipped).toBe(1)
    expect(warnSpy).toHaveBeenCalledOnce()
    expect(warnSpy.mock.calls[0]![0]).toContain('runId=r-1')
    expect(warnSpy.mock.calls[0]![0]).toContain('testName=bad')
    // Good tests still get their write.
    expect(hoisted.updateOne).toHaveBeenCalledTimes(2)
  })

  it('passes loader tunables resolved once per run, not per test', async () => {
    // The resolvers (mocked above to return fixed values) are read
    // before the cursor loop; the loaders see the same window /
    // recent-count for every test in the run. Locking the call
    // shape catches a regression where the resolvers move inside
    // the per-test loop and drift mid-run.
    hoisted.cursorDocs = [
      { _id: 't-1', testName: 'a' },
      { _id: 't-2', testName: 'b' },
    ]
    hoisted.loadConsoleLog.mockReturnValue({ entries: [], isGap: false })
    hoisted.loadNetworkLog.mockReturnValue({ entries: [], isGap: false })
    hoisted.computeIssuesSummary.mockReturnValue({
      console: { errors: 0, warns: 0, pageErrors: 0 },
      network: { count: 0, severe: 0 },
    })

    await computeIssuesSummaryForRun(baseInput())

    // Both loaders called per test with the same tunables.
    expect(hoisted.loadConsoleLog).toHaveBeenCalledTimes(2)
    expect(hoisted.loadNetworkLog).toHaveBeenCalledTimes(2)
    const firstCallArgs = hoisted.loadConsoleLog.mock.calls[0]![0]
    const secondCallArgs = hoisted.loadConsoleLog.mock.calls[1]![0]
    expect(firstCallArgs.recentCount).toBe(secondCallArgs.recentCount)
    expect(firstCallArgs.recentWindowSeconds).toBe(secondCallArgs.recentWindowSeconds)
    expect(firstCallArgs.maxLines).toBe(secondCallArgs.maxLines)
    // testName changes per-iteration as expected.
    expect(firstCallArgs.testName).toBe('a')
    expect(secondCallArgs.testName).toBe('b')
  })
})

describe('computeIssuesSummaryForRun — empty run', () => {
  it('returns zero counters for a run with no TestExecutions', async () => {
    hoisted.cursorDocs = []
    const result = await computeIssuesSummaryForRun(baseInput())
    expect(result).toEqual({ testsInspected: 0, testsUpdated: 0, testsSkipped: 0 })
    expect(hoisted.updateOne).not.toHaveBeenCalled()
  })
})

describe('computeIssuesSummaryForRun — run-level cursor failure', () => {
  it('catches a cursor-iteration throw, logs once, returns partial counters', async () => {
    // Simulate a Mongo replica failover mid-iteration. The cursor
    // yields one good doc then throws on the next pull. The helper
    // must NOT rethrow — that breaks the "Never throws" contract
    // callers rely on. Partial counters (one test inspected +
    // updated before the throw) must be preserved.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    // Override the find mock for this test to return a cursor that
    // throws partway through. Restore is handled by the next beforeEach.
    const { TestExecution } = await import('@server/db/models/TestExecution.js')
    // `'find' as any` is the vitest escape hatch for spying on a
    // method whose static signature (Mongoose Model.find's overload
    // set) doesn't appear in `vi.spyOn`'s accepted-key union. `as any`
    // satisfies the overload AND keeps the returned MockInstance
    // generic open so `.mockReturnValueOnce` resolves — `as never`
    // (the original) collapsed it to MockInstance<never>.
    const findSpy = vi.spyOn(TestExecution, 'find' as any).mockReturnValueOnce({
      lean: () => ({
        cursor: () => ({
          async *[Symbol.asyncIterator]() {
            yield { _id: 't-1', testName: 'good' }
            throw new Error('cursor lost connection')
          },
        }),
      }),
    } as never)

    hoisted.loadConsoleLog.mockReturnValueOnce({ entries: [], isGap: false })
    hoisted.loadNetworkLog.mockReturnValueOnce({ entries: [], isGap: false })
    hoisted.computeIssuesSummary.mockReturnValueOnce({
      console: { errors: 1, warns: 0, pageErrors: 0 },
      network: { count: 0, severe: 0 },
    })

    const result = await computeIssuesSummaryForRun(baseInput())

    // The first doc was processed before the throw; the partial
    // counters reflect that.
    expect(result.testsInspected).toBe(1)
    expect(result.testsUpdated).toBe(1)
    // The throw was logged at the run scope with a message that
    // identifies the runId for log-correlation.
    expect(warnSpy).toHaveBeenCalled()
    const calls = warnSpy.mock.calls.flat()
    expect(calls.some((c) => typeof c === 'string' && c.includes('run-level cursor failed for runId=r-1'))).toBe(true)

    findSpy.mockRestore()
  })
})

describe('computeIssuesSummaryForRun — capture-on-all-tests + extract-then-delete', () => {
  it('passes the recorded trace path + wholeTest:true to the loaders', async () => {
    hoisted.cursorDocs = [
      { _id: 't-1', testName: 'login', status: 'passed', attachments: [{ name: 'trace', path: TRACE_PATH }] },
    ]
    hoisted.loadConsoleLog.mockReturnValue(undefined)
    hoisted.loadNetworkLog.mockReturnValue(undefined)
    hoisted.computeIssuesSummary.mockReturnValue(undefined)

    await computeIssuesSummaryForRun(baseInput())

    expect(hoisted.loadConsoleLog).toHaveBeenCalledWith(
      expect.objectContaining({ tracePath: TRACE_PATH, wholeTest: true }),
    )
    expect(hoisted.loadNetworkLog).toHaveBeenCalledWith(
      expect.objectContaining({ tracePath: TRACE_PATH, wholeTest: true }),
    )
  })

  it('deletes a PASSING test trace after extraction and strips the dangling attachment', async () => {
    hoisted.cursorDocs = [
      { _id: 't-1', testName: 'login', status: 'passed', attachments: [{ name: 'trace', path: TRACE_PATH }] },
    ]
    hoisted.loadNetworkLog.mockReturnValue({ entries: [{ status: 404 }], isGap: false })
    hoisted.computeIssuesSummary.mockReturnValue({ console: { errors: 0, warns: 0, pageErrors: 0 }, network: { count: 1, severe: 0 } })

    await computeIssuesSummaryForRun(baseInput())

    // Trace file removed before upload.
    expect(hoisted.rm).toHaveBeenCalledWith(runOutputDir(RUN_DIR), TRACE_PATH)
    // Dangling attachment pulled so the dashboard doesn't link a dead file.
    expect(hoisted.updateOne).toHaveBeenCalledWith(
      { _id: 't-1' },
      { $pull: { attachments: { name: 'trace' } } },
    )
  })

  it('KEEPS a FAILING test trace (diagnosis + the retention sweep handles it)', async () => {
    hoisted.cursorDocs = [
      { _id: 't-1', testName: 'login', status: 'failed', attachments: [{ name: 'trace', path: TRACE_PATH }] },
    ]
    hoisted.loadNetworkLog.mockReturnValue({ entries: [{ status: 500 }], isGap: false })
    hoisted.computeIssuesSummary.mockReturnValue({ console: { errors: 0, warns: 0, pageErrors: 0 }, network: { count: 1, severe: 1 } })

    await computeIssuesSummaryForRun(baseInput())

    expect(hoisted.rm).not.toHaveBeenCalled()
    // Only the issuesSummary write — no $pull.
    expect(hoisted.updateOne).toHaveBeenCalledTimes(1)
    expect(hoisted.updateOne).not.toHaveBeenCalledWith(expect.anything(), { $pull: expect.anything() })
  })

  it('prunes a passing trace even when there is NO signal (clean pass) — the fat trace is still dead weight', async () => {
    hoisted.cursorDocs = [
      { _id: 't-1', testName: 'login', status: 'passed', attachments: [{ name: 'trace', path: TRACE_PATH }] },
    ]
    hoisted.loadConsoleLog.mockReturnValue(undefined)
    hoisted.loadNetworkLog.mockReturnValue(undefined)
    hoisted.computeIssuesSummary.mockReturnValue(undefined)

    const result = await computeIssuesSummaryForRun(baseInput())

    expect(result.testsSkipped).toBe(1)
    expect(hoisted.rm).toHaveBeenCalledWith(runOutputDir(RUN_DIR), TRACE_PATH)
  })
})

describe('computeIssuesSummaryForRun — a heal check whose save failed', () => {
  const firstPassCounts = { console: { errors: 2, warns: 0, pageErrors: 0 }, network: { count: 1, severe: 0 } }
  const checkCounts = { console: { errors: 0, warns: 0, pageErrors: 0 }, network: { count: 0, severe: 0 } }
  const trace = { name: 'trace', path: TRACE_PATH }

  beforeEach(() => {
    // The check's trace, at the same path, is readable and gives other counts.
    hoisted.loadConsoleLog.mockReturnValue({ entries: [], isGap: false })
    hoisted.loadNetworkLog.mockReturnValue({ entries: [], isGap: false })
    hoisted.computeIssuesSummary.mockReturnValue(checkCounts)
  })

  // Playwright wrote the check's trace to the path the first pass's result
  // links to, but the check's save of the result failed.
  it("keeps a first-pass result's counts though the check's trace is at its link", async () => {
    hoisted.cursorDocs = [
      { _id: 't-1', testName: 'login', status: 'failed', runPass: 'first', issuesSummary: firstPassCounts, attachments: [trace] },
    ]

    const result = await computeIssuesSummaryForRun(baseInput({ runPass: 'heal-1' }))

    expect(result.testsInspected).toBe(0)
    expect(hoisted.loadConsoleLog).not.toHaveBeenCalled()
    expect(hoisted.updateOne).not.toHaveBeenCalled()
  })

  it('works the counts out again for a result the check saved', async () => {
    hoisted.cursorDocs = [
      { _id: 't-1', testName: 'login', status: 'failed', runPass: 'heal-1', issuesSummary: firstPassCounts, attachments: [trace] },
    ]

    await computeIssuesSummaryForRun(baseInput({ runPass: 'heal-1' }))

    expect(hoisted.updateOne).toHaveBeenCalledWith({ _id: 't-1' }, expect.objectContaining({ $set: expect.objectContaining({ issuesSummary: checkCounts }) }))
  })

  // Two checks: heal-1 saves the result and it is counted from heal-1's
  // trace; heal-2 re-runs it, writes its trace to the same path, and its
  // save fails, so the saved result is still heal-1's.
  it("keeps the counts of the last check whose save worked, after a later check's save fails", async () => {
    hoisted.cursorDocs = [
      { _id: 't-1', testName: 'login', status: 'failed', runPass: 'heal-1', issuesSummary: firstPassCounts, attachments: [trace] },
    ]
    await computeIssuesSummaryForRun(baseInput({ runPass: 'heal-1' }))

    const secondCheckCounts = { console: { errors: 5, warns: 0, pageErrors: 0 }, network: { count: 0, severe: 0 } }
    hoisted.computeIssuesSummary.mockReturnValue(secondCheckCounts)
    await computeIssuesSummaryForRun(baseInput({ runPass: 'heal-2' }))

    expect(hoisted.updateOne).toHaveBeenCalledTimes(1)
    expect(hoisted.updateOne).toHaveBeenCalledWith({ _id: 't-1' }, expect.objectContaining({ $set: expect.objectContaining({ issuesSummary: checkCounts }) }))
  })

  // Every copy of the test waited on one that failed, so none started in
  // the next check. The reporter saves it as skipped at the end of that
  // check, stamped with its pass, with no trace.
  it('clears the counts of a test none of whose copies started in the next check', async () => {
    hoisted.cursorDocs = [
      { _id: 't-1', testName: 'login', status: 'skipped', runPass: 'heal-2', issuesSummary: checkCounts },
    ]
    hoisted.loadConsoleLog.mockReturnValue(undefined)
    hoisted.loadNetworkLog.mockReturnValue(undefined)
    hoisted.computeIssuesSummary.mockReturnValue(undefined)

    await computeIssuesSummaryForRun(baseInput({ runPass: 'heal-2' }))

    expect(hoisted.updateOne).toHaveBeenCalledWith({ _id: 't-1' }, { $unset: { issuesSummary: 1, consoleLogEntries: 1, networkLogEntries: 1 } })
  })
})
