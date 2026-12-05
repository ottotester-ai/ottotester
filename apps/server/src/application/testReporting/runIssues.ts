/**
 * `getRunIssueEntries` — the per-test console/network event lists for a
 * run, powering the in-app Issues card.
 *
 * Slices 1–2 capture console errors + network 4xx/5xx for every test
 * (pass or fail) and persist the full per-event lists on each
 * `TestExecution` as `consoleLogEntries` / `networkLogEntries`. The
 * aggregate counts (`issuesSummary` / `runIssuesSummary`) already surface
 * on the run-report tile via `getDetailedRunTests`; this query is the
 * drill-down — the actual events behind those counts.
 *
 * Why a SEPARATE query from `getDetailedRunTests`, not an extra field on
 * it: the entry lists are lazy by design (see the TestExecution schema
 * docs — they are "read on demand so the run-report row-pill query
 * doesn't have to carry the full event lists"). `getDetailedRunTests`
 * also feeds the detailed PDF and the workflow card; loading every
 * event into that hot payload would bloat all of them. This query is
 * only hit when the Issues card actually renders, and it returns ONLY
 * the tests that have something to show.
 *
 * Workspace-scoped at the first $match for defense in depth (the route
 * already enforced membership; the query enforces it again). Same
 * deterministic order as the detailed run (shared comparator) so the
 * card and the rest of the run page agree on row order.
 *
 * Architectural boundary: a pure data function in
 * `application/testReporting/`. It knows nothing about HTTP or React —
 * the route layers JSON on top; the card layers presentation.
 */

import {
  TestExecution,
  type TestExecutionStatus,
  type IssuesSummary,
  type ConsoleLogEntryPersisted,
  type NetworkLogEntryPersisted,
} from '@server/db/models/TestExecution.js'
import { TestScript } from '@server/db/models/TestScript.js'
import { FIXTURE_PATH_REGEX } from '@server/infrastructure/playwright/fixtureFilter.js'
import { compareByFileStatusName } from './detailedRun.js'

/** One test that recorded at least one console or network event, with
 * the events themselves. `console` / `network` are always present (as
 * `[]` when that kind had nothing) so the consumer needn't guard the
 * optional-array case — but a test reaches this list only when at least
 * one of the two is non-empty. */
export interface RunIssueTest {
  /** Stable `TestExecution._id` — lets the card deep-link the same way
   * the detailed list does. */
  testId: string
  testName: string
  testFile: string | null
  /** Resolved TestCase id (batched TestScript join), absent when the
   * source script was deleted — same semantics as the detailed run. */
  testCaseId?: string
  status: TestExecutionStatus
  /** The aggregate counts for this test, passed through so the card can
   * render the count pills without re-deriving from the event lists. */
  issuesSummary?: IssuesSummary
  console: ConsoleLogEntryPersisted[]
  network: NetworkLogEntryPersisted[]
}

export interface RunIssuesResponse {
  runId: string
  /** Tests with at least one captured event, fail-first ordered. Empty
   * when the run captured nothing (or doesn't exist) — same empty shape
   * regardless of cause, matching the rest of `testReporting/`. */
  tests: RunIssueTest[]
}

export interface GetRunIssueEntriesOptions {
  workspaceId: string
  runId: string
}

/**
 * Pull the tests that recorded console/network events for a run, with
 * their event lists. Authorization is the caller's job; this just reads.
 * Returns `{ runId, tests: [] }` for a run with nothing captured.
 */
export async function getRunIssueEntries(
  opts: GetRunIssueEntriesOptions,
): Promise<RunIssuesResponse> {
  const { workspaceId, runId } = opts

  // Only rows that actually have an event. `<field>.0: { $exists: true }`
  // is the idiomatic "array is non-empty" match — it leans on the
  // existing `{ workspaceId, runId }` index for the equality prefix and
  // filters the array predicate in memory. Fixture rows are excluded
  // (defense in depth; the reporter already skips them on write).
  const rows = await TestExecution.find(
    {
      workspaceId,
      runId,
      testFile: { $not: FIXTURE_PATH_REGEX },
      $or: [
        { 'consoleLogEntries.0': { $exists: true } },
        { 'networkLogEntries.0': { $exists: true } },
      ],
    },
    {
      _id: 1,
      testName: 1,
      testFile: 1,
      testScriptId: 1,
      status: 1,
      issuesSummary: 1,
      consoleLogEntries: 1,
      networkLogEntries: 1,
    },
  ).lean<
    Array<{
      _id: string
      testName: string
      testFile?: string | null
      testScriptId?: string
      status: TestExecutionStatus
      issuesSummary?: IssuesSummary
      consoleLogEntries?: ConsoleLogEntryPersisted[]
      networkLogEntries?: NetworkLogEntryPersisted[]
    }>
  >()

  // Batch-resolve testCaseId via a single TestScript lookup keyed by
  // testScriptId — one round-trip regardless of row count. Mirrors the
  // detailed-run resolve; a deleted (cascade-orphan) script leaves
  // testCaseId undefined, which the consumer treats as "no workflow."
  const scriptIds = rows
    .map((r) => r.testScriptId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  const scriptToCaseId = new Map<string, string>()
  if (scriptIds.length > 0) {
    const scripts = await TestScript.find(
      { _id: { $in: scriptIds } },
      { _id: 1, testCaseId: 1 },
    ).lean<Array<{ _id: string; testCaseId: string }>>()
    for (const s of scripts) scriptToCaseId.set(s._id, s.testCaseId)
  }

  const tests: RunIssueTest[] = rows.map((row) => {
    const testCaseId = row.testScriptId
      ? scriptToCaseId.get(row.testScriptId)
      : undefined
    return {
      testId: row._id,
      testName: row.testName,
      testFile: row.testFile ?? null,
      ...(testCaseId ? { testCaseId } : {}),
      status: row.status,
      ...(row.issuesSummary ? { issuesSummary: row.issuesSummary } : {}),
      console: row.consoleLogEntries ?? [],
      network: row.networkLogEntries ?? [],
    }
  })

  tests.sort(compareByFileStatusName)

  return { runId, tests }
}
