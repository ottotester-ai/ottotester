/**
 * TestExecution.issuesSummary schema tests.
 *
 * The `issuesSummary` field is the load-bearing data point for the
 * row pill (slice B2 / mockup 1) and the run-report tile (slice B2
 * / mockup 3). Both surfaces read it directly off TestExecution
 * during run-report rendering, so getting the shape right at the
 * schema layer matters.
 *
 * Contract pinned here:
 *   - The field is OPTIONAL — older docs (schemaVersion < 4)
 *     and tests run from a template with both reporting flags off
 *     omit it entirely. The row-pill renderer treats absence as
 *     silence.
 *   - When present, the field MUST carry both sub-objects with all
 *     three / two integer counters. Mongoose schema-level defaults
 *     fill missing counters with 0 so a partial write doesn't
 *     surface as `undefined` on read.
 *   - `schemaVersion` defaults to 4 — bumped in lockstep with the
 *     reporter's `TEST_EXECUTION_SCHEMA_VERSION` constant and the
 *     post-Playwright `computeIssuesSummaryForRun` integration
 *     that populates `issuesSummary`. v4 means "may carry
 *     issuesSummary AND was written by issuesSummary-aware code."
 *
 * Mirrors the discipline `ReplayTemplate.test.ts` uses for the
 * `captureScreenshot` migration — locking the schema
 * defaults so a future shape change can't silently surface as
 * undefined on hydration.
 */
import { describe, it, expect } from 'vitest'
import { TestExecution } from '@server/db/models/TestExecution.js'

describe('TestExecution.issuesSummary — schema', () => {
  /** Build a minimum-viable TestExecution doc input. Skips the
   * required fields the issuesSummary tests don't care about. */
  function makeBase(overrides: Record<string, unknown> = {}) {
    return new TestExecution({
      _id: 'te-1',
      workspaceId: 'ws-1',
      variantId: 'v-1',
      runId: 'r-1',
      testName: 'login',
      status: 'passed',
      durationMs: 1234,
      retryCount: 0,
      steps: [],
      runType: 'replay',
      testScriptId: 'script-1',
      ...overrides,
    })
  }

  it('schemaVersion defaults to 4 in lockstep with the reporter constant', () => {
    // Bumped in this PR — the model's default + the reporter's
    // `TEST_EXECUTION_SCHEMA_VERSION` constant + the inline CJS
    // schema default + the post-Playwright integration that
    // populates `issuesSummary` all land together so v4 means
    // "may carry issuesSummary AND was written by
    // issuesSummary-aware code" everywhere production writes
    // happen.
    expect(makeBase().schemaVersion).toBe(4)
  })

  it('issuesSummary is undefined when omitted from input (legacy / disabled-flags path)', () => {
    expect(makeBase().issuesSummary).toBeUndefined()
  })

  it('persists a fully-specified issuesSummary verbatim', () => {
    const doc = makeBase({
      issuesSummary: {
        console: { errors: 3, warns: 1, pageErrors: 2 },
        network: { count: 5, severe: 1 },
      },
    })
    // `toMatchObject` rather than `toEqual` because `doc.issuesSummary`
    // is a Mongoose subdoc instance (with extra prototype methods)
    // not a plain object — `toEqual` would fail on the prototype
    // mismatch even when the structural shape agrees. We're not
    // testing for absence of extra fields here; the schema controls
    // that surface.
    expect(doc.issuesSummary).toMatchObject({
      console: { errors: 3, warns: 1, pageErrors: 2 },
      network: { count: 5, severe: 1 },
    })
  })

  it('persists a zero-counts summary (distinct from undefined per the contract)', () => {
    const doc = makeBase({
      issuesSummary: {
        console: { errors: 0, warns: 0, pageErrors: 0 },
        network: { count: 0, severe: 0 },
      },
    })
    // `toMatchObject` rather than `toEqual` because `doc.issuesSummary`
    // is a Mongoose subdoc instance (with extra prototype methods)
    // not a plain object — `toEqual` would fail on the prototype
    // mismatch even when the structural shape agrees. We're not
    // testing for absence of extra fields here; the schema controls
    // that surface.
    expect(doc.issuesSummary).toMatchObject({
      console: { errors: 0, warns: 0, pageErrors: 0 },
      network: { count: 0, severe: 0 },
    })
  })

  it('fills missing inner counters with 0 via schema-level defaults', () => {
    // Defense in depth: a partial write should not surface as
    // `{ errors: 3, warns: undefined, pageErrors: undefined }` —
    // the renderer would do arithmetic on undefineds. Mongoose
    // schema defaults on each inner field cover this.
    const doc = makeBase({
      issuesSummary: {
        console: { errors: 3 },
        network: { count: 2 },
      },
    } as unknown as Record<string, unknown>)
    // `toMatchObject` rather than `toEqual` because `doc.issuesSummary`
    // is a Mongoose subdoc instance (with extra prototype methods)
    // not a plain object — `toEqual` would fail on the prototype
    // mismatch even when the structural shape agrees. We're not
    // testing for absence of extra fields here; the schema controls
    // that surface.
    expect(doc.issuesSummary).toMatchObject({
      console: { errors: 3, warns: 0, pageErrors: 0 },
      network: { count: 2, severe: 0 },
    })
  })

  it('the schema path declares issuesSummary as not required', () => {
    // Older docs hydrate without the field; `required: true`
    // would either fail validation on hydration of legacy rows or
    // force the migration script to backfill them. The latter is
    // wrong — older runs have no captured signal to backfill
    // from, and the absence-means-silence rendering rule is exactly
    // the right surface.
    const path = TestExecution.schema.path('issuesSummary')
    expect(path).toBeDefined()
    expect(path.isRequired).toBeFalsy()
  })
})

describe('TestExecution.{consoleLogEntries, networkLogEntries} — schema', () => {
  /** Same minimum-viable builder as the issuesSummary block above. */
  function makeBase(overrides: Record<string, unknown> = {}) {
    return new TestExecution({
      _id: 'te-1',
      workspaceId: 'ws-1',
      variantId: 'v-1',
      runId: 'r-1',
      testName: 'login',
      status: 'passed',
      durationMs: 1234,
      retryCount: 0,
      steps: [],
      runType: 'replay',
      testScriptId: 'script-1',
      ...overrides,
    })
  }

  it('consoleLogEntries is undefined when omitted (legacy / disabled-flags / no-capture path)', () => {
    // Absent-vs-empty discipline: legacy docs and runs the helper
    // couldn't sample for (no trace.zip, all flags off) leave the
    // field absent. The Issues detail tab's read path treats absence
    // as "no capture" — a distinct surface from "captured but
    // zero events," which writes an empty array.
    expect(makeBase().consoleLogEntries).toBeUndefined()
    expect(makeBase().networkLogEntries).toBeUndefined()
  })

  it('persists consoleLogEntries with all three kinds', () => {
    const doc = makeBase({
      consoleLogEntries: [
        { kind: 'pageError', message: 'boom', errorName: 'TypeError', relativeMs: -150 },
        { kind: 'console-error', message: 'oops', source: 'app.js:42', relativeMs: -80 },
        { kind: 'console-warn', message: 'hmm', relativeMs: -20 },
      ],
    })
    // `toMatchObject` rather than `toEqual` — see the matching
    // rationale on the `issuesSummary` tests above.
    expect(doc.consoleLogEntries).toHaveLength(3)
    expect(doc.consoleLogEntries![0]).toMatchObject({
      kind: 'pageError',
      message: 'boom',
      errorName: 'TypeError',
      relativeMs: -150,
    })
    expect(doc.consoleLogEntries![1]).toMatchObject({
      kind: 'console-error',
      message: 'oops',
      source: 'app.js:42',
    })
    expect(doc.consoleLogEntries![2]).toMatchObject({
      kind: 'console-warn',
      message: 'hmm',
    })
  })

  it('persists networkLogEntries with status/duration/pending fields', () => {
    const doc = makeBase({
      networkLogEntries: [
        { method: 'GET', url: '/api/users', status: 500, durationMs: 12, relativeMs: -200, pending: false },
        { method: 'POST', url: '/api/save', relativeMs: -10, pending: true },
      ],
    })
    expect(doc.networkLogEntries).toHaveLength(2)
    expect(doc.networkLogEntries![0]).toMatchObject({
      method: 'GET',
      url: '/api/users',
      status: 500,
      durationMs: 12,
      pending: false,
    })
    // Pending request — status + durationMs intentionally absent on
    // the source row; the schema marks them optional so the empty
    // shape persists without validation failure.
    expect(doc.networkLogEntries![1]).toMatchObject({
      method: 'POST',
      url: '/api/save',
      pending: true,
    })
    expect(doc.networkLogEntries![1].status).toBeUndefined()
    expect(doc.networkLogEntries![1].durationMs).toBeUndefined()
  })

  it('persists empty arrays distinct from undefined (signal captured, zero events)', () => {
    // The slice B3 helper writes empty arrays when the loader
    // returned a (truthy) result whose entries array happens to
    // contain zero rows after the filter window applied — e.g. a
    // test that captured a trace but had no console / network
    // activity in the window. Distinct from absence — the Issues
    // tab's empty-state copy ("Captured during the failure window;
    // nothing surfaced") relies on the array being present.
    const doc = makeBase({
      consoleLogEntries: [],
      networkLogEntries: [],
    })
    expect(doc.consoleLogEntries).toEqual([])
    expect(doc.networkLogEntries).toEqual([])
  })

  it('both schema paths declare as not required (mirrors issuesSummary)', () => {
    // Same rationale as the issuesSummary required:false test above
    // — legacy docs hydrate without these fields and the Issues tab
    // treats absence as "no capture." Marking required would block
    // hydration of older rows.
    expect(TestExecution.schema.path('consoleLogEntries').isRequired).toBeFalsy()
    expect(TestExecution.schema.path('networkLogEntries').isRequired).toBeFalsy()
  })
})
