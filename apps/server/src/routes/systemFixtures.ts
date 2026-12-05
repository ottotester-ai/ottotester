/**
 * /api/system-fixtures — read-only catalog of pre-canned login fixture
 * templates seeded into Mongo by seedSystemFixtures() at server start.
 *
 * Powers the "Login fixture" dropdown on each variant credential in the
 * Test Data UI (Inc 4) and the planner agent's match_library_fixture
 * tool result manifest (Inc 7). The full specTemplate is omitted from
 * the list response — clients only need it at copy-on-select time, when
 * the orchestrator reads it directly from Mongo.
 */
import { Router } from 'express'
import * as fixtureRepo from '@server/domain/systemFixtures/fixtureRepository.js'
import { requireSession } from '@server/infrastructure/auth/middleware.js'

const router = Router()

// Authenticated read of the system fixture catalog. The route is
// session-gated only — no role check applies because
// PERMISSIONS.systemFixtures.read is ALL_ROLES, so any signed-in
// member trivially passes the matrix and there's nothing for
// requirePermission() to add. (If a future change tightens the
// matrix to a subset of roles, this route would also need
// requirePermission('systemFixtures.read') after the workspace
// context becomes available — at which point the route would move
// under the workspace-scoped mount.) System-level fixture writes
// happen via code (seedSystemFixtures at server start), not via
// this route — there's intentionally no POST/PUT/DELETE handler.
// Variants get a copy on selection (application/fixtures/) and modify
// the copy, never the original.
router.get('/', requireSession, async (_req, res) => {
  try {
    const all = await fixtureRepo.listCatalog()
    res.json(all.map(f => ({
      id: f._id,
      name: f.name,
      description: f.description,
      urlPatterns: f.urlPatterns,
      requiredFields: f.requiredFields,
      // The credential form needs these to know whether a sign-in
      // address is something OttoTester can find on its own.
      authEntryPathHints: f.authEntryPathHints,
      version: f.version,
    })))
  } catch (err) {
    res.status(500).json({ error: 'Failed to load system fixtures', message: err instanceof Error ? err.message : String(err) })
  }
})

export default router
