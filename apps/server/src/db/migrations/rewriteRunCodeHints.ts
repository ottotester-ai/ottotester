/**
 * Bring saved hints about running code in the browser up to date.
 *
 * ## Why
 *
 * The hint catalog used to name a browser tool that doesn't exist,
 * `browser_run_code`, and told agents to wrap their code in an
 * immediately-called function. The real tool, `browser_run_code_unsafe`,
 * takes a function of the page, `async (page) => { ... }`, and the wrapped
 * form fails on it. The catalog is fixed, but a hint it matched was saved
 * with its words at the time, and saved hints are shown to agents. So
 * copies saved on an install would keep the wrong advice.
 *
 * This pass finds saved hints whose text is exactly one of the three old
 * catalog texts. The two the catalog kept get their new text. Copies of
 * the one it removed, about top-level `await`, are retired the way a
 * deleted hint is: the real tool can no longer give the error it was for.
 * A hint a person edited no longer matches exactly, so it is left alone.
 *
 * ## Rolling back
 *
 * It rewrites stored hint text, so it falls under
 * `OLDEST_COMPATIBLE_VERSION`. That already names the first release that
 * ships this pass, so it isn't moved here. An older release reads the new
 * text like any other, but starting it again would not restore the old
 * text or bring the retired hints back.
 *
 * ## Safety
 *
 * Idempotent: once rewritten or retired, no hint matches again, and a
 * start with nothing to do makes one read and no write. Best-effort, like
 * the other hint updates: a failure is logged and does not stop startup.
 * Logs counts only.
 */
import { rewriteHintTexts } from '@server/domain/hints/hintRepository.js'
import { RUN_CODE_EXPECT_HINT, RUN_CODE_STATEMENTS_HINT } from '@server/domain/hints/patternMatcher.js'

/** Why a retired hint was removed, as Agent Memory shows it. */
export const RETIRED_RUN_CODE_HINT_REASON = 'Removed because this advice about running code in the browser no longer applies.'

/** The catalog's old texts, exactly as it wrote them into saved hints. */
export const OLD_RUN_CODE_HINTS = {
  statements: 'browser_run_code executes expressions only, not statements. Wrap in IIFE: (async () => { const x = 1; return x })()',
  expect: "browser_run_code doesn't have expect(). Return a boolean expression instead, e.g., element !== null",
  topLevelAwait: 'Top-level await not supported in browser_run_code. Wrap in async IIFE: (async () => { await something(); return result })()',
} as const

export async function rewriteRunCodeHints(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<{ rewritten: number; retired: number }> {
  const result = await rewriteHintTexts(
    [
      { from: OLD_RUN_CODE_HINTS.statements, to: RUN_CODE_STATEMENTS_HINT },
      { from: OLD_RUN_CODE_HINTS.expect, to: RUN_CODE_EXPECT_HINT },
    ],
    [OLD_RUN_CODE_HINTS.topLevelAwait],
    RETIRED_RUN_CODE_HINT_REASON,
  )
  if (result.rewritten + result.retired > 0) {
    log('info', `${result.rewritten} hint(s) rewritten, ${result.retired} retired`)
  }
  return result
}
