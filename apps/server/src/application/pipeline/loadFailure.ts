/**
 * Classify whether a Playwright run FAILED TO LOAD/COLLECT its tests — an
 * infrastructure error (broken import, compile error, runner crash) as opposed
 * to a normal run where tests ran and some failed.
 *
 * Before this, a load failure exited the subprocess non-zero, the exit code was
 * discarded, and the run silently reported "0 passed, 0 failed, 0 skipped,
 * completed". This turns that class of failure into a loud, reported error —
 * WITHOUT flagging ordinary assertion failures (which must NOT become Sentry
 * noise).
 */
import type { PlaywrightRunResult } from '@server/infrastructure/playwright/index.js'
import { TestSettingInvalid } from '@server/infrastructure/playwright/testUser.js'

export interface LoadFailure {
  /** Plain-language reason for the operator, shown on the run. */
  operatorMessage: string
  /** Technical detail for the run log + the Sentry report. */
  logDetail: string
}

/** stderr signatures of a load/compile failure (vs a test assertion failure,
 * which never prints these). Conservative — only well-known load errors. */
const LOAD_ERROR_RE =
  /Cannot find module|Cannot use import statement|SyntaxError|TransformError|No tests found|Cannot resolve/i

/**
 * Returns a LoadFailure (→ mark the run failed + report to Sentry) or null (the
 * run executed normally; assertion failures classify as null).
 *
 * Detection is COUNT-BASED so it's correct on every execute path (single, multi-
 * row, healer re-run) regardless of which Playwright pass we have a `result`
 * for. `collected` is read from the run's final state, so it reflects the LAST
 * pass (the healer resets+repopulates it). `result` is BEST-EFFORT enrichment
 * (exit code + stderr excerpt) — it may be null (a path we didn't capture) or
 * from an earlier pass; the error reason never depends on it.
 *
 * Note `prepared` (scripts) and `collected` (test results — row-multiplied for
 * multi-row) are different units, so the only universally-reliable signal is
 * `collected === 0` (nothing ran at all). The partial check is a conservative
 * secondary that only fires alongside a stderr load-error.
 *
 * Signals, most precise first:
 *   - the subprocess never started (spawnError);
 *   - prepared ≥1 but Playwright collected 0 tests — nothing loaded (a
 *     loaded-but-skipped spec still streams skipped results, so 0 means a
 *     load/collection failure, not "all skipped");
 *   - collected FEWER than prepared AND stderr shows a load/compile error (a
 *     partial collection failure). A bare count gap with no load-error signal
 *     is treated as legitimate skips/filtering — NOT failed.
 */
export function classifyLoadFailure(input: {
  prepared: number
  collected: number
  result: Pick<PlaywrightRunResult, 'exitCode' | 'signal' | 'spawnError' | 'stderrTail'> | null
}): LoadFailure | null {
  const { prepared, collected, result } = input

  // Nothing was prepared for execution → not this check's concern. The
  // plan/generate-only and resume-all-green early-returns own that path.
  if (prepared === 0) return null

  // A test setting this server can't use (`TEST_CONNECTIONS_PER_SECOND`)
  // already says what is wrong and who fixes it. Trying again won't help.
  if (result?.spawnError instanceof TestSettingInvalid) {
    return {
      operatorMessage: result.spawnError.message,
      logDetail: `Playwright not started: ${result.spawnError.message}`,
    }
  }

  if (result?.spawnError) {
    return {
      operatorMessage:
        "Couldn't run the tests because the test runner failed to start. Try again. If it keeps happening, ask whoever runs OttoTester here to check the server log.",
      logDetail: `Playwright failed to spawn: ${result.spawnError.message}`,
    }
  }

  // Prepared ≥1 but Playwright collected ZERO tests — nothing loaded. A normal
  // run (even one where every test fails or is skipped) collects > 0. This is
  // count-based, so it holds even when `result` is absent.
  if (collected === 0) {
    return {
      operatorMessage:
        "Couldn't run the tests — a test failed to load (usually a broken import or a script that won't compile).",
      logDetail: `Prepared ${prepared} script(s) but Playwright collected 0 tests — load/collection failure (exit ${result?.exitCode ?? 'unknown'}).`,
    }
  }

  // Partial collection: fewer collected than prepared. Only a FAILURE when
  // stderr shows a load/compile error — otherwise it's most likely legitimate
  // skips/filtering and must not false-positive into Sentry.
  if (result && collected < prepared && LOAD_ERROR_RE.test(result.stderrTail)) {
    return {
      operatorMessage: "Couldn't run all the tests — some of them failed to load.",
      logDetail: `Prepared ${prepared}, collected ${collected}; stderr shows a load/compile error (exit ${result.exitCode ?? 'unknown'}).`,
    }
  }

  return null
}
