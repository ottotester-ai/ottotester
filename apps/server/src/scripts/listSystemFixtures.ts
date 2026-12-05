/**
 * listSystemFixtures — read-only inspection of the SystemFixture
 * collection. Useful for verifying what server startup seeded into
 * Mongo.
 *
 * Server startup (src/index.ts) already calls seedSystemFixtures() on
 * every boot, so this script defaults to list-only. Opt-in flags expose
 * the seed and orphan-delete machinery for diagnostics and CI.
 *
 * Usage:
 *   npx tsx server/src/scripts/listSystemFixtures.ts                  # list current Mongo state (no seed)
 *   npx tsx server/src/scripts/listSystemFixtures.ts --seed           # force a reseed (safe; idempotent)
 *   npx tsx server/src/scripts/listSystemFixtures.ts --seed --delete  # reseed + delete orphans (with safety check)
 *
 * Output: per-entry summary (id, version, name, urlPatterns, requiredFields,
 * specTemplate size). Spec source is shown as size only — keep the
 * console readable for catalogs that grow.
 */
import { config } from 'dotenv'
config({ path: '../.env' })

if (process.env.MONGODB_HOST_URI) {
  process.env.MONGODB_URI = process.env.MONGODB_HOST_URI
}

import { connectDB, disconnectDB } from '@server/db/connection.js'
import * as fixtureRepo from '@server/domain/systemFixtures/fixtureRepository.js'
import { seedSystemFixtures } from '@server/application/fixtures/seed.js'

async function main() {
  const args = process.argv.slice(2)
  const runSeed = args.includes('--seed')
  const forceDeleteOrphans = args.includes('--delete')

  if (forceDeleteOrphans && !runSeed) {
    console.error('--delete requires --seed (orphan detection happens during the seed pass)')
    process.exit(1)
  }

  await connectDB()
  try {
    if (runSeed) {
      console.log('\n=== Running seedSystemFixtures ===')
      const result = await seedSystemFixtures({
        forceDeleteOrphans,
        log: (level, msg) => console.log(`  [${level}] ${msg}`),
      })
      console.log('')
      console.log(`  upserted:        ${result.upserted.length} (${result.upserted.filter(u => u.created).length} new, ${result.upserted.filter(u => !u.created).length} updated)`)
      console.log(`  orphans found:   ${result.orphansFound.length}${result.orphansFound.length > 0 ? ` [${result.orphansFound.join(', ')}]` : ''}`)
      console.log(`  orphans deleted: ${result.orphansDeleted.length}`)
      console.log(`  orphans kept:    ${result.orphansKept.length}${result.orphansKept.map(o => `\n    - ${o.id} (${o.reason})`).join('')}`)
    }

    const all = await fixtureRepo.listAll()
    console.log(`\n=== SystemFixture collection (${all.length} entr${all.length === 1 ? 'y' : 'ies'}) ===`)
    if (all.length === 0) {
      console.log('  (empty — server startup seeds this; run `npm run dev` or pass --seed to populate)')
    }
    for (const doc of all) {
      console.log('')
      console.log(`  id:              ${doc._id}`)
      console.log(`  name:            ${doc.name}`)
      console.log(`  version:         v${doc.version}`)
      console.log(`  description:     ${doc.description || '(none)'}`)
      console.log(`  urlPatterns:     ${doc.urlPatterns.length === 0 ? '(none)' : doc.urlPatterns.join(', ')}`)
      console.log(`  requiredFields:  ${doc.requiredFields.join(', ')}`)
      console.log(`  specTemplate:    ${doc.specTemplate.length} chars`)
      if (doc.lockoutSignals) {
        const sig: string[] = []
        if (doc.lockoutSignals.domPattern) sig.push(`dom=/${doc.lockoutSignals.domPattern}/i`)
        if (doc.lockoutSignals.statusCodes && doc.lockoutSignals.statusCodes.length > 0) sig.push(`http=${doc.lockoutSignals.statusCodes.join(',')}`)
        console.log(`  lockoutSignals:  ${sig.join('; ') || '(none)'}`)
      }
      console.log(`  createdAt:       ${doc.createdAt.toISOString()}`)
      console.log(`  updatedAt:       ${doc.updatedAt.toISOString()}`)
    }
    console.log('')
  } finally {
    await disconnectDB()
  }
}

main().catch((err) => {
  console.error('Error:', err)
  process.exit(1)
})
