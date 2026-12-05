/**
 * seedSystemFixtures — reconcile the SystemFixture Mongo collection
 * with the code-defined library catalog.
 *
 * Code (`./library/index.ts`) is the source of truth; Mongo is the
 * runtime cache. On startup the server calls this to:
 *   1. Upsert each LIBRARY_TEMPLATES entry by id (insert if new, update
 *      every field if existing).
 *   2. Identify orphans — Mongo entries whose id no longer appears in
 *      code — and either delete them (forceDeleteOrphans=true) or log
 *      them (default).
 *   3. For orphan deletes, refuse if any TestCase still references the
 *      orphan via `sourceLibraryId` (safety check; log warning instead).
 *
 * Idempotent. Safe to call repeatedly. Returns a summary the caller
 * can log.
 */
import * as fixtureRepo from '@server/domain/systemFixtures/fixtureRepository.js'
import { TestCase } from '@server/db/models/TestCase.js'
import { LIBRARY_TEMPLATES, type SystemFixtureTemplate } from './library/index.js'

export interface SeedResult {
  upserted: Array<{ id: string; version: number; created: boolean }>
  orphansFound: string[]
  orphansDeleted: string[]
  orphansKept: Array<{ id: string; reason: string }>
}

export interface SeedOptions {
  /** When true, delete Mongo entries not present in code (after the
   * referenced-by-recent-variant safety check). When false, log and
   * keep them. Default false. */
  forceDeleteOrphans?: boolean
  log?: (level: 'info' | 'warn', msg: string) => void
}

const noopLog = () => {}

export async function seedSystemFixtures(options: SeedOptions = {}): Promise<SeedResult> {
  const { forceDeleteOrphans = false, log = noopLog } = options

  const result: SeedResult = {
    upserted: [],
    orphansFound: [],
    orphansDeleted: [],
    orphansKept: [],
  }

  const codeIds = new Set(LIBRARY_TEMPLATES.map(t => t.id))

  for (const tpl of LIBRARY_TEMPLATES) {
    const before = await fixtureRepo.findVersionForSeedPreCheck(tpl.id)
    const created = before === null

    await fixtureRepo.upsertById(tpl.id, buildUpsertInput(tpl))

    result.upserted.push({ id: tpl.id, version: tpl.version, created })
    log('info', created
      ? `seedSystemFixtures: inserted '${tpl.id}' v${tpl.version}`
      : `seedSystemFixtures: upserted '${tpl.id}' v${tpl.version} (was v${before?.version ?? '?'})`)
  }

  const allInMongo = await fixtureRepo.listIds()
  for (const doc of allInMongo) {
    if (codeIds.has(doc._id)) continue

    result.orphansFound.push(doc._id)

    if (!forceDeleteOrphans) {
      result.orphansKept.push({ id: doc._id, reason: 'forceDeleteOrphans=false' })
      log('warn', `seedSystemFixtures: orphan '${doc._id}' in Mongo (no matching code template); keeping (forceDeleteOrphans=false)`)
      continue
    }

    const referencedCount = await TestCase.countDocuments({ sourceLibraryId: doc._id })
    if (referencedCount > 0) {
      result.orphansKept.push({ id: doc._id, reason: `referenced by ${referencedCount} variant copy/copies` })
      log('warn', `seedSystemFixtures: orphan '${doc._id}' still referenced by ${referencedCount} variant copy/copies — keeping`)
      continue
    }

    await fixtureRepo.deleteById(doc._id)
    result.orphansDeleted.push(doc._id)
    log('info', `seedSystemFixtures: deleted orphan '${doc._id}'`)
  }

  return result
}

function buildUpsertInput(tpl: SystemFixtureTemplate): fixtureRepo.UpsertFixtureInput {
  return {
    name: tpl.name,
    description: tpl.description,
    urlPatterns: tpl.urlPatterns,
    negativePatterns: tpl.negativePatterns,
    specTemplate: tpl.specTemplate,
    requiredFields: tpl.requiredFields,
    version: tpl.version,
    lockoutSignals: tpl.lockoutSignals,
    authEntryPathHints: tpl.authEntryPathHints,
  }
}
