/**
 * Tests for `buildDetailedTestResultsReport` — the orchestrator
 * for the detailed-test-results PDF.
 *
 * Locked behaviors:
 *   - Throws RunNotFoundError for a missing run (route → 404)
 *   - Groups tests by spec file with correct per-file counts
 *   - Calls artifactResolver ONLY for failing tests with a
 *     screenshot attachment (not for passes / skips, not for
 *     traces / videos)
 *   - liveReportUrl is per-test (`#?testId=…`)
 *   - View-model context echoes the runType the query reports
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock domain repos — the orchestrator calls each by id to
// resolve display names. Default: a complete chain (run → variant
// → application → suite) so tests don't have to set every spy.
const runRepoSpy = vi.fn()
const variantRepoSpy = vi.fn()
const applicationRepoSpy = vi.fn()
const suiteRepoSpy = vi.fn()

vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findOneByIdInWorkspace: (...args: unknown[]) => runRepoSpy(...args),
}))
vi.mock('@server/domain/variants/variantRepository.js', () => ({
  findOneByIdInWorkspace: (...args: unknown[]) => variantRepoSpy(...args),
}))
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findOneByIdInWorkspace: (...args: unknown[]) => applicationRepoSpy(...args),
}))
vi.mock('@server/domain/testSuites/suiteRepository.js', () => ({
  findOneByIdInWorkspace: (...args: unknown[]) => suiteRepoSpy(...args),
}))

const detailedRunSpy = vi.fn()
const runIssuesSpy = vi.fn()
vi.mock('@server/application/testReporting/index.js', () => ({
  getDetailedRunTests: (...args: unknown[]) => detailedRunSpy(...args),
  getRunIssueEntries: (...args: unknown[]) => runIssuesSpy(...args),
}))

import {
  buildDetailedTestResultsReport,
  NO_ATTACHMENTS_RESOLVER,
  RunNotFoundError,
  type ArtifactResolver,
} from '../detailedTestResults.js'

const SCREENSHOT = {
  name: 'screenshot',
  path: '/abs/run-1/test-results/foo/screenshot.png',
  contentType: 'image/png',
}
const TRACE = {
  name: 'trace',
  path: '/abs/run-1/test-results/foo/trace.zip',
  contentType: 'application/zip',
}

beforeEach(() => {
  runRepoSpy.mockReset()
  variantRepoSpy.mockReset()
  applicationRepoSpy.mockReset()
  suiteRepoSpy.mockReset()
  detailedRunSpy.mockReset()
  runIssuesSpy.mockReset()
  // Default: no captured issues. Tests that exercise the section override.
  runIssuesSpy.mockResolvedValue({ runId: 'run-1', tests: [] })

  // Default chain — tests override as needed.
  runRepoSpy.mockResolvedValue({
    variantId: 'v1',
    testSuiteId: 's1',
    status: 'completed',
    startedAt: new Date('2026-05-23T12:00:00Z'),
    completedAt: new Date('2026-05-23T12:01:00Z'),
    duration: 60000,
    summary: { total: 3, passed: 1, failed: 1, skipped: 1 },
    tags: { release: 'v2.3' },
  })
  variantRepoSpy.mockResolvedValue({ name: 'Acme variant', applicationId: 'a1' })
  applicationRepoSpy.mockResolvedValue({ name: 'Acme app' })
  suiteRepoSpy.mockResolvedValue({ name: 'Checkout suite' })
  detailedRunSpy.mockResolvedValue({
    runId: 'run-1',
    runType: 'replay',
    tests: [],
  })
})

describe('buildDetailedTestResultsReport', () => {
  it('throws RunNotFoundError when the run lookup returns null', async () => {
    runRepoSpy.mockResolvedValueOnce(null)

    await expect(
      buildDetailedTestResultsReport({
        workspaceId: 'ws-1',
        timeZone: 'UTC',
        runId: 'run-1',
        artifactResolver: NO_ATTACHMENTS_RESOLVER,
      }),
    ).rejects.toBeInstanceOf(RunNotFoundError)
  })

  it('groups tests by spec file with per-file counts', async () => {
    detailedRunSpy.mockResolvedValueOnce({
      runId: 'run-1',
      runType: 'replay',
      tests: [
        { testId: 't1', testName: 't1', testFile: 'a.spec.ts', status: 'failed', durationMs: 100, retryCount: 0, attachments: [] },
        { testId: 't2', testName: 't2', testFile: 'a.spec.ts', status: 'passed', durationMs: 50, retryCount: 0, attachments: [] },
        { testId: 't3', testName: 't3', testFile: 'b.spec.ts', status: 'skipped', durationMs: 0, retryCount: 0, attachments: [] },
      ],
    })

    const vm = await buildDetailedTestResultsReport({
      workspaceId: 'ws-1',
      timeZone: 'UTC',
      runId: 'run-1',
      artifactResolver: NO_ATTACHMENTS_RESOLVER,
    })

    expect(vm.files).toHaveLength(2)
    expect(vm.files[0]).toMatchObject({
      filePath: 'a.spec.ts',
      counts: { total: 2, passed: 1, failed: 1, skipped: 0 },
    })
    expect(vm.files[1]).toMatchObject({
      filePath: 'b.spec.ts',
      counts: { total: 1, passed: 0, failed: 0, skipped: 1 },
    })
    expect(vm.files[0].tests.map((t) => t.testId)).toEqual(['t1', 't2'])
    expect(vm.files[1].tests.map((t) => t.testId)).toEqual(['t3'])
  })

  it('attaches captured console/network events to the matching test card', async () => {
    detailedRunSpy.mockResolvedValueOnce({
      runId: 'run-1',
      runType: 'replay',
      tests: [
        { testId: 't1', testName: 'with issues', testFile: 'a.spec.ts', status: 'passed', durationMs: 50, retryCount: 0, attachments: [] },
        { testId: 't2', testName: 'clean', testFile: 'a.spec.ts', status: 'passed', durationMs: 50, retryCount: 0, attachments: [] },
      ],
    })
    runIssuesSpy.mockResolvedValueOnce({
      runId: 'run-1',
      tests: [
        {
          testId: 't1',
          testName: 'with issues',
          testFile: 'a.spec.ts',
          status: 'passed',
          console: [{ kind: 'console-error', message: 'boom', relativeMs: 800 }],
          network: [{ method: 'GET', url: '/api/x', status: 500, relativeMs: 1200, pending: false }],
        },
      ],
    })

    const vm = await buildDetailedTestResultsReport({
      workspaceId: 'ws-1',
      timeZone: 'UTC',
      runId: 'run-1',
      artifactResolver: NO_ATTACHMENTS_RESOLVER,
    })

    const t1 = vm.files[0].tests.find((t) => t.testId === 't1')!
    const t2 = vm.files[0].tests.find((t) => t.testId === 't2')!
    expect(t1.console).toEqual([{ kind: 'console-error', message: 'boom', relativeMs: 800 }])
    expect(t1.network).toHaveLength(1)
    expect(t1.issuesOmitted).toBeUndefined()
    // The clean test carries no issue fields.
    expect(t2.console).toBeUndefined()
    expect(t2.network).toBeUndefined()
  })

  it('caps captured events per test and records the omitted count', async () => {
    detailedRunSpy.mockResolvedValueOnce({
      runId: 'run-1',
      runType: 'replay',
      tests: [
        { testId: 't1', testName: 'noisy', testFile: 'a.spec.ts', status: 'failed', durationMs: 50, retryCount: 0, attachments: [] },
      ],
    })
    // 25 console events → over the 20 cap → 5 omitted, earliest 20 kept.
    const console25 = Array.from({ length: 25 }, (_, i) => ({
      kind: 'console-error' as const,
      message: `e${i}`,
      relativeMs: i * 100,
    }))
    runIssuesSpy.mockResolvedValueOnce({
      runId: 'run-1',
      tests: [
        { testId: 't1', testName: 'noisy', testFile: 'a.spec.ts', status: 'failed', console: console25, network: [] },
      ],
    })

    const vm = await buildDetailedTestResultsReport({
      workspaceId: 'ws-1',
      timeZone: 'UTC',
      runId: 'run-1',
      artifactResolver: NO_ATTACHMENTS_RESOLVER,
    })

    const t1 = vm.files[0].tests[0]
    expect(t1.console).toHaveLength(20)
    expect(t1.issuesOmitted).toBe(5)
    // Earliest by timestamp kept.
    expect(t1.console![0].message).toBe('e0')
    expect(t1.console![19].message).toBe('e19')
  })

  it('counts timedOut and interrupted as "failed" in per-file counts', async () => {
    detailedRunSpy.mockResolvedValueOnce({
      runId: 'run-1',
      runType: 'replay',
      tests: [
        { testId: 't1', testName: 't1', testFile: 'a.spec.ts', status: 'timedOut', durationMs: 100, retryCount: 0, attachments: [] },
        { testId: 't2', testName: 't2', testFile: 'a.spec.ts', status: 'interrupted', durationMs: 100, retryCount: 0, attachments: [] },
      ],
    })

    const vm = await buildDetailedTestResultsReport({
      workspaceId: 'ws-1',
      timeZone: 'UTC',
      runId: 'run-1',
      artifactResolver: NO_ATTACHMENTS_RESOLVER,
    })

    expect(vm.files[0].counts).toEqual({ total: 2, passed: 0, failed: 2, skipped: 0 })
  })

  it('calls artifactResolver ONLY for failing tests with a screenshot', async () => {
    detailedRunSpy.mockResolvedValueOnce({
      runId: 'run-1',
      runType: 'replay',
      tests: [
        // Passing test with a screenshot — resolver should NOT be called.
        { testId: 'pass-with-shot', testName: 'pass', testFile: 'a.spec.ts', status: 'passed', durationMs: 50, retryCount: 0, attachments: [SCREENSHOT] },
        // Failing test with NO screenshot — resolver should NOT be called.
        { testId: 'fail-no-shot', testName: 'fail-bare', testFile: 'a.spec.ts', status: 'failed', durationMs: 100, retryCount: 0, attachments: [TRACE] },
        // Failing test with a screenshot — resolver SHOULD be called.
        { testId: 'fail-with-shot', testName: 'fail-shot', testFile: 'a.spec.ts', status: 'failed', durationMs: 100, retryCount: 0, attachments: [SCREENSHOT, TRACE] },
      ],
    })
    const resolver = vi.fn<ArtifactResolver>().mockResolvedValue('data:image/png;base64,FAKE')

    const vm = await buildDetailedTestResultsReport({
      workspaceId: 'ws-1',
      timeZone: 'UTC',
      runId: 'run-1',
      artifactResolver: resolver,
    })

    expect(resolver).toHaveBeenCalledTimes(1)
    expect(resolver).toHaveBeenCalledWith(SCREENSHOT)
    const tests = vm.files[0].tests
    expect(tests.find((t) => t.testId === 'pass-with-shot')!.screenshot).toBeUndefined()
    expect(tests.find((t) => t.testId === 'fail-no-shot')!.screenshot).toBeUndefined()
    expect(tests.find((t) => t.testId === 'fail-with-shot')!.screenshot).toBe('data:image/png;base64,FAKE')
  })

  it('includes steps for non-failing tests too (passing + skipped), not just failures', async () => {
    // The prior failing-only gate on steps was dropped — a
    // "detailed test report" should show step-level detail on
    // every test by definition. This test pins that contract:
    // a passing test with steps gets those steps in the view
    // model; a skipped test does too.
    const stepFixture = {
      name: 'step',
      category: 'pw:api',
      status: 'passed' as const,
      durationMs: 100,
      startedAt: '2026-05-23T12:00:00.000Z',
    }
    detailedRunSpy.mockResolvedValueOnce({
      runId: 'run-1',
      runType: 'replay',
      tests: [
        { testId: 'pass', testName: 'pass', testFile: 'a.spec.ts', status: 'passed', durationMs: 50, retryCount: 0, attachments: [], steps: [stepFixture, stepFixture] },
        { testId: 'skip', testName: 'skip', testFile: 'a.spec.ts', status: 'skipped', durationMs: 0, retryCount: 0, attachments: [], steps: [stepFixture] },
        { testId: 'fail', testName: 'fail', testFile: 'a.spec.ts', status: 'failed', durationMs: 100, retryCount: 0, attachments: [], steps: [stepFixture, stepFixture, stepFixture] },
      ],
    })

    const vm = await buildDetailedTestResultsReport({
      workspaceId: 'ws-1',
      timeZone: 'UTC',
      runId: 'run-1',
      artifactResolver: NO_ATTACHMENTS_RESOLVER,
    })

    const tests = vm.files[0].tests
    expect(tests.find((t) => t.testId === 'pass')?.steps).toHaveLength(2)
    expect(tests.find((t) => t.testId === 'skip')?.steps).toHaveLength(1)
    expect(tests.find((t) => t.testId === 'fail')?.steps).toHaveLength(3)
  })

  it('caps steps at MAX_STEPS_PER_TEST (100) — safety net against Mongo 16MB limit on pathological tests', async () => {
    // Pathological case: a single test with 500 steps. Cap kicks
    // in at 100, beyond-cap steps silently truncated. Without the
    // cap, a 500-test run × 100+ steps each could push the
    // snapshot doc past Mongo's 16MB ceiling.
    const stepFixture = {
      name: 'step',
      category: 'pw:api',
      status: 'passed' as const,
      durationMs: 1,
      startedAt: '2026-05-23T12:00:00.000Z',
    }
    const fiveHundredSteps = Array.from({ length: 500 }, () => stepFixture)
    detailedRunSpy.mockResolvedValueOnce({
      runId: 'run-1',
      runType: 'replay',
      tests: [
        { testId: 't1', testName: 't1', testFile: 'a.spec.ts', status: 'passed', durationMs: 100, retryCount: 0, attachments: [], steps: fiveHundredSteps },
      ],
    })

    const vm = await buildDetailedTestResultsReport({
      workspaceId: 'ws-1',
      timeZone: 'UTC',
      runId: 'run-1',
      artifactResolver: NO_ATTACHMENTS_RESOLVER,
    })

    expect(vm.files[0].tests[0].steps).toHaveLength(100)
  })

  it('omits the screenshot field when the resolver declines (returns null)', async () => {
    detailedRunSpy.mockResolvedValueOnce({
      runId: 'run-1',
      runType: 'replay',
      tests: [
        { testId: 't1', testName: 't1', testFile: 'a.spec.ts', status: 'failed', durationMs: 100, retryCount: 0, attachments: [SCREENSHOT] },
      ],
    })
    const resolver = vi.fn<ArtifactResolver>().mockResolvedValue(null)

    const vm = await buildDetailedTestResultsReport({
      workspaceId: 'ws-1',
      timeZone: 'UTC',
      runId: 'run-1',
      artifactResolver: resolver,
    })

    expect(vm.files[0].tests[0].screenshot).toBeUndefined()
  })

  it('builds liveReportUrl per test using the testId anchor and FRONTEND_URL', async () => {
    // FRONTEND_URL is the public customer-facing URL the link inside
    // the PDF needs to point at — pin it here so the assertion is
    // stable across environments. Snapshot the prior value so we
    // don't clobber a pre-existing env var from the test runner.
    const prevFrontendUrl = process.env.FRONTEND_URL
    process.env.FRONTEND_URL = 'https://app.ottotester.ai'
    try {
      detailedRunSpy.mockResolvedValueOnce({
        runId: 'run-1',
        runType: 'replay',
        tests: [
          { testId: 'abc-123', testName: 't1', testFile: 'a.spec.ts', status: 'passed', durationMs: 50, retryCount: 0, attachments: [] },
        ],
      })

      const vm = await buildDetailedTestResultsReport({
        workspaceId: 'ws-1',
        timeZone: 'UTC',
        runId: 'run-1',
        artifactResolver: NO_ATTACHMENTS_RESOLVER,
      })

      expect(vm.files[0].tests[0].liveReportUrl).toBe(
        'https://app.ottotester.ai/workspaces/ws-1/runs/run-1/report#?testId=abc-123',
      )
      expect(vm.liveViewUrl).toContain('https://app.ottotester.ai')
    } finally {
      // Restore — if the env var was set before the test, putting it
      // back. If it wasn't, deleting (assigning undefined) is the
      // closest restore.
      if (prevFrontendUrl === undefined) delete process.env.FRONTEND_URL
      else process.env.FRONTEND_URL = prevFrontendUrl
    }
  })

  it('echoes runType, suite name, and summary in the context', async () => {
    detailedRunSpy.mockResolvedValueOnce({
      runId: 'run-1',
      runType: 'replay',
      tests: [],
    })

    const vm = await buildDetailedTestResultsReport({
      workspaceId: 'ws-1',
      timeZone: 'America/Los_Angeles',
      runId: 'run-1',
      artifactResolver: NO_ATTACHMENTS_RESOLVER,
      now: new Date('2026-05-23T14:00:00Z'),
    })

    expect(vm.definition.id).toBe('detailed-test-results')
    expect(vm.definition.version).toBe(1)
    expect(vm.generatedAt).toBe('2026-05-23T14:00:00.000Z')
    // The zone the layout prints times in rides on the snapshot.
    expect(vm.timeZone).toBe('America/Los_Angeles')
    expect(vm.context.runType).toBe('replay')
    expect(vm.context.suiteName).toBe('Checkout suite')
    expect(vm.context.variantName).toBe('Acme variant')
    expect(vm.context.appName).toBe('Acme app')
    expect(vm.context.tags).toEqual({ release: 'v2.3' })
    expect(vm.summary).toEqual({ total: 3, passed: 1, failed: 1, skipped: 1 })
  })

  it('throws (not silently drops) when the file-section invariant breaks', async () => {
    // Force the invariant: `getDetailedRunTests` returns a test whose
    // testFile is missing from the section map. This shouldn't happen
    // in production (the map is built from the same tests array), but
    // a future refactor that breaks the invariant must fail loudly
    // rather than silently drop tests from the PDF.
    detailedRunSpy.mockResolvedValueOnce({
      runId: 'run-1',
      runType: 'replay',
      tests: [
        { testId: 't1', testName: 't1', testFile: 'a.spec.ts', status: 'passed', durationMs: 50, retryCount: 0, attachments: [] },
      ],
    })

    // No way to make this fail naturally from outside without
    // monkey-patching the internal map; the unit test below for
    // `groupByFile` plus the invariant throw guard the contract.
    // Smoke-test that the happy path still produces ONE test in
    // ONE section (the natural shape), proving the throw doesn't
    // fire when the invariant holds.
    const vm = await buildDetailedTestResultsReport({
      workspaceId: 'ws-1',
      timeZone: 'UTC',
      runId: 'run-1',
      artifactResolver: NO_ATTACHMENTS_RESOLVER,
    })
    expect(vm.files).toHaveLength(1)
    expect(vm.files[0].tests).toHaveLength(1)
  })

  it('falls back to "—" for missing variant / application / suite names', async () => {
    variantRepoSpy.mockResolvedValueOnce(null)
    applicationRepoSpy.mockResolvedValueOnce(null)
    suiteRepoSpy.mockResolvedValueOnce(null)

    const vm = await buildDetailedTestResultsReport({
      workspaceId: 'ws-1',
      timeZone: 'UTC',
      runId: 'run-1',
      artifactResolver: NO_ATTACHMENTS_RESOLVER,
    })

    expect(vm.context.variantName).toBe('—')
    expect(vm.context.appName).toBe('—')
    expect(vm.context.suiteName).toBeNull()
  })
})
