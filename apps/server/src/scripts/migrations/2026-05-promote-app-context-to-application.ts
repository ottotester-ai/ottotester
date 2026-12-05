/**
 * Promote app-context fields from Variant to Application.
 *
 * The three app-context fields describe an app's purpose, stakeholders,
 * and category — none of which vary by environment. Their canonical,
 * editable copies move from Variant to Application; per-scan audit
 * trails (`variant.scan.applicationSummary`,
 * `variant.scan.applicationDomain`, `variant.scan.applicationUsageContext`)
 * stay untouched on the Variant.
 *
 * Per-app pass:
 *   For each Application, find its variants ordered by `scan.scannedAt`
 *   desc and pick the first. For each of the three fields, if the
 *   Application's field is currently empty AND the source value is
 *   non-empty, copy:
 *     variant.applicationDomain (top-level) → application.applicationDomain
 *     variant.applicationUsageContext (top-level) → application.applicationUsageContext
 *     variant.scan.applicationSummary → application.applicationSummary
 *
 *   Empty source or already-populated Application field → skip
 *   (idempotent — re-runs are no-ops).
 *
 * Post-pass cleanup:
 *   $unset the now-obsolete top-level `applicationDomain` and
 *   `applicationUsageContext` keys on every variant. The scan sub-doc
 *   keys (`scan.applicationSummary`, `scan.applicationDomain`,
 *   `scan.applicationUsageContext`) stay — they're the per-scan audit
 *   trail and are referenced by the new code path.
 *
 * Idempotent: re-running after a successful pass copies nothing (every
 * Application's fields are already populated; or where they aren't,
 * the corresponding variant fields are also empty) and the $unset is
 * a no-op once the keys are gone.
 *
 * One-shot script — run once against an environment, not registered
 * as a boot migration. Once every deployed environment has been
 * migrated, this script can be deleted.
 *
 * Usage (run inside the dev backend container — MONGODB_URI is set
 * in-container so no MONGODB_HOST_URI override is needed):
 *
 *   docker compose -f docker-compose.dev.yml exec backend \
 *     npx tsx src/scripts/migrations/2026-05-promote-app-context-to-application.ts            # apply
 *
 *   docker compose -f docker-compose.dev.yml exec backend \
 *     npx tsx src/scripts/migrations/2026-05-promote-app-context-to-application.ts --dry-run  # preview only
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

import mongoose from 'mongoose'
import { connectDB, disconnectDB } from '@server/db/connection.js'

interface Args {
  dryRun: boolean
}

function parseArgs(argv: string[]): Args {
  return { dryRun: argv.includes('--dry-run') }
}

interface VariantRow {
  _id: string
  applicationId: string
  name?: string
  applicationDomain?: string
  applicationUsageContext?: string
  scan?: {
    applicationSummary?: string
    applicationDomain?: string
    applicationUsageContext?: string
    scannedAt?: Date
    scanLimited?: boolean
  }
}

interface ApplicationRow {
  _id: string
  applicationSummary?: string
  applicationDomain?: string
  applicationUsageContext?: string
}

function isEmpty(v: string | undefined | null): boolean {
  return !v || !v.trim()
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const banner = args.dryRun ? 'DRY-RUN' : 'APPLY'
  console.log(`promote-app-context-to-application — ${banner} mode`)
  console.log()

  await connectDB()

  try {
    const db = mongoose.connection.db
    if (!db) throw new Error('mongoose connection has no db handle')

    const apps = db.collection('applications')
    const variants = db.collection('variants')

    const totalApps = await apps.countDocuments({})
    const totalVariants = await variants.countDocuments({})
    console.log(`  applications: ${totalApps} doc(s)`)
    console.log(`  variants:     ${totalVariants} doc(s)`)
    console.log()

    // ── Per-app promotion ─────────────────────────────────────────
    let summaryPromoted = 0
    let domainPromoted = 0
    let usagePromoted = 0
    let appsConsidered = 0
    const appsWithoutVariants: string[] = []
    const appsWithoutScannedVariants: string[] = []

    const appCursor = apps.find<ApplicationRow>({})
    while (await appCursor.hasNext()) {
      const app = await appCursor.next()
      if (!app) break
      appsConsidered++

      // Pick the most-recently-scanned variant under this app that
      // has at least one non-empty source field. Doing this as a
      // single targeted findOne keeps the query bounded regardless
      // of variant count — loading every variant per app and filtering
      // in memory was O(apps × variants) and would blow up in larger
      // environments. Sort by scan.scannedAt desc; missing/null sorts
      // last (unscanned variants can't beat a scanned one).
      const source = await variants.findOne<VariantRow>(
        {
          applicationId: app._id,
          $or: [
            { applicationDomain: { $exists: true, $ne: '' } },
            { applicationUsageContext: { $exists: true, $ne: '' } },
            { 'scan.applicationSummary': { $exists: true, $ne: '' } },
          ],
        },
        {
          sort: { 'scan.scannedAt': -1 },
          projection: {
            _id: 1,
            name: 1,
            applicationDomain: 1,
            applicationUsageContext: 1,
            'scan.applicationSummary': 1,
          },
        },
      )
      if (!source) {
        // Distinguish "app has zero variants" from "app has variants
        // but none with usable content" using a cheap count rather
        // than re-fetching docs.
        const variantCount = await variants.countDocuments({ applicationId: app._id })
        if (variantCount === 0) {
          appsWithoutVariants.push(app._id)
        } else {
          appsWithoutScannedVariants.push(app._id)
        }
        continue
      }

      const updates: Record<string, string> = {}
      // Per-field empty-only rule — Application field must be empty AND
      // source value must be non-empty for the promotion to fire.
      if (isEmpty(app.applicationSummary) && !isEmpty(source.scan?.applicationSummary)) {
        updates.applicationSummary = source.scan!.applicationSummary!.trim()
        summaryPromoted++
      }
      if (isEmpty(app.applicationDomain) && !isEmpty(source.applicationDomain)) {
        updates.applicationDomain = source.applicationDomain!.trim()
        domainPromoted++
      }
      if (isEmpty(app.applicationUsageContext) && !isEmpty(source.applicationUsageContext)) {
        updates.applicationUsageContext = source.applicationUsageContext!.trim()
        usagePromoted++
      }

      if (Object.keys(updates).length === 0) continue

      const sourceLabel = source.name ? `${source.name} (${source._id})` : source._id
      console.log(`  app ${app._id}: promoting ${Object.keys(updates).join(', ')} from variant ${sourceLabel}`)
      if (!args.dryRun) {
        // _id is a UUID string in this collection; the raw driver's
        // filter typing assumes ObjectId, so cast through any.
        await apps.updateOne(
          { _id: app._id } as never,
          { $set: { ...updates, updatedAt: new Date() } },
        )
      }
    }

    console.log()
    console.log('  Per-field promotion counts:')
    console.log(`    applicationSummary:      ${summaryPromoted}`)
    console.log(`    applicationDomain:       ${domainPromoted}`)
    console.log(`    applicationUsageContext: ${usagePromoted}`)
    console.log(`  Apps considered:                 ${appsConsidered}`)
    console.log(`  Apps with no variants (skipped): ${appsWithoutVariants.length}`)
    console.log(`  Apps with no usable source data: ${appsWithoutScannedVariants.length}`)

    // ── Variant cleanup: $unset top-level keys ────────────────────
    // The new code path reads the canonical copies from the
    // Application doc; the variant top-level keys are dead weight.
    // Filtered to docs where the key is present so the per-key match
    // count is meaningful in dry-run output.
    console.log()
    const domainPresent = await variants.countDocuments({ applicationDomain: { $exists: true } })
    const usagePresent = await variants.countDocuments({ applicationUsageContext: { $exists: true } })
    console.log(`  variants with top-level applicationDomain:       ${domainPresent}`)
    console.log(`  variants with top-level applicationUsageContext: ${usagePresent}`)

    if (!args.dryRun) {
      const r1 = await variants.updateMany(
        { applicationDomain: { $exists: true } },
        { $unset: { applicationDomain: '' } },
      )
      const r2 = await variants.updateMany(
        { applicationUsageContext: { $exists: true } },
        { $unset: { applicationUsageContext: '' } },
      )
      console.log(`    → unset applicationDomain on       ${r1.modifiedCount ?? 0} variant(s)`)
      console.log(`    → unset applicationUsageContext on ${r2.modifiedCount ?? 0} variant(s)`)
    }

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
