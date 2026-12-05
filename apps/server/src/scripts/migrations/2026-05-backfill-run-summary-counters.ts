/**
 * Backfill: recompute `RunExecutionSummary.{totalTests, passed,
 * failed, skipped, timedOut, flaky, totalSteps}` from non-fixture
 * `TestExecution` rows.
 *
 * Why: the results reporter once counted PW fixture tests
 * (login/auth setup under `_fixtures/`) in the per-run summary's
 * counters. New runs now write summaries that exclude
 * fixtures, but historical docs are still inflated. The variant
 * dashboard's "Attention needed" health badge reads from these
 * summaries, so a fixture flake in any run within the 30-day trend
 * window keeps firing the badge until the run scrolls out — or
 * until this backfill runs.
 *
 * ── Safety: only update when math works out ──────────────────────
 * The results reporter has a path (resultsReporter.ts:542-559) where it
 * SKIPS a `TestExecution` write for a test whose title isn't in the
 * manifest, but STILL bumps the summary counters because the test
 * really ran. Legacy summaries can therefore have
 * `totalTests > (fixture rows + non-fixture rows)`. If we blindly
 * overwrote with the non-fixture count we'd silently subtract those
 * manifest-miss tests too — the script's job is "exclude fixtures,"
 * not "rebuild from TestExecution."
 *
 * Defense: compute fixture + non-fixture counters separately and
 * only update when `existing[field] == fixture[field] +
 * non_fixture[field]` for every field. Otherwise log + skip + leave
 * the summary untouched for manual inspection. Idempotent.
 *
 * ── Performance ──────────────────────────────────────────────────
 * Counter rebuild is a server-side `$group` per partition (fixture
 * vs non-fixture). Two round-trips per run, but no row materialization
 * — the per-run network payload is two ~256-byte aggregation results
 * regardless of run size.
 *
 * Not touched: `durationMs` (per-run wall clock, unaffected by which
 * tests we count), `runType`, `buildTag`, `environmentTag`,
 * `schemaVersion`, `createdAt`. The schema's existing
 * `RunExecutionSummary.{runId}` unique index covers the lookup.
 *
 * Usage (run inside the dev backend container — MONGODB_URI is set
 * in-container so no host override is needed):
 *
 *   docker compose -f docker-compose.dev.yml exec backend \
 *     npx tsx src/scripts/migrations/2026-05-backfill-run-summary-counters.ts            # apply
 *
 *   docker compose -f docker-compose.dev.yml exec backend \
 *     npx tsx src/scripts/migrations/2026-05-backfill-run-summary-counters.ts --dry-run  # preview only
 *
 * MONGODB_HOST_URI is honored if the script is ever run from the host
 * against a non-default Mongo port; the in-container path is the
 * supported invocation.
 */
import { config } from 'dotenv'
import path from 'path'
import { fileURLToPath } from 'url'

// Resolve repo-root .env from the script's own location so the
// invocation works regardless of CWD.
const __dirname = path.dirname(fileURLToPath(import.meta.url))
config({ path: path.resolve(__dirname, '../../../../../.env') })

if (process.env.MONGODB_HOST_URI) {
  process.env.MONGODB_URI = process.env.MONGODB_HOST_URI
}

import { connectDB, disconnectDB } from '@server/db/connection.js'
import { RunExecutionSummary } from '@server/db/models/RunExecutionSummary.js'
import { TestExecution } from '@server/db/models/TestExecution.js'
import { FIXTURE_PATH_REGEX } from '@server/infrastructure/playwright/fixtureFilter.js'

interface Args {
  dryRun: boolean
}

function parseArgs(argv: string[]): Args {
  return { dryRun: argv.includes('--dry-run') }
}

/** Counter shape — mirrors the subset of RunExecutionSummary fields
 * this backfill recomputes. */
interface Counters {
  totalTests: number
  passed: number
  failed: number
  skipped: number
  timedOut: number
  flaky: number
  totalSteps: number
}

const EMPTY_COUNTERS: Counters = {
  totalTests: 0,
  passed: 0,
  failed: 0,
  skipped: 0,
  timedOut: 0,
  flaky: 0,
  totalSteps: 0,
}

/** Add two counter records field-by-field. Used to check that
 * `existing == fixture + non_fixture` before applying any update. */
function add(a: Counters, b: Counters): Counters {
  return {
    totalTests: a.totalTests + b.totalTests,
    passed: a.passed + b.passed,
    failed: a.failed + b.failed,
    skipped: a.skipped + b.skipped,
    timedOut: a.timedOut + b.timedOut,
    flaky: a.flaky + b.flaky,
    totalSteps: a.totalSteps + b.totalSteps,
  }
}

/** Counter recompute as a single Mongo `$group` aggregation — server-
 * side. The `$match` step picks whichever partition the caller wants
 * (fixture or non-fixture). Returns zero-counters when no rows match,
 * which is normal for runs that have no TestExecution rows in a given
 * partition (e.g., a run with no fixtures at all). */
async function countByPartition(
  workspaceId: string,
  runId: string,
  partition: 'fixture' | 'nonFixture',
): Promise<Counters> {
  const testFileMatch = partition === 'fixture'
    ? { $regex: FIXTURE_PATH_REGEX }
    : { $not: FIXTURE_PATH_REGEX }
  const [agg] = await TestExecution.aggregate<Counters>([
    { $match: { workspaceId, runId, testFile: testFileMatch } },
    {
      $group: {
        _id: null,
        totalTests: { $sum: 1 },
        passed: { $sum: { $cond: [{ $eq: ['$status', 'passed'] }, 1, 0] } },
        failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
        skipped: { $sum: { $cond: [{ $eq: ['$status', 'skipped'] }, 1, 0] } },
        timedOut: { $sum: { $cond: [{ $eq: ['$status', 'timedOut'] }, 1, 0] } },
        // Flaky = passed AND retried at least once. Same signal the
        // live reporter observes via `test.outcome() === 'flaky'`.
        flaky: {
          $sum: {
            $cond: [
              { $and: [
                { $eq: ['$status', 'passed'] },
                { $gt: [{ $ifNull: ['$retryCount', 0] }, 0] },
              ] },
              1,
              0,
            ],
          },
        },
        totalSteps: { $sum: { $size: { $ifNull: ['$steps', []] } } },
      },
    },
  ])
  if (!agg) return { ...EMPTY_COUNTERS }
  // $group includes _id: null; strip it via destructure so the
  // returned shape is strictly Counters.
  const { totalTests, passed, failed, skipped, timedOut, flaky, totalSteps } = agg
  return { totalTests, passed, failed, skipped, timedOut, flaky, totalSteps }
}

interface SummaryShape {
  workspaceId: string
  variantId: string
  runId: string
  totalTests: number
  passed: number
  failed: number
  skipped: number
  timedOut: number
  flaky: number
  totalSteps: number
}

/** Two counters agree on every field this backfill touches. */
function countersEqual(a: Counters, b: Pick<SummaryShape, keyof Counters>): boolean {
  return (
    a.totalTests === b.totalTests &&
    a.passed === b.passed &&
    a.failed === b.failed &&
    a.skipped === b.skipped &&
    a.timedOut === b.timedOut &&
    a.flaky === b.flaky &&
    a.totalSteps === b.totalSteps
  )
}

/** Format the "removed N" suffix for the per-run log line. Handles
 * both directions so an unexpected `fresh > existing` doesn't render
 * a double-negative like `−-2`. */
function formatDelta(existing: number, fresh: number): string {
  const diff = existing - fresh
  if (diff === 0) return '±0'
  return diff > 0 ? `−${diff}` : `+${-diff}`
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const banner = args.dryRun ? 'DRY-RUN' : 'APPLY'
  console.log(`backfill-run-summary-counters — ${banner} mode`)
  console.log()

  await connectDB()

  try {
    const total = await RunExecutionSummary.countDocuments({})
    console.log(`  RunExecutionSummary: ${total} doc(s) total`)
    console.log()

    let scanned = 0
    let updated = 0
    let unchanged = 0
    let skipped = 0

    // Cursor-based iteration so a million-doc collection doesn't
    // OOM us.
    const cursor = RunExecutionSummary.find({}, {
      workspaceId: 1,
      variantId: 1,
      runId: 1,
      totalTests: 1,
      passed: 1,
      failed: 1,
      skipped: 1,
      timedOut: 1,
      flaky: 1,
      totalSteps: 1,
    }).lean<SummaryShape>().cursor()

    for await (const doc of cursor) {
      scanned++

      const [nonFixture, fixture] = await Promise.all([
        countByPartition(doc.workspaceId, doc.runId, 'nonFixture'),
        countByPartition(doc.workspaceId, doc.runId, 'fixture'),
      ])

      // Math check: existing summary's counters MUST equal fixture +
      // non-fixture for every field. If they don't, the discrepancy
      // is something other than "fixtures are inflating us" (most
      // likely manifest-miss tests counted-but-not-written; see
      // resultsReporter.ts:542-559). Skip + log so a human can decide.
      const sum = add(nonFixture, fixture)
      if (!countersEqual(sum, doc)) {
        console.log(
          `  SKIP runId=${doc.runId} variantId=${doc.variantId} —` +
          ` TestExecution math doesn't reconcile to existing summary` +
          ` (existing total=${doc.totalTests}, fixture+nonFixture=${sum.totalTests}).` +
          ` Likely manifest-miss tests in this run; leaving untouched.`,
        )
        skipped++
        continue
      }

      // The non-fixture counters ARE the corrected view. Compare to
      // the existing summary to decide whether the doc needs writing.
      if (countersEqual(nonFixture, doc)) {
        unchanged++
        continue
      }

      console.log(
        `  runId=${doc.runId} variantId=${doc.variantId}` +
        ` total ${doc.totalTests}→${nonFixture.totalTests} (${formatDelta(doc.totalTests, nonFixture.totalTests)})` +
        ` failed ${doc.failed}→${nonFixture.failed}` +
        ` flaky ${doc.flaky}→${nonFixture.flaky}`,
      )
      if (!args.dryRun) {
        await RunExecutionSummary.updateOne(
          { runId: doc.runId },
          {
            $set: {
              totalTests: nonFixture.totalTests,
              passed: nonFixture.passed,
              failed: nonFixture.failed,
              skipped: nonFixture.skipped,
              timedOut: nonFixture.timedOut,
              flaky: nonFixture.flaky,
              totalSteps: nonFixture.totalSteps,
            },
          },
        )
      }
      updated++
    }

    console.log()
    console.log(`  scanned:     ${scanned}`)
    console.log(`  unchanged:   ${unchanged}`)
    console.log(`  skipped:     ${skipped} (math didn't reconcile — see lines above)`)
    console.log(`  ${args.dryRun ? 'would update' : 'updated'}:     ${updated}`)
    console.log()
    if (args.dryRun) {
      console.log('Dry-run complete. Re-run without --dry-run to apply.')
    } else {
      console.log('Migration complete.')
    }
  } finally {
    await disconnectDB()
  }
}

main().catch(err => {
  console.error('Migration failed:', err)
  process.exit(1)
})
