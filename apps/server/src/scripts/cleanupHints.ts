/**
 * cleanupHints — one-off admin script to dedup and cap existing hints.
 *
 * Applies the same unified dedup + cap rules that `hintUpsert.ts`
 * enforces at runtime to the EXISTING hint collection, which built up
 * under the old two-function logic and has significant duplication.
 *
 * Dry-run by default — prints a before/after report without writing.
 * Pass `--apply` to commit the soft-deletes.
 *
 * Usage:
 *   npx tsx server/src/scripts/cleanupHints.ts              # dry-run
 *   npx tsx server/src/scripts/cleanupHints.ts --apply      # commit
 *   npx tsx server/src/scripts/cleanupHints.ts --variant X  # scope to one variant
 *   npx tsx server/src/scripts/cleanupHints.ts --unadopted-generator-sweep --apply
 *                                                          # sweep only
 *   npx tsx server/src/scripts/cleanupHints.ts --unadopted-generator-sweep \
 *     --before 2026-08-23 --apply   # where the boot migration merged the two
 *
 * This script reuses the matching helpers from `hintMatchers.ts` and
 * the `enforceCap` policy from `hintUpsert.ts` — no logic is
 * duplicated here. If runtime rules change, the cleanup script follows
 * automatically.
 */

import { config } from 'dotenv'
// Load env from repo-root .env (same path as server/src/index.ts uses)
// so MONGODB_URI and friends are available when running this script
// directly via tsx from the server directory.
config({ path: '../.env' })

// Host-side scripts talk to the mongo container via its host-mapped
// port. MONGODB_URI in .env points at the compose-internal URI (used by
// the backend container), which won't resolve from the host. Prefer
// MONGODB_HOST_URI if set; connectDB reads process.env.MONGODB_URI, so
// splice the host URI in before it runs. See docker-compose.dev.yml.
if (process.env.MONGODB_HOST_URI) {
  process.env.MONGODB_URI = process.env.MONGODB_HOST_URI
}

import { fileURLToPath } from 'node:url'
import { resolve as resolvePath } from 'node:path'
import { connectDB, disconnectDB } from '@server/db/connection.js'
import { Hint, type IHint } from '@server/db/models/Hint.js'
import * as hintRepo from '@server/domain/hints/hintRepository.js'
import { matchKey, computeScore } from '@server/domain/hints/hintMatchers.js'
import { enforceCap, resolveMaxHintsPerVariant } from '@server/domain/hints/hintUpsert.js'

interface CleanupReport {
  variantId: string
  beforeActive: number
  duplicateGroupsCollapsed: number
  hintsDeactivatedByDedup: number
  hintsEvictedByCap: number
  afterActive: number
}

async function cleanupVariant(
  variantId: string,
  apply: boolean
): Promise<CleanupReport> {
  const hints = await hintRepo.findAllForVariant(variantId)
  const active = hints.filter(l => l.active !== false)

  const report: CleanupReport = {
    variantId,
    beforeActive: active.length,
    duplicateGroupsCollapsed: 0,
    hintsDeactivatedByDedup: 0,
    hintsEvictedByCap: 0,
    afterActive: active.length,
  }

  // Group active hints by match key. Within each group > 1, keep the
  // highest-scoring winner and soft-delete the rest. Tiebreak: earliest
  // createdAt wins (oldest survivor retains history).
  const groups = new Map<string, IHint[]>()
  for (const hint of active) {
    const key = matchKey(hint)
    // Skip sentinels — they can never match each other anyway.
    if (key.endsWith(':none:')) continue
    const bucket = groups.get(key) || []
    bucket.push(hint)
    groups.set(key, bucket)
  }

  const toDeactivate: IHint[] = []
  for (const [, bucket] of groups) {
    if (bucket.length < 2) continue
    report.duplicateGroupsCollapsed++

    // Sort: highest score first, tiebreak by earliest createdAt
    bucket.sort((a, b) => {
      const scoreDiff = computeScore(b) - computeScore(a)
      if (scoreDiff !== 0) return scoreDiff
      const aTime = a.createdAt ? new Date(a.createdAt).getTime() : 0
      const bTime = b.createdAt ? new Date(b.createdAt).getTime() : 0
      return aTime - bTime
    })
    // Winner = bucket[0]. Losers get deactivated.
    for (let i = 1; i < bucket.length; i++) {
      toDeactivate.push(bucket[i])
    }
  }

  report.hintsDeactivatedByDedup = toDeactivate.length

  if (apply) {
    for (const hint of toDeactivate) {
      await hintRepo.deactivateHint(hint._id, 'Removed because it said the same thing as another note.')
    }
    // Now enforce the cap. Pass an empty grace set so the cleanup
    // treats all remaining hints as evictable — cleanup doesn't
    // respect per-run grace because its "run" is synthetic.
    report.hintsEvictedByCap = await enforceCap(
      variantId,
      new Set<string>(),
      (level, msg) => console.log(`  [${level}] ${msg}`)
    )
    report.afterActive = await hintRepo.countActiveForVariant(variantId)
  } else {
    // Dry-run: simulate cap enforcement without writing. Use the
    // resolver so the dry-run reflects the same env-resolved cap that
    // the apply path's `enforceCap` would use.
    const remaining = active.length - toDeactivate.length
    report.hintsEvictedByCap = Math.max(0, remaining - resolveMaxHintsPerVariant())
    report.afterActive = remaining - report.hintsEvictedByCap
  }

  return report
}

/** What one unadopted-generator sweep did. */
export interface UnadoptedGeneratorSweepReport {
  /** Active notes the generator wrote itself. */
  examined: number
  /** Removed: never adopted by any agent. */
  removed: number
  /** Kept: adopted at least once, so there is evidence they help. */
  survivedByAdoption: number
  /** Set only when nothing was in scope AND the corpus holds
   * `generated-script` rows, meaning this database ran the earlier
   * backfill that merged the two provenances. The count is how many
   * rows a `--before` cutoff would have to sort through. Its presence
   * is the difference between "nothing to do" and "cannot tell". */
  needsCutoff?: number
}

/** The reason stamped on every note this sweep removes. Plain, because
 * it renders on the Agent Memory screen. */
export const UNADOPTED_GENERATOR_REASON =
  'Removed because the generator filed it without review and no agent ever used it.'

/**
 * Remove the notes the generator wrote itself and nothing ever used.
 *
 * The generator once filed its own lessons straight from its
 * `done` call, past the per-test cap and past the judge. It wrote 617
 * of 772 stored notes and 23 of them were ever adopted. That path is
 * now closed; this removes what it left behind, so the notes that
 * survive stop competing with it for a place in the prompt.
 *
 * **Adoption is the survival test, not effectiveness.** Only 9 of the
 * 23 survivors have ever been effective, so testing on effectiveness
 * would cut to single digits. Adoption means an agent chose it, which
 * is the weaker but fairer bar for notes that have had few chances.
 *
 * **Two discriminators, because one database may have lost the first.**
 *
 * `source: 'generator'` is exact: only the deleted path ever wrote it,
 * and the boot backfill deliberately leaves it alone so the distinction
 * survives (see `backfillHintSourceArtifact`). Where those rows are
 * intact, no cutoff is needed.
 *
 * An earlier version of that backfill remapped `generator` onto
 * `generated-script`, and any database that booted it has the two
 * provenances merged: rows the generator filed unjudged now look
 * identical to rows the analyzer wrote reading a finished script.
 * Nothing stored tells them apart. For those, `before` is required and
 * is the moment that path was closed on that deployment — every
 * `generated-script` row older than it predates the new path and can
 * only be a legacy generator write.
 *
 * Without `before`, `generated-script` rows are never touched, however
 * old or unadopted. Guessing a cutoff would remove judged notes.
 *
 * **Removed means switched off.** `deactivateHint` is a soft delete, so
 * this is reversible and the BI rows that reference these ids by value
 * do not end up dangling. Idempotent: a second run finds nothing,
 * because the first run flipped `active`.
 *
 * Runs ALONE. It is deliberately not folded into `cleanupVariant`,
 * whose duplicate and cap passes operate on every active note
 * regardless of who wrote it and would remove analyzer and healer notes
 * as a side effect.
 */
export async function sweepUnadoptedGeneratorHints(
  apply: boolean,
  before?: Date,
): Promise<UnadoptedGeneratorSweepReport> {
  const scope: Record<string, unknown>[] = [{ source: 'generator' }]
  if (before) scope.push({ source: 'generated-script', createdAt: { $lt: before } })

  const candidates = await Hint.find({
    $or: scope,
    active: true,
    deletedAt: { $exists: false },
  })
    .select({ _id: 1, adoptedCount: 1 })
    .lean<Array<{ _id: string; adoptedCount?: number }>>()
    .exec()

  const unadopted = candidates.filter(h => (h.adoptedCount ?? 0) <= 0)
  const report: UnadoptedGeneratorSweepReport = {
    examined: candidates.length,
    removed: unadopted.length,
    survivedByAdoption: candidates.length - unadopted.length,
  }

  // The silent-failure guard. A database whose backfill already merged
  // the two provenances has nothing under `source: 'generator'`, so
  // without a cutoff this reports a cheerful zero and the operator
  // believes the sweep ran.
  //
  // Two things stop it crying wolf. `generated-script` is also what the
  // analyzer writes normally, so its presence alone proves nothing —
  // the caller is told it MAY be the merged case, not that it is. And
  // once this sweep has run, `examined` is legitimately 0 forever
  // after, with live analyzer output still in the corpus; the reason
  // stamped on the rows it removed is what distinguishes "already done"
  // from "cannot tell", so a database carrying it is never nagged
  // again.
  if (!before && report.examined === 0) {
    const [merged, alreadySwept] = await Promise.all([
      Hint.countDocuments({
        source: 'generated-script',
        active: true,
        deletedAt: { $exists: false },
      }),
      Hint.countDocuments({ deactivationReason: UNADOPTED_GENERATOR_REASON }),
    ])
    if (merged > 0 && alreadySwept === 0) report.needsCutoff = merged
  }

  if (apply) {
    for (const hint of unadopted) {
      await hintRepo.deactivateHint(hint._id, UNADOPTED_GENERATOR_REASON)
    }
  }

  return report
}

function formatReport(r: CleanupReport): string {
  return (
    `  variant ${r.variantId}: ` +
    `${r.beforeActive} active → ${r.afterActive} ` +
    `(collapsed ${r.duplicateGroupsCollapsed} dup group(s), ` +
    `-${r.hintsDeactivatedByDedup} dup, -${r.hintsEvictedByCap} cap)`
  )
}

async function main() {
  const apply = process.argv.includes('--apply')
  // The unadopted-generator sweep runs on its own. The default path's
  // duplicate and cap passes touch every active note regardless of who
  // wrote it, so running them alongside the sweep would remove analyzer
  // and healer notes that this mode promises to leave alone.
  const sweepOnly = process.argv.includes('--unadopted-generator-sweep')
  const beforeArgIdx = process.argv.indexOf('--before')
  const beforeRaw = beforeArgIdx !== -1 ? process.argv[beforeArgIdx + 1] : undefined
  const before = beforeRaw ? new Date(beforeRaw) : undefined
  if (beforeRaw && Number.isNaN(before!.getTime())) {
    console.error(`--before: "${beforeRaw}" is not a date I can read. Try 2026-08-23.`)
    process.exit(1)
  }
  const variantArgIdx = process.argv.indexOf('--variant')
  const variantFilter =
    variantArgIdx !== -1 ? process.argv[variantArgIdx + 1] : undefined

  console.log(`cleanupHints — ${apply ? 'APPLY' : 'DRY-RUN'} mode`)
  if (sweepOnly) console.log('  unadopted-generator sweep only (no dedup, no cap)')
  if (variantFilter && !sweepOnly) console.log(`  scoped to variant ${variantFilter}`)
  console.log()

  await connectDB()

  try {
    if (sweepOnly) {
      const r = await sweepUnadoptedGeneratorHints(apply, before)
      console.log(
        `Generator-written active notes: ${r.examined}
` +
        `  removed (never adopted): ${r.removed}
` +
        `  kept (adopted at least once): ${r.survivedByAdoption}`,
      )
      if (r.needsCutoff !== undefined) {
        console.log()
        console.log(
          `Nothing was in scope, and this sweep has not run here before.

` +
          `This database holds ${r.needsCutoff} active note(s) marked 'generated-script'. Some or all
` +
          `of those may be the generator's own notes: an earlier version of the boot
` +
          `migration moved them into the same bucket the analyzer writes to, and where
` +
          `that happened the two can no longer be told apart by what is stored. They may
` +
          `equally all be the analyzer's, in which case there is genuinely nothing to do.

` +
          `If this deployment ran that migration, re-run with --before <date>, where
` +
          `<date> is when the generator stopped filing its own notes here. Notes older
` +
          `than that predate the analyzer's path and can only be the generator's.`,
        )
      }
      if (!apply) {
        console.log()
        console.log('Dry-run complete. Re-run with --apply to commit changes.')
      }
      return
    }

    const variantIds: string[] = variantFilter
      ? [variantFilter]
      : await Hint.distinct('variantId')

    console.log(`Found ${variantIds.length} variant(s) with hints\n`)

    let totalBefore = 0
    let totalAfter = 0
    let totalDup = 0
    let totalEvicted = 0

    for (const variantId of variantIds) {
      const report = await cleanupVariant(variantId, apply)
      totalBefore += report.beforeActive
      totalAfter += report.afterActive
      totalDup += report.hintsDeactivatedByDedup
      totalEvicted += report.hintsEvictedByCap
      console.log(formatReport(report))
    }

    console.log()
    console.log(
      `Total: ${totalBefore} → ${totalAfter} active ` +
      `(-${totalDup} dup, -${totalEvicted} cap)`
    )
    if (!apply) {
      console.log()
      console.log('Dry-run complete. Re-run with --apply to commit changes.')
    }
  } finally {
    await disconnectDB()
  }
}

// Only run when invoked as a script — importing it (e.g. from a test
// exercising the sweep) must not connect to Mongo. Matches
// `migrateLegacyRunReports.ts`.
if (process.argv[1] && fileURLToPath(import.meta.url) === resolvePath(process.argv[1])) {
  main().catch(err => {
    console.error('cleanupHints failed:', err)
    process.exit(1)
  })
}
