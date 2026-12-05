/**
 * Move `Hint.source` from naming a writer to naming an artifact.
 *
 * The field used to answer two different questions depending on the
 * row. `generator` said who decided the lesson: the generator agent,
 * writing straight to the corpus from its `done` call. `healer` said
 * what taught it: a heal, which the analyzer read and decided on. So
 * the field could answer neither question reliably, and a rollup by
 * `source` read as three agents when only two ever wrote anything.
 *
 * With the analyzer the only writer, "who" is a constant and carries
 * no information, so the field records the artifact instead:
 *
 *   - `healer` → `heal-analysis`   (already an artifact, just spelled
 *                as an agent; the analyzer decided those)
 *
 * **Two legacy values are deliberately NOT remapped.**
 *
 * `analyzer` cannot be. Rows carrying it came from either the failure
 * path or the generation-plan path, and nothing stored distinguishes
 * them — `sourceRunId` and `sourceTestName` are set identically by
 * both. Guessing would put a confident wrong value on ~250 rows and a
 * later reader could not tell the guess from a fact.
 *
 * `generator` must not be. The obvious mapping is `generated-script`,
 * and it is wrong: `generated-script` means the analyzer read a
 * finished script and decided, while a `generator` row means the
 * generator filed it itself with nothing judging it. Those are
 * different provenances and telling them apart is the whole point of
 * this change — collapsing them would make it impossible to ask afterwards
 * whether the change worked, and would leave the `cleanupHints` sweep unable to
 * find the rows it exists to remove. The value stays as legacy.
 *
 * Idempotency
 * ───────────
 * The filter matches one legacy value, so a second run matches
 * nothing. Rows written after this ships already carry an artifact
 * value and are never touched. Safe to re-run, and it runs on every
 * boot precisely so a deployment that rolls back and forward again
 * lands in the same state.
 *
 * Runs against the OLTP connection only; nothing in the BI store keys
 * off `source`.
 */
import { Hint } from '@server/db/models/index.js'

export interface BackfillHintSourceArtifactResult {
  /** Rows moved from `healer` to `heal-analysis`. */
  healAnalysis: number
  /** Rows left on the legacy `analyzer` value on purpose. `undefined`
   * on a no-op boot: the count only exists to be logged alongside a
   * move, and running it every startup would be a collection scan for
   * a line nobody prints. */
  leftAsLegacyAnalyzer?: number
}

export async function backfillHintSourceArtifact(): Promise<BackfillHintSourceArtifactResult> {
  const healed = await Hint.updateMany(
    { source: 'healer' },
    { $set: { source: 'heal-analysis' } },
  )

  const result: BackfillHintSourceArtifactResult = {
    healAnalysis: healed.modifiedCount ?? 0,
  }

  // Nothing moves on almost every boot after the first, so the count of
  // legacy rows is only worth paying for when there is a line to print.
  if (result.healAnalysis > 0) {
    result.leftAsLegacyAnalyzer = await Hint.countDocuments({ source: 'analyzer' })
    console.log(
      `[backfillHintSourceArtifact] ${result.healAnalysis} → heal-analysis, ` +
        `${result.leftAsLegacyAnalyzer} left as legacy 'analyzer' (cannot be split after the fact)`,
    )
  }

  return result
}
