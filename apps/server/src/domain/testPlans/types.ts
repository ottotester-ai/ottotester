/**
 * Playwright plan-format types — shared between the testPlans serializer
 * (TestCases → Playwright plan) and parser (tool-result JSON → Playwright
 * plan), plus the testCases dispatcher which shreds a parsed plan into
 * per-test rows.
 */

import type { TestIntent, TypedAssertion, ObservedLocator } from '@server/db/models/TestPlan.js'
import type { IPlannedDataField } from '@server/db/models/plannedDataField.js'

/**
 * Playwright's expected plan format for a single test.
 */
export interface PlaywrightPlanTest {
  name: string
  file: string
  /** Credential role this test runs as. Set by the planner based on the
   * scenario's user persona + the credential manifest. Empty/omitted
   * means the test runs unauthenticated. */
  role?: string
  /** Discriminates fixtures from regular tests. Default 'test'. The
   * planner sets 'fixture' for login flows so the dispatcher upserts
   * them via the fixture dedup key. */
  type?: 'test' | 'fixture'
  /** 1–2 sentence description articulating
   * what defect this test would catch if the feature broke. The rubric
   * in the planner system prompt requires the planner to populate this
   * for every test; older plans omit it and persist as ''. */
  description?: string
  /** Planner-emitted classification of what this test
   * checks. Used by the dispatcher in preference to the regex-based
   * `inferIntent` fallback, and read by the planner-stage auditor
   * as primary signal for the `objectiveCompletion` dimension. Optional:
   * older plans omit it and shredPlan falls back to
   * inference, preserving backward compatibility with existing corpora. */
  intent?: TestIntent
  /** Semantic data-field plan. One entry per piece of
   * data this test types in or checks, each with the stable `key` the
   * planner named. The shredder threads this through to the persisted
   * `TestCase.plannedDataFields`; provisioning seeds the Test Data Set
   * from it and the generator reads `data.<key>` against it. Absent on
   * fixtures, on data-free tests, and on older plans. */
  plannedDataFields?: IPlannedDataField[]
  /** The picked Test Data Set this test reads, when the run had picked
   * Sets and one fits. Saved as `TestCase.chosenDataSetId`. */
  testDataSetId?: string
  /** The test is made from a team's own test, so its checks and its sign-in
   * are that test's (`keptChecks.ts`). Set by the server, never by the
   * planner. */
  keepsAllChecks?: boolean
  steps: Array<{
    perform?: string
    /** Typed assertion clauses. The planner emits these;
     * older plans carried `string[]` here — `shredPlan` migrates any
     * stray string entry to `{ kind: 'freeform', text }` defensively. */
    expect: TypedAssertion[]
    /** In a test made from a team's own: the numbers of the results this
     * step checks. The server turns them into `expect`. */
    checks?: number[]
    /** Locators the planner actually used to advance this step during
     * MCP exploration. Absent on assertion-only steps and on
     * older plans; the shredder threads this through to the
     * persisted `IMcpStep.observedLocators` field unchanged. */
    observedLocators?: ObservedLocator[]
  }>
}

/**
 * Playwright's full plan format (from planner_submit_plan).
 */
export interface PlaywrightPlan {
  overview?: string
  suites: Array<{
    name: string
    seedFile?: string
    tests: PlaywrightPlanTest[]
  }>
}
