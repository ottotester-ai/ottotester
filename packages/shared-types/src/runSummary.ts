/**
 * Whether a finished run failed, read from its summary. Shared by the
 * server and the screen.
 *
 * ## Why this is here
 *
 * A run's summary counts tests only. A sign-in or seed step that fails is
 * counted apart, in `setupFailed`, and the tests that needed it are skipped,
 * so a run whose sign-in failed has 0 failed tests. Every place that asks
 * "did this run fail?" has to look at both numbers, or it calls that run
 * passed: the CI status, the run-failed alert, the Results page badge and
 * the workspace widget. One rule, read by all of them, so they cannot
 * disagree about the same run.
 */

/** The parts of a run summary the rule reads. `setupFailed` is absent on
 * runs saved before it existed, which counted setup steps as tests. */
export interface RunSummaryFailures {
  failed: number
  setupFailed?: number
}

/** True when a test or a setup step failed. */
export function runSummaryHasFailure(summary: RunSummaryFailures | null | undefined): boolean {
  if (!summary) return false
  return summary.failed > 0 || (summary.setupFailed ?? 0) > 0
}

/**
 * The sentence for sign-in or setup steps that failed, or null when none
 * did. The run alerts (in-app, email, Slack) and the run's card on the
 * Results page all say this one sentence, because the counts beside it
 * leave setup steps out: "0 failed" alone would read as a passing run.
 */
export function setupFailedSentence(setupFailedCount: unknown): string | null {
  const n = typeof setupFailedCount === 'number' ? setupFailedCount : 0
  if (n <= 0) return null
  return n === 1
    ? 'A sign-in or setup step failed, so the tests that need it did not run.'
    : `${n} sign-in or setup steps failed, so the tests that need them did not run.`
}

/**
 * The sentence for tests the generator was asked for and could not write,
 * or null when it wrote them all. Said by the run alerts and the run page,
 * because the counts beside it are of tests that ran: a run that lost a test
 * would otherwise read "4 of 4 passed". A test that wasn't written does not
 * make the run fail, so `runSummaryHasFailure` does not read this count.
 */
export function generationFailedSentence(generationFailedCount: unknown): string | null {
  const n = typeof generationFailedCount === 'number' ? generationFailedCount : 0
  if (n <= 0) return null
  return n === 1
    ? '1 test was not written, so it did not run.'
    : `${n} tests were not written, so they did not run.`
}
