/**
 * Rename app-context fields on the `variants` collection.
 *
 * Renames performed (top-level + inside the `scan` sub-document):
 *
 *   variants.domain                → variants.applicationDomain
 *   variants.domainPersona         → variants.applicationUsageContext
 *   variants.scan.appSummary       → variants.scan.applicationSummary
 *   variants.scan.domain           → variants.scan.applicationDomain
 *   variants.scan.domainPersona    → variants.scan.applicationUsageContext
 *
 * Idempotent: each rename uses `$rename` filtered to docs where the old
 * field exists AND the new field is absent. Re-running the script is a
 * no-op once every doc has been migrated. If a doc somehow has both
 * old and new keys (manual intervention, partial run, etc.), the new
 * value wins — the old field is left in place rather than overwritten.
 * That's a deliberately conservative choice: silent overwrites are
 * worse than leaving a stale field around for a human to inspect.
 *
 * One-shot script — run once against an environment, not registered as
 * a boot migration. Once every deployed environment has been migrated,
 * this script can be deleted.
 *
 * Usage (run inside the dev backend container — MONGODB_URI is set
 * in-container so no MONGODB_HOST_URI override is needed):
 *
 *   docker compose -f docker-compose.dev.yml exec backend \
 *     npx tsx src/scripts/migrations/2026-05-rename-app-context-fields.ts            # apply
 *
 *   docker compose -f docker-compose.dev.yml exec backend \
 *     npx tsx src/scripts/migrations/2026-05-rename-app-context-fields.ts --dry-run  # preview only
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

import mongoose from 'mongoose'
import { connectDB, disconnectDB } from '@server/db/connection.js'

interface RenameSpec {
  /** Path of the field on the variant doc, dotted for sub-doc fields. */
  oldPath: string
  newPath: string
  /** Human label for log output. */
  label: string
}

const RENAMES: RenameSpec[] = [
  { oldPath: 'domain',             newPath: 'applicationDomain',       label: 'top-level domain' },
  { oldPath: 'domainPersona',      newPath: 'applicationUsageContext', label: 'top-level domainPersona' },
  { oldPath: 'scan.appSummary',    newPath: 'scan.applicationSummary', label: 'scan.appSummary' },
  { oldPath: 'scan.domain',        newPath: 'scan.applicationDomain',  label: 'scan.domain' },
  { oldPath: 'scan.domainPersona', newPath: 'scan.applicationUsageContext', label: 'scan.domainPersona' },
]

interface Args {
  dryRun: boolean
}

function parseArgs(argv: string[]): Args {
  return { dryRun: argv.includes('--dry-run') }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const banner = args.dryRun ? 'DRY-RUN' : 'APPLY'
  console.log(`rename-app-context-fields — ${banner} mode`)
  console.log()

  await connectDB()

  try {
    const db = mongoose.connection.db
    if (!db) throw new Error('mongoose connection has no db handle')
    const variants = db.collection('variants')

    const totalDocs = await variants.countDocuments({})
    console.log(`  variants collection: ${totalDocs} doc(s) total`)
    console.log()

    let totalRenamed = 0
    for (const r of RENAMES) {
      // Filter: old field exists AND new field does NOT exist.
      // This makes the script idempotent — already-migrated docs and
      // docs that never had the old field are skipped untouched.
      const filter = {
        [r.oldPath]: { $exists: true },
        [r.newPath]: { $exists: false },
      }
      const matchCount = await variants.countDocuments(filter)
      console.log(`  ${r.label}: ${matchCount} doc(s) eligible for rename → ${r.newPath}`)

      if (args.dryRun || matchCount === 0) continue

      const result = await variants.updateMany(filter, { $rename: { [r.oldPath]: r.newPath } })
      const modified = result.modifiedCount ?? 0
      console.log(`    → renamed ${modified} doc(s)`)
      totalRenamed += modified

      // Report any docs that have BOTH keys after this rename — those
      // are docs we deliberately left alone (new field already
      // present). Surface them so the operator can investigate.
      const conflictFilter = {
        [r.oldPath]: { $exists: true },
        [r.newPath]: { $exists: true },
      }
      const conflictCount = await variants.countDocuments(conflictFilter)
      if (conflictCount > 0) {
        console.log(`    NOTE: ${conflictCount} doc(s) have BOTH "${r.oldPath}" and "${r.newPath}" — left untouched (new value wins). Inspect manually if needed.`)
      }
    }

    console.log()
    if (args.dryRun) {
      console.log('Dry-run complete. Re-run without --dry-run to apply.')
    } else {
      console.log(`Migration complete. Total rename operations: ${totalRenamed}.`)
    }
  } finally {
    await disconnectDB()
  }
}

main().catch(err => {
  console.error('Migration failed:', err)
  process.exit(1)
})
