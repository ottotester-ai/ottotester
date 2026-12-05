/**
 * Turn off Agent Memory hints learned from the site under test
 * rate-limiting a run.
 *
 * ## Why
 *
 * Until hint extraction began skipping rate-limited failures, a run the
 * site answered with "too many requests" taught the extractor to save
 * what it saw. On one USPTO variant, a single such run left two hints
 * telling every later generator run to check for the rate-limit alert.
 * On a page that isn't rate-limited, the generator can't see that check
 * working, so it refused to save tests. A rate limit is about the run's
 * pacing (the "Pause between test steps" setting), not about how to write
 * the test.
 *
 * New hints can no longer come from a rate-limited failure. This pass
 * retires the ones already saved.
 *
 * ## Once per hint
 *
 * The work is in `retireRateLimitHints`, in the hint repository. It
 * stamps every hint it looks at (`rateLimitReviewedAt`) and only looks at
 * unstamped ones, so a hint a person turns back on in Agent Memory stays
 * on across restarts. Matching active hints alone would turn it off again
 * at the next start. No install-wide "done" record: no startup repair
 * keeps one, and the per-hint stamp follows the field-presence check the
 * other hint backfills use.
 *
 * ## Rolling back
 *
 * It turns hints off with a reason and adds one optional field. Both are
 * read by an older release like any other value, so this does not move
 * `OLDEST_COMPATIBLE_VERSION`. Every hint it turned off can be turned
 * back on.
 *
 * ## Safety
 *
 * Idempotent and writes nothing when no hint matches. Best-effort, like
 * the other hint backfills: a failure is logged and does not stop
 * startup. Logs counts only.
 */
import { retireRateLimitHints as retire } from '@server/domain/hints/hintRepository.js'

/** The reason Agent Memory shows on a hint this pass turned off. */
export const RATE_LIMIT_HINT_REASON = 'Learned from the site rate-limiting a run'

export async function retireRateLimitHints(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<{ deactivated: number; reviewed: number }> {
  const result = await retire(RATE_LIMIT_HINT_REASON)
  if (result.reviewed > 0) {
    log('info', `${result.deactivated} hint(s) turned off, ${result.reviewed} reviewed`)
  }
  return result
}
