/**
 * `/api/admin/system-fixtures` — superadmin-only read of a single
 * `SystemFixture` document INCLUDING the heavy `specTemplate` field
 * that the public catalog endpoint (`GET /api/system-fixtures`) omits.
 *
 * Why a sibling admin route rather than extending the public list
 * endpoint:
 *   - The public list is consumed by the variant credential picker
 *     and a planner MCP tool — both want the lightweight projection
 *     (no specTemplate). Returning specTemplate from that surface
 *     would either bloat every dropdown payload (current `listCatalog`
 *     callers have no use for it) or require a query-param hack that
 *     blurs the trust boundary. A separate admin-tier endpoint keeps
 *     the public surface's projection unchanged AND scopes
 *     specTemplate disclosure to the superadmin gate.
 *   - `routes/admin/` groups by trust boundary (CLAUDE.md §"routes/
 *     admin/ — trust-boundary grouping"); every file inside is "behind
 *     the superadmin gate". Operator visibility into the fixture
 *     catalog belongs in that family.
 *
 * The discovery / list view on the admin page reuses the existing
 * `GET /api/system-fixtures` endpoint — it already returns id, name,
 * description, urlPatterns, requiredFields, version, which is the
 * full list-view column set. No duplicate list endpoint here.
 *
 * Auth: `requireSession + requireSuperadmin` mounted at module scope
 * (matches `admin/prompts.ts` / `admin/orgs.ts`). The frontend's
 * `<RequireSuperadmin>` route wrapper is UX defense-in-depth; this
 * middleware is the actual data-protection boundary.
 *
 * Endpoints:
 *   GET /:id    — full SystemFixture document (incl. specTemplate)
 */
import { Router } from 'express'
import {
  requireSession,
  requireSuperadmin,
} from '@server/infrastructure/auth/middleware.js'
import * as fixtureRepo from '@server/domain/systemFixtures/fixtureRepository.js'

const router = Router()

router.use(requireSession, requireSuperadmin)

router.get('/:id', async (req, res) => {
  try {
    const id = String(req.params.id)
    const doc = await fixtureRepo.findById(id)
    if (!doc) {
      return res.status(404).json({ error: 'system fixture not found' })
    }
    // Project to the shape the admin viewer consumes — explicit field
    // list rather than `res.json(doc)` so the response contract stays
    // stable if the Mongoose model adds internal fields later.
    res.json({
      id: doc._id,
      name: doc.name,
      description: doc.description,
      urlPatterns: doc.urlPatterns,
      requiredFields: doc.requiredFields,
      version: doc.version,
      lockoutSignals: doc.lockoutSignals,
      specTemplate: doc.specTemplate,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    })
  } catch (err) {
    console.error('[admin/system-fixtures GET /:id] failed:', err)
    res.status(500).json({ error: 'failed to fetch system fixture' })
  }
})

export default router
