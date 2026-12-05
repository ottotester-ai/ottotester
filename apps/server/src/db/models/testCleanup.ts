/**
 * How a test's cleanup ended, saved with each run's results. A test that
 * creates data removes it after itself, and this is what the run keeps
 * of that: whether a cleanup was expected, how the last one ended, and
 * every one that couldn't be confirmed, from every pass, with the name
 * the test typed.
 *
 * Its own module, with no Mongoose, so the run model, the evidence
 * reader in `infrastructure/playwright/` and the shared types all read
 * the one list, as `executionStatus.ts` does for statuses.
 */

/** How one cleanup ended. "Nothing to clean up" is never saved as an
 * outcome: a test with no evidence never tried to create anything.
 * "Already gone" only when the test said it removed the record itself
 * (`noteRemoved`); a lookup that finds nothing otherwise can't tell a
 * removed record from a search that missed it. */
export const TEST_CLEANUP_OUTCOMES = ['cleaned-up', 'already-gone', 'not-confirmed'] as const
export type TestCleanupOutcome = (typeof TEST_CLEANUP_OUTCOMES)[number]

/** Why a cleanup is "not confirmed", from a fixed list so a warning never
 * carries an error's own text: the cleanup errored, ran past its own time
 * limit, removed the record but still found it, couldn't tell whether the
 * record was there, couldn't find a record the test never said it removed,
 * or never finished because the run stopped. */
export const TEST_CLEANUP_REASONS = ['error', 'timed-out', 'still-there', 'lookup-failed', 'not-found', 'did-not-run'] as const
export type TestCleanupReason = (typeof TEST_CLEANUP_REASONS)[number]

/** The most of a record's name a warning shows. Records are kept and told
 * apart by their full name (up to `TEST_CLEANUP_RECORD_KEEP_MAX`), and cut
 * only where they are shown. */
export const TEST_CLEANUP_RECORD_MAX = 60
/** The most of a record's name the run keeps, a bound on what a test can
 * write rather than a cut for display. */
export const TEST_CLEANUP_RECORD_KEEP_MAX = 500

/** When a test's cleanup runs: right after the test, or, for a test other
 * tests need, once the pass's tests are done. */
export type TestCleanupTiming = 'after-test' | 'after-pass'

/**
 * Whether a test cleans up what it creates, and when: false when it
 * doesn't, else when its cleanup runs. It cleans up when its plan has
 * cleanup steps, no note saying the app can't delete what it makes, and it
 * is a normal test. A sign-in step creates nothing.
 *
 * A test with a Provides label that some test on the variant requires
 * (`required`) can't clean up right after itself, since the tests that
 * require it need its data, even when its script still has a cleanup from
 * before it gained a requirer. Its data is removed once, after the pass's
 * tests are done (`'after-pass'`). The label alone is no reason: a later
 * test may reuse a provider nothing requires yet (ADR 0041), so one that
 * nothing requires cleans up right after itself like any other.
 *
 * `required` is the caller's to answer, from the chains it reads, so every
 * caller has to: the run's list of tests expected to clean up, what the
 * generator writes, and what the planner keeps.
 */
export function testPlansCleanup(
  tc: {
    type?: string
    stateId?: string
    cleanupSteps?: readonly unknown[]
    noCleanupReason?: string
  },
  required: boolean,
): TestCleanupTiming | false {
  if ((tc.cleanupSteps?.length ?? 0) === 0 || tc.noCleanupReason || tc.type === 'fixture') return false
  return tc.stateId && required ? 'after-pass' : 'after-test'
}

/** The ids of the tests some other test requires: every id a test's
 * links name. A sign-in step's id is among them too, which the rule never
 * asks about, since a sign-in step never cleans up. */
export function requiredTestIds(rows: ReadonlyArray<{ _id: string; dependencies?: readonly string[] }>): Set<string> {
  const required = new Set<string>()
  for (const r of rows) for (const id of r.dependencies ?? []) if (id !== r._id) required.add(id)
  return required
}

/** One cleanup that couldn't be confirmed: the record's name as the test
 * typed it, and why. */
export interface ITestCleanupUnconfirmed {
  record: string
  reason: TestCleanupReason
}

/** A test that left evidence of a record it may not have removed, but no
 * result to show it on: it stopped before it reported. Saved on the run,
 * so the line under the run's numbers can count and name it. */
export interface ITestCleanupWithoutResult {
  test: string
  records: string[]
}

/** A test's cleanup in one run. */
export interface ITestCleanup {
  /** The run expected this test to clean up, from its plan when it ran. */
  expected: boolean
  /** How the last pass's cleanup ended, when one was tried. */
  outcome?: TestCleanupOutcome
  /** Every cleanup not confirmed, from every pass. */
  unconfirmed?: ITestCleanupUnconfirmed[]
}
