/**
 * How long a test may wait for an email, and the extra time a run's
 * Playwright process gets for those waits.
 *
 * The process has a hard time limit (`spawnTimeoutForPacing`), which
 * stops a run that hangs. `waitForEmail` (the `tests/mail.ts` helper,
 * `MAIL_HELPER_SOURCE` in `application/fixtures/runtime.ts`) may wait up
 * to `EMAIL_WAIT_MAX_MS` per call and makes its own test's time limit
 * longer to fit, so without this allowance the process limit could still
 * cut a permitted wait short. The executor counts the calls in the run
 * folder's spec copies and adds the longest wait for each, so the limit
 * stays bounded and every wait fits.
 *
 * Lives beside `cleanupOutcome.ts`, which holds the cleanup's time limit
 * for the same reason: the executor needs the number and can't import the
 * application layer, and the helper source reads it from here.
 */
import * as fs from 'fs'
import * as path from 'path'

/** The longest one `waitForEmail` call may wait: five minutes. */
export const EMAIL_WAIT_MAX_MS = 300_000

/** Added to a test's time limit beyond its wait: the last look at the
 * mailbox, and the report step. */
export const EMAIL_WAIT_MARGIN_MS = 10_000

/** Mail received this long before a reader started still counts, for a
 * mail server whose clock is slightly behind OttoTester's. Used by the
 * test helper and by the agents' mailbox tool alike. */
export const EMAIL_CLOCK_ALLOWANCE_MS = 2_000

/** A call to the helper in a spec's source. */
const CALL = /\bwaitForEmail\s*\(/g

/**
 * The extra time the run's process gets for email waits: the longest
 * wait, plus the margin, for every `waitForEmail` call in every
 * `*.spec.ts` under `<runDir>/tests`. A call inside a loop is counted
 * once. Zero when nothing waits for an email, or there is no tests folder.
 */
export function emailWaitAllowanceMs(runDir: string): number {
  const testsDir = path.join(runDir, 'tests')
  let entries: string[]
  try {
    entries = fs.readdirSync(testsDir, { recursive: true }) as string[]
  } catch {
    return 0
  }
  let calls = 0
  for (const rel of entries) {
    if (!rel.endsWith('.spec.ts')) continue
    try {
      calls += (fs.readFileSync(path.join(testsDir, rel), 'utf-8').match(CALL) ?? []).length
    } catch {
      // A file that can't be read can't wait for an email either.
    }
  }
  return calls * (EMAIL_WAIT_MAX_MS + EMAIL_WAIT_MARGIN_MS)
}
