/**
 * `/api/v1` — versioned external API surface.
 *
 * Today's resources:
 *   - `/runs`            — original CI trigger
 *   - `/pipelines/runs`  — public Pipeline Integration endpoint;
 *                          the contract customers paste into a YAML/curl
 *                          snippet from the App Integrations drawer
 *
 * Adding new resources means a new file here and a line in the barrel.
 * The `v1` boundary is a frozen contract — internal refactors of the
 * underlying domain MUST translate at the route layer rather than
 * leaking new shapes to external callers. The Pipeline Integration
 * sibling exists because the two contracts have intentionally
 * different shapes (`/runs` takes `{templateId, callbackUrl?, ...}`,
 * `/pipelines/runs` takes `{workspace_id, template_id, ...}`); the
 * carve-out keeps each contract stable on its own deprecation
 * schedule.
 */
import { Router } from 'express'
import runsRouter from './runs.js'
import pipelinesRunsRouter from './pipelinesRuns.js'

const router = Router()
router.use('/', runsRouter)
router.use('/', pipelinesRunsRouter)

export default router
