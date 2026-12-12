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
import { errorText, loadErrorPlace, type LoadError } from './runLogLines.js'

export interface LoadFailure {
  /** Plain-language reason for the operator, shown on the run. When
   * Playwright named the files that didn't compile, it ends with each
   * one's place and the compiler's message, line breaks kept. */
  operatorMessage: string
  /** The reason's first sentence alone, in fixed words, for the run log
   * line that says the run couldn't run its tests. */
  headline: string
  /** Technical detail for the debug log + the Sentry report. */
  logDetail: string
  /** The files that didn't compile, as Playwright reported them. The run
   * log gives each its own line. */
  loadErrors: LoadError[]
}

/** A load failure's reason: the fixed sentence, then each file that didn't
 * compile, where, and the compiler's message. */
function withLoadErrors(headline: string, loadErrors: readonly LoadError[]): string {
  const blocks = loadErrors.map(e => [loadErrorPlace(e), errorText(e.message, false)].filter(Boolean).join('\n')).filter(Boolean)
  return blocks.length ? `${headline}\n\n${blocks.join('\n\n')}` : headline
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
  /** What Playwright reported as not compiling or loading
   * (`parseLoadErrorsFromResultsJson`). They add to the reason. One that
   * names a file also marks the run as partly failed to load on its own,
   * whatever the counts say: a run of several data rows can collect more
   * results than it prepared scripts while one file never loaded. */
  loadErrors?: readonly LoadError[]
}): LoadFailure | null {
  const { prepared, collected, result } = input
  const loadErrors = [...(input.loadErrors ?? [])]

  // Nothing was prepared for execution → not this check's concern. The
  // plan/generate-only and resume-all-green early-returns own that path.
  if (prepared === 0) return null

  // A test setting this server can't use (`TEST_CONNECTIONS_PER_SECOND`)
  // already says what is wrong and who fixes it. Trying again won't help.
  if (result?.spawnError instanceof TestSettingInvalid) {
    return {
      operatorMessage: result.spawnError.message,
      headline: result.spawnError.message,
      logDetail: `Playwright not started: ${result.spawnError.message}`,
      loadErrors: [],
    }
  }

  if (result?.spawnError) {
    const headline = "Couldn't run the tests because the test runner failed to start. Try again. If it keeps happening, ask whoever runs OttoTester here to check the server log."
    return {
      operatorMessage: headline,
      headline,
      logDetail: `Playwright failed to spawn: ${result.spawnError.message}`,
      loadErrors: [],
    }
  }

  // Prepared ≥1 but Playwright collected ZERO tests — nothing loaded. A normal
  // run (even one where every test fails or is skipped) collects > 0. This is
  // count-based, so it holds even when `result` is absent.
  if (collected === 0) {
    const headline = loadErrors.length
      ? "Couldn't run the tests — a test file didn't compile or load."
      : "Couldn't run the tests — a test failed to load (usually a broken import or a script that won't compile)."
    return {
      operatorMessage: withLoadErrors(headline, loadErrors),
      headline,
      logDetail: `Prepared ${prepared} script(s) but Playwright collected 0 tests — load/collection failure (exit ${result?.exitCode ?? 'unknown'}).`,
      loadErrors,
    }
  }

  // A file Playwright names as not compiling or loading: some tests never
  // ran, even when the counts look whole (each data row adds results).
  // Only an error that names a file counts, so an error from elsewhere,
  // such as a worker that stopped, doesn't mark a run that loaded.
  if (loadErrors.some(e => e.file)) {
    const headline = "Couldn't run all the tests — some of them failed to load."
    return {
      operatorMessage: withLoadErrors(headline, loadErrors),
      headline,
      logDetail: `Prepared ${prepared}, collected ${collected}; Playwright reported ${loadErrors.length} load error(s) (exit ${result?.exitCode ?? 'unknown'}).`,
      loadErrors,
    }
  }

  // Partial collection: fewer collected than prepared. Only a FAILURE when
  // stderr shows a load/compile error — otherwise it's most likely legitimate
  // skips/filtering and must not false-positive into Sentry.
  if (result && collected < prepared && LOAD_ERROR_RE.test(result.stderrTail)) {
    const headline = "Couldn't run all the tests — some of them failed to load."
    return {
      operatorMessage: withLoadErrors(headline, loadErrors),
      headline,
      logDetail: `Prepared ${prepared}, collected ${collected}; stderr shows a load/compile error (exit ${result.exitCode ?? 'unknown'}).`,
      loadErrors,
    }
  }

  return null
}
