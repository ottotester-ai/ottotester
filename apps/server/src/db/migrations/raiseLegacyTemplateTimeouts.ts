/**
 * Raise run-template timeouts that were left at a shipped default.
 *
 * ## Why
 *
 * The schema used to default `playwrightTimeout` to 10000 for replay
 * and 5000 for generation and resume, and four call sites fell back to a
 * literal 5000. None of those can complete a real federated sign-in — two
 * page loads and three form submissions against a third-party identity
 * provider — so a run's sign-in fixture failed with a bare "Test timeout of
 * Nms exceeded" that read as a broken credential.
 *
 * New templates get the raised default from the schema. Existing rows do
 * not, and they are the ones already in operators' hands.
 *
 * The default later moved again, from 30s to three minutes, so a browser
 * action's own two-minute limit fits inside a test. 30s joined the
 * shipped defaults then, and this same pass moves those rows too: there is
 * one list of defaults nobody chose and one target, not a pass per move.
 *
 * ## Rolling back
 *
 * The field and its format stay the same, and an older release reads the
 * raised number like any other, so this does not move
 * `OLDEST_COMPATIBLE_VERSION`. Starting the previous version after an
 * update still works; its templates just keep the longer limit.
 *
 * ## Why "equals a shipped default" and not "below the floor"
 *
 * A value below the floor might be a stale default nobody chose, or a
 * number an operator deliberately set. Those deserve opposite treatment,
 * and only the first is ours to change. Matching the exact values this
 * codebase has shipped separates them: anything else — the 15000 found in
 * the field, for instance — is a decision and is left alone.
 *
 * The same posture as the prompt seeder, which refuses to overwrite a
 * prompt an operator has ever edited.
 *
 * ## Safety
 *
 * Idempotent: a second run matches nothing, because the first raised every
 * matching row above the shipped-default values. Best-effort, matching the
 * adjacent boot migrations — a failure is logged and does not prevent
 * startup, since a too-short timeout is a degraded run rather than a
 * corrupt one. Logs counts only, never per-row values.
 */
import { RunTemplate } from '@server/db/models/RunTemplate.js'
import {
  DEFAULT_PLAYWRIGHT_TIMEOUT_MS,
  SHIPPED_DEFAULT_TIMEOUTS_MS,
} from '@server/domain/runTemplates/timeoutDefaults.js'

export interface RaiseLegacyTemplateTimeoutsResult {
  /** Rows moved to the new default. */
  raised: number
  /** Rows carrying a value nobody shipped — an operator's choice, untouched. */
  keptOperatorValue: number
}

export async function raiseLegacyTemplateTimeouts(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<RaiseLegacyTemplateTimeoutsResult> {
  try {
    // Everything at or below the new default that is NOT a shipped value is
    // an operator's number. Counted for the log line so the operator can see
    // what was deliberately skipped, not just what changed.
    const keptOperatorValue = await RunTemplate.countDocuments({
      playwrightTimeout: {
        $lt: DEFAULT_PLAYWRIGHT_TIMEOUT_MS,
        $nin: SHIPPED_DEFAULT_TIMEOUTS_MS,
      },
    })

    // `strict: false`: `playwrightTimeout` lives on each kind's schema, not
    // on the base `RunTemplate` one. Under the default strict mode an
    // update through the base model drops every path its schema lacks, so
    // this `$set` was emptied and the pass raised nothing, while a mocked
    // model said otherwise. The filter needs no option: queries keep
    // unknown paths. Covered against real Mongo in
    // `runTemplateTimeLimits.integration.test.ts`.
    const res = await RunTemplate.updateMany(
      { playwrightTimeout: { $in: SHIPPED_DEFAULT_TIMEOUTS_MS } },
      { $set: { playwrightTimeout: DEFAULT_PLAYWRIGHT_TIMEOUT_MS } },
      { strict: false },
    )
    const raised = res.modifiedCount ?? 0

    if (raised > 0 || keptOperatorValue > 0) {
      // The caller supplies the module prefix, matching the adjacent boot
      // migrations — self-prefixing here would double it in the log line.
      log(
        'info',
        `raised ${raised} template(s) to ${DEFAULT_PLAYWRIGHT_TIMEOUT_MS}ms; ` +
          `left ${keptOperatorValue} operator-set value(s) alone`,
      )
    }
    return { raised, keptOperatorValue }
  } catch (err) {
    // Best-effort, as with the adjacent boot migrations. A template stuck on
    // an old default degrades sign-in; a failed boot takes the whole service
    // down. The former is recoverable by hand, the latter is not.
    log('warn', `skipped: ${(err as Error)?.message ?? String(err)}`)
    return { raised: 0, keptOperatorValue: 0 }
  }
}
