/**
 * System-fixture library catalog. Authored in code, seeded into Mongo
 * at server startup by `seedSystemFixtures()`. Add a new entry by
 * importing it here and pushing onto LIBRARY_TEMPLATES.
 *
 * Adding/removing/changing entries:
 *   1. Author the template file in this directory.
 *   2. Bump `version` on a material `specTemplate` change.
 *   3. Restart server (or run `npx tsx server/src/scripts/listSystemFixtures.ts`)
 *      to upsert into Mongo.
 *   4. Removed entries become orphans in Mongo — `seedSystemFixtures()`
 *      logs them and (when forceDeleteOrphans=true) deletes them, but
 *      only after checking no recent variant copies still reference
 *      them by `sourceLibraryId`.
 */
import { loginGovTemplate } from './loginGov.js'
import { oktaTemplate } from './okta.js'
import { noopSmokeTemplate } from './noopSmoke.js'
import type { SystemFixtureTemplate } from './types.js'

export const LIBRARY_TEMPLATES: SystemFixtureTemplate[] = [
  loginGovTemplate,
  oktaTemplate,
  noopSmokeTemplate,
]

export type { SystemFixtureTemplate, CredentialFieldKey } from './types.js'
