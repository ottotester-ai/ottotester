/**
 * Tests for the results reporter.
 *
 * Covers the pure helpers (flattenSteps, truncateSteps, mapTestStatus,
 * buildTestExecutionDoc, updateCountersForTest) directly with mocked
 * Playwright TestCase / TestStep shapes. The reporter class itself is
 * exercised against a stand-in for the server it saves through (the
 * global `fetch`, stubbed at file scope), so no server or database is
 * needed to test the orchestration logic.
 *
 * The bundle a run loads (`resultsReporterSource()`) is checked for how
 * Playwright loads it and what it needs at run time. The saves tests run
 * the bundle's behavior case by case.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type {
  TestCase,
  TestResult,
  TestStep,
  FullResult,
  FullConfig,
  Suite,
} from '@playwright/test/reporter'
import { resultKeyOf, runRelativeFile } from '@server/infrastructure/playwright/resultKey.js'

// ── A stand-in for the server the reporter saves through ─────────
// The reporter posts each result and the run's totals to the results
// route with the global `fetch`. The stand-in answers like the route and
// records what was sent: `createSpy` gets each result as the document it
// would write (`$setOnInsert` merged with `$set`), and a rejection from it
// comes back as the route's refusal of that one save. `updateOneSpy`
// counts the totals saves and `summaryUpdateSetSpy` gets their `$set`.
const updateOneSpy = vi.fn(async () => ({ acknowledged: true, modifiedCount: 1 }))
const summaryUpdateSetSpy = vi.fn<(set: Record<string, unknown>) => void>()
const createSpy = vi.fn(async (doc: unknown) => doc)
/** Each save posted: its address and the token it carried. */
const posted: Array<{ url: string; authorization: string | undefined }> = []
const fetchStub = vi.fn(async (url: string | URL, init?: RequestInit): Promise<Response> => {
  posted.push({ url: String(url), authorization: (init?.headers as Record<string, string> | undefined)?.authorization })
  const body = JSON.parse(String(init?.body)) as { update: { $set: Record<string, unknown>; $setOnInsert?: Record<string, unknown> } }
  if (String(url).endsWith('/results/totals')) {
    summaryUpdateSetSpy(body.update.$set)
    await updateOneSpy()
    return new Response(null, { status: 204 })
  }
  try {
    await createSpy({ ...body.update.$setOnInsert, ...body.update.$set })
  } catch (err) {
    return Response.json({ error: 'invalid', message: (err as Error).message }, { status: 422 })
  }
  return new Response(null, { status: 204 })
})
vi.stubGlobal('fetch', fetchStub)

const {
  ResultsReporter,
  buildTestExecutionDoc,
  flattenSteps,
  truncateSteps,
  truncateString,
  mapTestStatus,
  emptyRunCounters,
  updateCountersForTest,
  STEP_TRUNCATION_THRESHOLD,
  STEP_TRUNCATION_HEAD,
  STEP_TRUNCATION_TAIL,
  TRUNCATION_MARKER_CATEGORY,
  MAX_ERROR_MESSAGE_BYTES,
  MAX_STEP_ERROR_BYTES,
  computeIssuesSummary,
  resultsUrl,
} = await import('@server/infrastructure/playwright/resultsReporter.js')

// ── Test fixtures ─────────────────────────────────────────────────

function makeStep(overrides: Partial<TestStep> = {}): TestStep {
  return {
    title: 'page.click(button)',
    category: 'pw:api',
    duration: 10,
    startTime: new Date('2026-05-11T10:00:00Z'),
    steps: [],
    titlePath: () => ['root', 'page.click(button)'],
    annotations: [],
    attachments: [],
    ...overrides,
  } as unknown as TestStep
}

function makeNestedSteps(): TestStep[] {
  // root1
  //   ├── child1a
  //   │     └── grandchild1aA
  //   └── child1b
  // root2
  const grandchild1aA = makeStep({ title: 'grandchild1aA', category: 'expect', steps: [] })
  const child1a = makeStep({ title: 'child1a', category: 'test.step', steps: [grandchild1aA] })
  const child1b = makeStep({ title: 'child1b', category: 'pw:api', steps: [] })
  const root1 = makeStep({ title: 'root1', category: 'test.step', steps: [child1a, child1b] })
  const root2 = makeStep({ title: 'root2', category: 'expect', steps: [] })
  return [root1, root2]
}

function makeResult(overrides: Partial<TestResult> = {}): TestResult {
  return {
    duration: 1234,
    retry: 0,
    startTime: new Date('2026-05-11T10:00:00Z'),
    status: 'passed',
    steps: [],
    errors: [],
    stderr: [],
    stdout: [],
    annotations: [],
    attachments: [],
    parallelIndex: 0,
    workerIndex: 0,
    ...overrides,
  } as unknown as TestResult
}

function makeTest(overrides: Partial<TestCase> = {}, outcome: 'expected' | 'flaky' | 'unexpected' | 'skipped' = 'expected'): TestCase {
  return {
    title: 'test 1',
    id: 't1',
    location: { file: '/runs/r1/tests/a.spec.ts', line: 1, column: 1 },
    annotations: [],
    expectedStatus: 'passed',
    repeatEachIndex: 0,
    results: [],
    retries: 0,
    tags: [],
    timeout: 30000,
    type: 'test',
    ok: () => true,
    outcome: () => outcome,
    titlePath: () => ['root', 'test 1'],
    parent: {} as Suite,
    ...overrides,
  } as unknown as TestCase
}

// testScriptId manifest — per-test scratch file the reporter
// reads at construction. Each test gets a fresh temp file so we can
// vary the contents to exercise miss / malformed / unreadable
// branches without bleeding state across tests.
let manifestPath: string

/** Write a manifest (or write garbage / delete the file) to control
 * the reporter's manifest load path in tests. Entries are given by title,
 * for tests at `makeTest`'s file, and written by file and title as a run
 * writes them. The reporter is never begun in these cases, so it reads a
 * test's file from where it runs, as Playwright starts it in the run
 * folder; the key is taken from there too. */
function writeManifest(contents: Record<string, string> | string | null): void {
  if (contents === null) {
    // Test wants the path env var to point at a non-existent file.
    if (fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath)
    return
  }
  const file = runRelativeFile(process.cwd(), '/runs/r1/tests/a.spec.ts')
  const payload = typeof contents === 'string'
    ? contents
    : JSON.stringify(Object.fromEntries(Object.entries(contents).map(([title, id]) => [resultKeyOf(file, title), id])))
  fs.writeFileSync(manifestPath, payload)
}

beforeEach(() => {
  createSpy.mockClear()
  updateOneSpy.mockClear()
  summaryUpdateSetSpy.mockClear()
  fetchStub.mockClear()
  posted.length = 0
  // Default manifest covers the `makeTest()` fixture's title ('test 1')
  // so the common-path tests can just instantiate the reporter and
  // expect a successful write. Tests that exercise miss / malformed
  // overwrite via `writeManifest(...)`.
  manifestPath = path.join(os.tmpdir(), `ottotester-manifest-${Date.now()}-${Math.random()}.json`)
  writeManifest({ 'test 1': 'script-1', 'test 2': 'script-2', flaky: 'script-flaky' })
  process.env.OTTOTESTER_WORKSPACE_ID = 'ws-1'
  process.env.OTTOTESTER_VARIANT_ID = 'v-1'
  process.env.OTTOTESTER_RUN_ID = 'r-1'
  process.env.OTTOTESTER_RUN_TYPE = 'replay'
  process.env.OTTOTESTER_MANIFEST_PATH = manifestPath
  process.env.OTTOTESTER_BACKEND_URL = 'http://backend.test:3000/'
  process.env.OTTOTESTER_RUN_TOKEN = 'a'.repeat(64)
})

afterEach(() => {
  delete process.env.OTTOTESTER_WORKSPACE_ID
  delete process.env.OTTOTESTER_VARIANT_ID
  delete process.env.OTTOTESTER_RUN_ID
  delete process.env.OTTOTESTER_RUN_TYPE
  delete process.env.OTTOTESTER_MANIFEST_PATH
  delete process.env.OTTOTESTER_BACKEND_URL
  delete process.env.OTTOTESTER_RUN_TOKEN
  // Best-effort cleanup of the per-test manifest scratch file.
  try { if (manifestPath && fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath) } catch { /* ignore */ }
})

// ── Pure helpers ──────────────────────────────────────────────────

describe('truncateString', () => {
  it('passes through short strings unchanged', () => {
    expect(truncateString('hello', 100)).toBe('hello')
  })

  it('truncates long strings with the suffix marker', () => {
    const out = truncateString('a'.repeat(200), 100)
    expect(out.startsWith('a'.repeat(100))).toBe(true)
    expect(out.endsWith('[truncated]')).toBe(true)
  })

  it('returns empty input unchanged', () => {
    expect(truncateString('', 100)).toBe('')
  })
})

describe('mapTestStatus', () => {
  it('passes through every Playwright status', () => {
    expect(mapTestStatus('passed')).toBe('passed')
    expect(mapTestStatus('failed')).toBe('failed')
    expect(mapTestStatus('skipped')).toBe('skipped')
    expect(mapTestStatus('timedOut')).toBe('timedOut')
    expect(mapTestStatus('interrupted')).toBe('interrupted')
  })
})

describe('flattenSteps', () => {
  it('returns empty array for empty input', () => {
    expect(flattenSteps([])).toEqual([])
  })

  it('flattens a single root step to one entry with no parent', () => {
    const step = makeStep({ title: 'one' })
    const flat = flattenSteps([step])
    expect(flat).toHaveLength(1)
    expect(flat[0].name).toBe('one')
    expect(flat[0].parentStepIndex).toBeUndefined()
  })

  it('preserves nested parentStepIndex linkage', () => {
    const flat = flattenSteps(makeNestedSteps())
    // Order: root1, child1a, grandchild1aA, child1b, root2
    expect(flat.map(s => s.name)).toEqual([
      'root1', 'child1a', 'grandchild1aA', 'child1b', 'root2',
    ])
    // root1 — no parent
    expect(flat[0].parentStepIndex).toBeUndefined()
    // child1a — parent = root1 (index 0)
    expect(flat[1].parentStepIndex).toBe(0)
    // grandchild1aA — parent = child1a (index 1)
    expect(flat[2].parentStepIndex).toBe(1)
    // child1b — parent = root1 (index 0)
    expect(flat[3].parentStepIndex).toBe(0)
    // root2 — no parent
    expect(flat[4].parentStepIndex).toBeUndefined()
  })

  it('maps step.error.message into errorMessage and marks status failed', () => {
    const step = makeStep({
      title: 'failing step',
      error: { message: 'expected true, got false', stack: '...' },
    })
    const flat = flattenSteps([step])
    expect(flat[0].status).toBe('failed')
    expect(flat[0].errorMessage).toContain('expected true')
  })

  it('truncates long step error messages to MAX_STEP_ERROR_BYTES', () => {
    const longMsg = 'x'.repeat(MAX_STEP_ERROR_BYTES + 500)
    const step = makeStep({ title: 'long error', error: { message: longMsg } })
    const flat = flattenSteps([step])
    expect(flat[0].errorMessage).toBeDefined()
    expect(flat[0].errorMessage!.length).toBeLessThan(longMsg.length)
    expect(flat[0].errorMessage!.endsWith('[truncated]')).toBe(true)
  })

  it('passes through Playwright step categories verbatim', () => {
    const categories = ['test.step', 'expect', 'fixture', 'pw:api', 'hook', 'attach']
    const steps = categories.map(c => makeStep({ category: c }))
    const flat = flattenSteps(steps)
    expect(flat.map(s => s.category)).toEqual(categories)
  })
})

describe('truncateSteps', () => {
  it('returns input unchanged when at-or-below threshold', () => {
    const flat = flattenSteps([makeStep()])
    expect(truncateSteps(flat)).toBe(flat)
  })

  it('returns input unchanged at exactly the threshold', () => {
    // Synthesize 200 flat step entries (already-flattened shape).
    const at = Array.from({ length: STEP_TRUNCATION_THRESHOLD }, (_, i) => ({
      name: `s${i}`,
      category: 'pw:api',
      status: 'passed' as const,
      durationMs: 1,
      startedAt: new Date(2026, 0, 1, 0, 0, i),
    }))
    expect(truncateSteps(at)).toHaveLength(STEP_TRUNCATION_THRESHOLD)
  })

  it('applies head/tail + marker when above threshold', () => {
    const total = STEP_TRUNCATION_THRESHOLD + 50
    const long = Array.from({ length: total }, (_, i) => ({
      name: `s${i}`,
      category: 'pw:api',
      status: 'passed' as const,
      durationMs: 1,
      startedAt: new Date(2026, 0, 1, 0, 0, i),
    }))
    const out = truncateSteps(long)
    // head + 1 marker + tail
    expect(out).toHaveLength(STEP_TRUNCATION_HEAD + 1 + STEP_TRUNCATION_TAIL)
    // head names preserved at start
    expect(out[0].name).toBe('s0')
    expect(out[STEP_TRUNCATION_HEAD - 1].name).toBe(`s${STEP_TRUNCATION_HEAD - 1}`)
    // marker in the middle
    const marker = out[STEP_TRUNCATION_HEAD]
    expect(marker.category).toBe(TRUNCATION_MARKER_CATEGORY)
    expect(marker.status).toBe('skipped')
    expect(marker.name).toContain('truncated')
    // tail names preserved at end
    expect(out[out.length - 1].name).toBe(`s${total - 1}`)
  })
})

describe('updateCountersForTest', () => {
  it('starts at zero', () => {
    const c = emptyRunCounters()
    expect(c).toMatchObject({
      totalTests: 0, passed: 0, failed: 0, skipped: 0, timedOut: 0, flaky: 0, totalSteps: 0,
    })
  })

  it('buckets passed tests into passed', () => {
    const c = emptyRunCounters()
    updateCountersForTest(c, makeResult({ status: 'passed' }), 'expected', 3)
    expect(c.totalTests).toBe(1)
    expect(c.passed).toBe(1)
    expect(c.totalSteps).toBe(3)
  })

  it('buckets failed/timedOut/skipped distinctly', () => {
    const c = emptyRunCounters()
    updateCountersForTest(c, makeResult({ status: 'failed' }), 'unexpected', 1)
    updateCountersForTest(c, makeResult({ status: 'timedOut' }), 'unexpected', 1)
    updateCountersForTest(c, makeResult({ status: 'skipped' }), 'skipped', 0)
    expect(c.failed).toBe(1)
    expect(c.timedOut).toBe(1)
    expect(c.skipped).toBe(1)
  })

  it('counts flaky alongside passed (not exclusive)', () => {
    const c = emptyRunCounters()
    // Flaky in Playwright outcome = ultimately passed after retry.
    updateCountersForTest(c, makeResult({ status: 'passed', retry: 1 }), 'flaky', 5)
    expect(c.flaky).toBe(1)
    expect(c.passed).toBe(1)
  })

  it('tracks earliest startedAt and latest endedAt', () => {
    const c = emptyRunCounters()
    updateCountersForTest(
      c,
      makeResult({ startTime: new Date('2026-05-11T10:00:00Z'), duration: 1000 }),
      'expected',
      1,
    )
    updateCountersForTest(
      c,
      makeResult({ startTime: new Date('2026-05-11T09:59:00Z'), duration: 500 }),
      'expected',
      1,
    )
    expect(c.startedAtMs).toBe(new Date('2026-05-11T09:59:00Z').getTime())
    expect(c.endedAtMs).toBe(new Date('2026-05-11T10:00:00Z').getTime() + 1000)
  })
})

// ── buildTestExecutionDoc ─────────────────────────────────────────

describe('buildTestExecutionDoc', () => {
  // The manifest provides the `testScriptId` lookup keyed by
  // `test.title`. The default fixture title is 'test 1', so the
  // manifest covers it here.
  const scope = {
    workspaceId: 'ws-1',
    variantId: 'v-1',
    runId: 'r-1',
    runType: 'replay' as const,
    testScriptManifest: { 'test 1': 'script-1' },
  }

  it('builds a minimal passing-test doc with empty steps', () => {
    const test = makeTest()
    const result = makeResult({ status: 'passed', duration: 500, steps: [] })
    const doc = buildTestExecutionDoc(test, result, scope)
    expect(doc).toMatchObject({
      workspaceId: 'ws-1',
      variantId: 'v-1',
      runId: 'r-1',
      testName: 'test 1',
      status: 'passed',
      durationMs: 500,
      retryCount: 0,
      steps: [],
    })
    expect(doc.errorType).toBeUndefined()
    expect(doc.errorMessage).toBeUndefined()
    expect(doc.testFile).toBe('/runs/r1/tests/a.spec.ts')
    expect(typeof doc._id).toBe('string')
    expect(doc.createdAt).toBeInstanceOf(Date)
  })

  it('builds a failed-test doc with error fields populated AND categorized', () => {
    const test = makeTest()
    const result = makeResult({
      status: 'failed',
      duration: 5000,
      error: {
        message: 'locator.click: Timeout 30000ms exceeded.',
        stack: 'at ... (file:1:1)\nat ... (file:2:2)',
      },
      steps: [],
    })
    const doc = buildTestExecutionDoc(test, result, scope)
    expect(doc.status).toBe('failed')
    expect(doc.errorMessage).toContain('Timeout')
    expect(doc.errorStack).toContain('file:1:1')
    expect(doc.errorType).toBe('selector-not-found')
  })

  it('truncates long error messages and stacks', () => {
    const longMsg = 'a'.repeat(MAX_ERROR_MESSAGE_BYTES + 5000)
    const test = makeTest()
    const result = makeResult({
      status: 'failed',
      error: { message: longMsg, stack: longMsg },
    })
    const doc = buildTestExecutionDoc(test, result, scope)
    expect(doc.errorMessage!.length).toBeLessThan(longMsg.length)
    expect(doc.errorMessage!.endsWith('[truncated]')).toBe(true)
    expect(doc.errorStack!.endsWith('[truncated]')).toBe(true)
  })

  it('embeds steps with nested parentStepIndex preserved', () => {
    const test = makeTest()
    const result = makeResult({ steps: makeNestedSteps(), status: 'passed' })
    const doc = buildTestExecutionDoc(test, result, scope)
    expect(doc.steps).toHaveLength(5)
    expect(doc.steps[1].parentStepIndex).toBe(0) // child1a's parent is root1
    expect(doc.steps[2].parentStepIndex).toBe(1) // grandchild's parent is child1a
  })

  it('applies step truncation policy at >200 steps', () => {
    const test = makeTest()
    // Synthesize 201 root-level steps. flattenSteps then truncateSteps
    // run inside buildTestExecutionDoc.
    const manySteps: TestStep[] = Array.from({ length: 201 }, (_, i) =>
      makeStep({ title: `s${i}`, startTime: new Date(2026, 0, 1, 0, 0, i) }),
    )
    const result = makeResult({ steps: manySteps, status: 'passed' })
    const doc = buildTestExecutionDoc(test, result, scope)
    expect(doc.steps.length).toBe(STEP_TRUNCATION_HEAD + 1 + STEP_TRUNCATION_TAIL)
    const marker = doc.steps.find(s => s.category === TRUNCATION_MARKER_CATEGORY)
    expect(marker).toBeDefined()
  })

  it('captures the retry count off the result', () => {
    const test = makeTest()
    const result = makeResult({ retry: 2, status: 'passed' })
    const doc = buildTestExecutionDoc(test, result, scope)
    expect(doc.retryCount).toBe(2)
  })

  it('keeps only attachments with on-disk paths', () => {
    const test = makeTest()
    const result = makeResult({
      attachments: [
        { name: 'screenshot', path: '/tmp/x.png', contentType: 'image/png' },
        { name: 'inline', body: Buffer.from('xyz'), contentType: 'text/plain' }, // skipped
      ],
    })
    const doc = buildTestExecutionDoc(test, result, scope)
    expect(doc.attachments).toEqual([
      { name: 'screenshot', path: '/tmp/x.png', contentType: 'image/png' },
    ])
  })

  it('omits errorType when no error message is present', () => {
    const test = makeTest()
    const result = makeResult({ status: 'passed' })
    const doc = buildTestExecutionDoc(test, result, scope)
    expect(doc.errorType).toBeUndefined()
  })

  it('propagates outputDir as playwrightReportPath when scope provides it', () => {
    const test = makeTest()
    const result = makeResult({ status: 'passed' })
    const doc = buildTestExecutionDoc(test, result, { ...scope, outputDir: '/runs/r1/test-results' })
    expect(doc.playwrightReportPath).toBe('/runs/r1/test-results')
  })
})

// ── ResultsReporter class ───────────────────────────────────────────

describe('ResultsReporter', () => {
  it('starts in enabled mode when all env vars are present', () => {
    const reporter = new ResultsReporter()
    expect(reporter.isDisabled()).toBe(false)
  })

  it('disables itself when OTTOTESTER_WORKSPACE_ID is missing', () => {
    delete process.env.OTTOTESTER_WORKSPACE_ID
    const reporter = new ResultsReporter()
    expect(reporter.isDisabled()).toBe(true)
  })

  it.each(['OTTOTESTER_BACKEND_URL', 'OTTOTESTER_RUN_TOKEN'])('disables itself when %s is missing, and says so', (name) => {
    delete process.env[name]
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const reporter = new ResultsReporter()
      expect(reporter.isDisabled()).toBe(true)
      expect(stderr.mock.calls.map(c => String(c[0])).join('')).toContain(`${name}=false`)
    } finally {
      stderr.mockRestore()
    }
  })

  it("posts each result and the totals to the run's results route with the run's token", async () => {
    const reporter = new ResultsReporter()
    await reporter.onTestEnd(makeTest(), makeResult())
    await reporter.onEnd({ status: 'passed', startTime: new Date(), duration: 0 } as unknown as FullResult)
    expect(posted).toEqual([
      { url: 'http://backend.test:3000/api/runtime/runs/r-1/results', authorization: `Bearer ${'a'.repeat(64)}` },
      { url: 'http://backend.test:3000/api/runtime/runs/r-1/results/totals', authorization: `Bearer ${'a'.repeat(64)}` },
    ])
    expect(resultsUrl('http://h', 'run 1', true)).toBe('http://h/api/runtime/runs/run%201/results/totals')
  })

  it('onTestEnd writes a TestExecution doc', async () => {
    const reporter = new ResultsReporter()
    const test = makeTest()
    const result = makeResult({ status: 'passed', steps: [makeStep()] })
    await reporter.onTestEnd(test, result)
    expect(createSpy).toHaveBeenCalledTimes(1)
    const writtenDoc = createSpy.mock.calls[0][0] as { testName: string; status: string }
    expect(writtenDoc.testName).toBe('test 1')
    expect(writtenDoc.status).toBe('passed')
  })

  it('onTestEnd is a no-op when disabled', async () => {
    delete process.env.OTTOTESTER_WORKSPACE_ID
    const reporter = new ResultsReporter()
    await reporter.onTestEnd(makeTest(), makeResult())
    expect(createSpy).not.toHaveBeenCalled()
  })

  it('updates counters as onTestEnd is called', async () => {
    const reporter = new ResultsReporter()
    await reporter.onTestEnd(makeTest({ id: 't1' }), makeResult({ status: 'passed', steps: [makeStep()] }))
    await reporter.onTestEnd(makeTest({ id: 't2' }), makeResult({ status: 'failed' }))
    const c = reporter.getCounters()
    expect(c.totalTests).toBe(2)
    expect(c.passed).toBe(1)
    expect(c.failed).toBe(1)
  })

  it('onEnd upserts a RunExecutionSummary with rolled-up counters', async () => {
    const reporter = new ResultsReporter()
    await reporter.onTestEnd(makeTest({ id: 't1' }), makeResult({ status: 'passed', steps: [makeStep()] }))
    await reporter.onTestEnd(makeTest({ id: 't2' }), makeResult({ status: 'failed' }))
    const fullResult: FullResult = { status: 'failed', startTime: new Date(), duration: 1234 } as unknown as FullResult
    await reporter.onEnd(fullResult)
    expect(updateOneSpy).toHaveBeenCalledTimes(1)
  })

  it('onEnd skips the summary write when reporter is disabled', async () => {
    delete process.env.OTTOTESTER_RUN_ID
    const reporter = new ResultsReporter()
    await reporter.onEnd({ status: 'passed', startTime: new Date(), duration: 0 } as unknown as FullResult)
    expect(updateOneSpy).not.toHaveBeenCalled()
  })

  it('counts flaky outcomes via test.outcome()', async () => {
    const reporter = new ResultsReporter()
    const flakyTest = makeTest({ id: 'flaky' }, 'flaky')
    await reporter.onTestEnd(flakyTest, makeResult({ status: 'passed', retry: 1 }))
    expect(reporter.getCounters().flaky).toBe(1)
  })

  it('handles an empty-steps test (test that fails before any step runs)', async () => {
    const reporter = new ResultsReporter()
    const result = makeResult({
      status: 'failed',
      steps: [],
      error: { message: 'Test timeout of 30000ms exceeded.' },
    })
    await reporter.onTestEnd(makeTest(), result)
    expect(createSpy).toHaveBeenCalledTimes(1)
    const doc = createSpy.mock.calls[0][0] as { steps: unknown[]; errorType: string }
    expect(doc.steps).toEqual([])
    expect(doc.errorType).toBe('timeout')
  })

  // ── cost (ADR 0039) ───────────────────────────────────────────────

  it('writes no cost onto the run summary, even if the old setting is present', async () => {
    // A run's cost is saved once, on its RunMetrics, after the run ends.
    // The reporter used to stamp an interim copy that nothing read.
    process.env.OTTOTESTER_RUN_COST_CENTS = '4250'
    const reporter = new ResultsReporter()
    await reporter.onTestEnd(makeTest(), makeResult({ status: 'passed' }))
    await reporter.onEnd({ status: 'passed', startTime: new Date(), duration: 0 } as unknown as FullResult)
    const lastSet = summaryUpdateSetSpy.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(lastSet).not.toHaveProperty('costCents')
    delete process.env.OTTOTESTER_RUN_COST_CENTS
  })

  // ── browser ───────────────────────────────────────────────────────

  it('stamps browser from OTTOTESTER_BROWSER onto the run summary', async () => {
    process.env.OTTOTESTER_BROWSER = 'firefox'
    const reporter = new ResultsReporter()
    await reporter.onTestEnd(makeTest(), makeResult({ status: 'passed' }))
    await reporter.onEnd({ status: 'passed', startTime: new Date(), duration: 0 } as unknown as FullResult)
    const lastSet = summaryUpdateSetSpy.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(lastSet.browser).toBe('firefox')
    delete process.env.OTTOTESTER_BROWSER
  })

  it('defaults browser to chromium when OTTOTESTER_BROWSER is unset', async () => {
    delete process.env.OTTOTESTER_BROWSER
    const reporter = new ResultsReporter()
    await reporter.onTestEnd(makeTest(), makeResult({ status: 'passed' }))
    await reporter.onEnd({ status: 'passed', startTime: new Date(), duration: 0 } as unknown as FullResult)
    const lastSet = summaryUpdateSetSpy.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(lastSet.browser).toBe('chromium')
  })

  it('degrades an invalid OTTOTESTER_BROWSER value to chromium (defensive)', async () => {
    process.env.OTTOTESTER_BROWSER = 'safari'
    const reporter = new ResultsReporter()
    await reporter.onTestEnd(makeTest(), makeResult({ status: 'passed' }))
    await reporter.onEnd({ status: 'passed', startTime: new Date(), duration: 0 } as unknown as FullResult)
    const lastSet = summaryUpdateSetSpy.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(lastSet.browser).toBe('chromium')
    delete process.env.OTTOTESTER_BROWSER
  })

  it('keeps saving after one save fails, and counts the test whose save failed', async () => {
    const reporter = new ResultsReporter()
    createSpy.mockRejectedValueOnce(new Error('write refused'))
    await reporter.onTestEnd(makeTest(), makeResult())
    expect(reporter.isDisabled()).toBe(false)
    createSpy.mockClear()
    await reporter.onTestEnd(makeTest({ id: 't2' }), makeResult())
    expect(createSpy).toHaveBeenCalledTimes(1)
    // The totals describe the run, saved or not.
    expect(reporter.getCounters().totalTests).toBe(2)
  })

  it.each<[string, () => Promise<Response>, string]>([
    ["the server can't be reached", async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }) }, 'fetch failed (ECONNREFUSED)'],
    ["the server can't reach its database", async () => Response.json({ error: 'unreachable', message: "The server can't reach its database: gone" }, { status: 503 }), "The server can't reach its database: gone"],
    ["the server refuses the run's token", async () => Response.json({ error: 'Authentication required' }, { status: 401 }), "refused this run's token (401)"],
  ])('turns itself off and saves no totals when %s', async (_case, answer, said) => {
    fetchStub.mockImplementationOnce(answer)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const reporter = new ResultsReporter()
      await reporter.onTestEnd(makeTest(), makeResult())
      expect(reporter.isDisabled()).toBe(true)
      expect(createSpy).not.toHaveBeenCalled()
      await reporter.onEnd({ status: 'passed', startTime: new Date(), duration: 0 } as unknown as FullResult)
      expect(updateOneSpy).not.toHaveBeenCalled()
      const warned = stderr.mock.calls.map(c => String(c[0])).join('')
      expect(warned).toContain('nothing more is saved for this run')
      expect(warned).toContain(said)
    } finally {
      stderr.mockRestore()
    }
  })

  // ── runType discriminator ─────────────────────────────────────────

  it('disables itself when OTTOTESTER_RUN_TYPE is missing', () => {
    delete process.env.OTTOTESTER_RUN_TYPE
    const reporter = new ResultsReporter()
    expect(reporter.isDisabled()).toBe(true)
  })

  it('disables itself when OTTOTESTER_RUN_TYPE is invalid', () => {
    process.env.OTTOTESTER_RUN_TYPE = 'sometimes-maybe'
    const reporter = new ResultsReporter()
    expect(reporter.isDisabled()).toBe(true)
  })

  it('stamps runType=replay onto each TestExecution doc when env is replay', async () => {
    process.env.OTTOTESTER_RUN_TYPE = 'replay'
    const reporter = new ResultsReporter()
    await reporter.onTestEnd(makeTest(), makeResult({ status: 'passed', steps: [makeStep()] }))
    const written = createSpy.mock.calls[0]?.[0] as { runType?: string }
    expect(written.runType).toBe('replay')
  })

  it('stamps runType=discovery onto each TestExecution doc when env is discovery', async () => {
    process.env.OTTOTESTER_RUN_TYPE = 'discovery'
    const reporter = new ResultsReporter()
    await reporter.onTestEnd(makeTest(), makeResult({ status: 'passed' }))
    const written = createSpy.mock.calls[0]?.[0] as { runType?: string }
    expect(written.runType).toBe('discovery')
  })

  it('threads runType through the run summary upsert (env=discovery)', async () => {
    process.env.OTTOTESTER_RUN_TYPE = 'discovery'
    const reporter = new ResultsReporter()
    await reporter.onTestEnd(makeTest(), makeResult({ status: 'passed' }))
    await reporter.onEnd({ status: 'passed', startTime: new Date(), duration: 0 } as unknown as FullResult)
    const lastSet = summaryUpdateSetSpy.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(lastSet.runType).toBe('discovery')
  })

  // ── testScriptId manifest ─────────────────────────────────────────

  it('disables itself when OTTOTESTER_MANIFEST_PATH is missing', () => {
    delete process.env.OTTOTESTER_MANIFEST_PATH
    const reporter = new ResultsReporter()
    expect(reporter.isDisabled()).toBe(true)
  })

  it('disables itself when manifest file does not exist', () => {
    process.env.OTTOTESTER_MANIFEST_PATH = path.join(os.tmpdir(), `nonexistent-${Date.now()}.json`)
    const reporter = new ResultsReporter()
    expect(reporter.isDisabled()).toBe(true)
  })

  it('disables itself when manifest is invalid JSON', () => {
    writeManifest('{ not valid json')
    const reporter = new ResultsReporter()
    expect(reporter.isDisabled()).toBe(true)
  })

  it('disables itself when manifest is a JSON array (not an object)', () => {
    writeManifest('["script-1", "script-2"]')
    const reporter = new ResultsReporter()
    expect(reporter.isDisabled()).toBe(true)
  })

  it('disables itself when a manifest entry value is not a string', () => {
    writeManifest('{ "test 1": 42 }')
    const reporter = new ResultsReporter()
    expect(reporter.isDisabled()).toBe(true)
  })

  it('stamps testScriptId onto each TestExecution doc from the manifest', async () => {
    writeManifest({ 'test 1': 'script-abc' })
    const reporter = new ResultsReporter()
    await reporter.onTestEnd(makeTest(), makeResult({ status: 'passed' }))
    const written = createSpy.mock.calls[0]?.[0] as { testScriptId?: string }
    expect(written.testScriptId).toBe('script-abc')
  })

  it('looks up testScriptId by test.title (the leaf title, not the path)', async () => {
    writeManifest({ 'leaf title': 'script-leaf' })
    const reporter = new ResultsReporter()
    // The titlePath says ['describe', 'leaf title'] but the manifest key
    // is just the leaf — this asserts the reporter matches `test.title`,
    // not `test.titlePath().join(' > ')` or similar.
    const t = makeTest({
      title: 'leaf title',
      titlePath: () => ['describe', 'leaf title'],
    })
    await reporter.onTestEnd(t, makeResult({ status: 'passed' }))
    expect(createSpy).toHaveBeenCalledTimes(1)
    const written = createSpy.mock.calls[0]?.[0] as { testScriptId?: string }
    expect(written.testScriptId).toBe('script-leaf')
  })

  it('skips the write + warns when a test fires without a manifest entry', async () => {
    writeManifest({ 'some-other-test': 'script-x' })
    const reporter = new ResultsReporter()
    // In a file the manifest has no entry for. A different title in a file
    // with one entry is that entry's (`scriptIdForReportedResult`).
    await reporter.onTestEnd(
      makeTest({ title: 'unknown test', location: { file: '/runs/r1/tests/unknown.spec.ts', line: 1, column: 1 } }),
      makeResult({ status: 'passed' }),
    )
    // No TestExecution write happened — the manifest didn't carry this test.
    expect(createSpy).not.toHaveBeenCalled()
    // But the counter MUST be bumped — the test really ran, so the
    // RunExecutionSummary roll-up should reflect it.
    expect(reporter.getCounters().totalTests).toBe(1)
    expect(reporter.getCounters().passed).toBe(1)
  })

  // ── Fixture filter ───────────────────────────────────────────────
  // The `fixtures` PW project (auth/login setup, see configGenerator)
  // is framework scaffolding; its results shouldn't pollute the
  // dashboard's health/trends/triage. ResultsReporter recognizes tests
  // under `_fixtures/` and skips both the TestExecution write AND
  // the counter bump — distinct from the "missing manifest" case
  // above, where counters DO still bump because the test really ran
  // user-relevant work, we just couldn't link it to a script.

  it('skips the TestExecution write for tests under _fixtures/', async () => {
    const reporter = new ResultsReporter()
    const fixtureTest = makeTest({
      title: 'login fixture',
      location: { file: '/runs/r1/tests/_fixtures/auth.spec.ts', line: 1, column: 1 },
    })
    await reporter.onTestEnd(fixtureTest, makeResult({ status: 'passed' }))
    expect(createSpy).not.toHaveBeenCalled()
  })

  it('does NOT bump counters for fixture tests (so RunExecutionSummary excludes them)', async () => {
    const reporter = new ResultsReporter()
    const fixtureTest = makeTest({
      title: 'login fixture',
      location: { file: '/runs/r1/tests/_fixtures/auth.spec.ts', line: 1, column: 1 },
    })
    await reporter.onTestEnd(fixtureTest, makeResult({ status: 'failed' }))
    const c = reporter.getCounters()
    expect(c.totalTests).toBe(0)
    expect(c.passed).toBe(0)
    expect(c.failed).toBe(0)
  })

  it('still writes + counts non-fixture tests interleaved with fixture tests', async () => {
    const reporter = new ResultsReporter()
    const fixtureTest = makeTest({
      id: 'fix-1',
      title: 'login fixture',
      location: { file: '/runs/r1/tests/_fixtures/auth.spec.ts', line: 1, column: 1 },
    })
    const realTest = makeTest({ id: 't1', title: 'test 1' })
    await reporter.onTestEnd(fixtureTest, makeResult({ status: 'passed' }))
    await reporter.onTestEnd(realTest, makeResult({ status: 'passed' }))
    expect(createSpy).toHaveBeenCalledTimes(1)
    expect((createSpy.mock.calls[0]?.[0] as { testName: string }).testName).toBe('test 1')
    expect(reporter.getCounters().totalTests).toBe(1)
  })
})

// ── The bundle a run loads ─────────────────────────────────────────

describe('resultsReporterSource — the bundle a run loads', () => {
  it('exports the class as its default, which is what Playwright loads', async () => {
    const { loadReporterBundle } = await import('./_reporterBundle.js')
    const Bundled = loadReporterBundle()
    expect(typeof Bundled).toBe('function')
    expect(Bundled.name).toBe('ResultsReporter')
  })

  // The run's Playwright process also runs a team's own code, so the
  // reporter must save without the database or its driver.
  it('needs nothing at run time but Node, and holds no database driver', async () => {
    const { builtinModules } = await import('module')
    const { resultsReporterSource } = await import('@server/infrastructure/playwright/reporterBundle.js')
    const source = resultsReporterSource()
    const required = [...source.matchAll(/require\("([^"]+)"\)/g)].map(m => m[1]!)
    const builtins = new Set(builtinModules)
    expect(required.filter(n => !builtins.has(n.replace(/^node:/, '')))).toEqual([])
    expect(source).not.toMatch(/mongoose|MONGODB_URI/i)
  })

  it('uses the file name the bundle script writes', async () => {
    const { RESULTS_REPORTER_FILE } = await import('@server/infrastructure/playwright/reporterBundle.js')
    const script = (await import('module')).createRequire(import.meta.url)(path.resolve(__dirname, '../resultsReporterBundle.cjs')) as { RESULTS_REPORTER_FILE: string }
    expect(RESULTS_REPORTER_FILE).toBe(script.RESULTS_REPORTER_FILE)
  })
})

// ── computeIssuesSummary ─────────────────────────────────────────

describe('computeIssuesSummary', () => {
  it('returns undefined when both inputs are absent (no signal captured)', () => {
    // Distinct from "signal captured but zero events" — the latter
    // returns an all-zeros summary so the row-pill renderer can
    // distinguish "no capture" (no pill) from "zero issues" (still
    // no pill, but the doc carries the field).
    expect(computeIssuesSummary(undefined, undefined)).toBeUndefined()
  })

  it('returns a summary with all zeros when both logs were captured but had no events', () => {
    const result = computeIssuesSummary(
      { entries: [] },
      { entries: [] },
    )
    expect(result).toEqual({
      console: { errors: 0, warns: 0, pageErrors: 0 },
      network: { count: 0, severe: 0 },
    })
  })

  it('aggregates console events by kind', () => {
    const result = computeIssuesSummary(
      {
        entries: [
          { kind: 'pageError' },
          { kind: 'pageError' },
          { kind: 'console-error' },
          { kind: 'console-warn' },
          { kind: 'console-warn' },
          { kind: 'console-warn' },
        ],
      },
      undefined,
    )!
    expect(result.console).toEqual({ errors: 1, warns: 3, pageErrors: 2 })
  })

  it('counts 4xx + 5xx + failed requests under network.count', () => {
    const result = computeIssuesSummary(undefined, {
      entries: [
        { status: 404 }, // 4xx
        { status: 500 }, // 5xx
        { status: undefined }, // requestfailed
        { status: 200 }, // not an issue — skipped
        { status: 301 }, // redirect — skipped
      ],
    })!
    expect(result.network.count).toBe(3)
  })

  it('flags only 5xx responses as severe (4xx and requestfailed are not)', () => {
    // Severe is the load-bearing flag for the red pill on the row.
    // 4xx is almost always intentional (auth challenges, optional
    // resources); requestfailed can be ad-blockers or network
    // hiccups. 5xx is the one the operator wants to see.
    const result = computeIssuesSummary(undefined, {
      entries: [
        { status: 404 },
        { status: 502 },
        { status: 503 },
        { status: undefined },
      ],
    })!
    expect(result.network.severe).toBe(2)
    expect(result.network.count).toBe(4)
  })

  it('preserves zero defaults when only one log is provided', () => {
    // Network-only run: console subobject is still present with all
    // zeros so the row pill's render path can branch on the counts,
    // not on optional-chain absence.
    const result = computeIssuesSummary(undefined, { entries: [{ status: 500 }] })!
    expect(result.console).toEqual({ errors: 0, warns: 0, pageErrors: 0 })
  })
})

// ── buildTestExecutionDoc — issuesSummary plumb-through ───────────

describe('buildTestExecutionDoc — issuesSummary pass-through', () => {
  const scope = {
    workspaceId: 'ws-1',
    variantId: 'v-1',
    runId: 'r-1',
    runType: 'replay' as const,
    testScriptManifest: { 'test 1': 'script-1' },
  }

  it('omits issuesSummary when no summary is provided (legacy / disabled path)', () => {
    const doc = buildTestExecutionDoc(makeTest(), makeResult({}), scope)
    expect(doc.issuesSummary).toBeUndefined()
  })

  it('persists the summary verbatim on the doc when provided', () => {
    const summary = {
      console: { errors: 2, warns: 1, pageErrors: 1 },
      network: { count: 3, severe: 1 },
    }
    const doc = buildTestExecutionDoc(makeTest(), makeResult({}), scope, summary)
    expect(doc.issuesSummary).toEqual(summary)
  })

  it('preserves a zero-counts summary (distinct from absence)', () => {
    // A test from a template with reporting on but no captured events
    // gets a zero-counts summary persisted — that's the load-bearing
    // distinction from an older doc OR a template-disabled run,
    // both of which leave the field undefined.
    const summary = {
      console: { errors: 0, warns: 0, pageErrors: 0 },
      network: { count: 0, severe: 0 },
    }
    const doc = buildTestExecutionDoc(makeTest(), makeResult({}), scope, summary)
    expect(doc.issuesSummary).toEqual(summary)
  })
})
