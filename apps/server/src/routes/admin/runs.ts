/**
 * /api/admin/runs — operator-tier run launch + results poll.
 *
 * The two routes an outside tool reaches, both gated by
 * `requireOperatorCapability` (an operator token whose owner is a current
 * superadmin, OR a full superadmin session). These are the routes the
 * operator token was minted for; before they existed a minted token
 * was inert (every gate denied it).
 *
 *   - `POST /api/admin/runs` — launch a run from a template with an
 *     optional per-agent model override, via the shared `launchRun`.
 *     Returns `{ runId, status }` immediately (no blocking wait); the CLI
 *     polls the GET below.
 *   - `GET /api/admin/runs/:runId` — the run's BI drill-down
 *     (scores / cost / tokens / timing), delegating to the existing
 *     `getRunDrillDown` service. Returns 404 until the run is terminal
 *     and its BI rollup is materialized — the CLI polls until 200.
 *
 * Why a thin operator route for the read rather than re-gating the BI
 * router: `/api/admin/bi` is feature-flagged + superadmin-only and
 * carries the whole charts/reports surface; opening one route inside it
 * to operator tokens would risk exposing the rest. Confining the operator
 * token to `/api/admin/runs/*` keeps its two-route surface clean
 * (ADR 0028). The override authorization is the gate itself, so
 * unlike `POST /api/runs` this route doesn't call `isModelOverridesAllowed`.
 */
import { Router } from 'express'
import { requireOperatorCapability } from '@server/infrastructure/auth/middleware.js'
import { launchRun } from '@server/application/runs/launchRun.js'
import { validateModelOverrides } from '@server/application/agents/modelOverrides.js'
import { getRunDrillDown, type RunDrillDownPayload } from '@server/application/bi/index.js'
import { respondLaunchError } from '@server/routes/launchRunErrors.js'
import type { OperatorRunResultView } from '@ottotester/shared-types'

const router = Router()
router.use(requireOperatorCapability)

// Wire contract. The GET response below is `RunDrillDownPayload`;
// a client reads the `OperatorRunResultView` subset of it from
// `@ottotester/shared-types`. This compile-time assertion fails THIS
// build if the payload ever stops covering a field the CLI reads — so a
// server rename breaks here, loudly, instead of the CLI silently. Type-
// only; erased at runtime.
type _Assert<T extends true> = T
type _OperatorRunResultViewCovered = _Assert<
  RunDrillDownPayload extends OperatorRunResultView ? true : false
>

interface LaunchBody {
  templateId?: unknown
  modelOverrides?: unknown
  targetUrlOverride?: unknown
}

// ── POST — launch ───────────────────────────────────────────────────────────

router.post('/', async (req, res) => {
  const body = req.body as LaunchBody | undefined
  const templateId = typeof body?.templateId === 'string' ? body.templateId.trim() : ''
  if (!templateId) {
    return res.status(400).json({ error: 'templateId is required' })
  }
  const targetUrlOverride =
    typeof body?.targetUrlOverride === 'string' ? body.targetUrlOverride : undefined

  // The gate already authorized the override — just validate the wire
  // shape (400 on malformed).
  const overrides = validateModelOverrides(body?.modelOverrides)
  if (!overrides.ok) {
    return res.status(400).json({ error: overrides.error })
  }

  try {
    const { runId } = await launchRun(
      { templateId, ...(targetUrlOverride !== undefined ? { targetUrlOverride } : {}) },
      {
        modelOverrides: overrides.value,
        actorEmail: req.user?.email,
        // The operator who launched this run is a real
        // user — attribute the run's spend to their stable id.
        triggeredByUserId: req.user?.id,
      },
    )
    res.status(201).json({ runId, status: 'running' })
  } catch (err) {
    if (respondLaunchError(err, res)) return
    res.status(500).json({
      error: 'Failed to start run',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── GET — poll results ────────────────────────────────────────────────────────

router.get('/:runId', async (req, res) => {
  const rawId = req.params.runId
  const runId = Array.isArray(rawId) ? rawId[0] : rawId
  if (!runId) {
    return res.status(400).json({ error: 'runId path param is required' })
  }
  try {
    // Cross-org by design (operator tier) — no workspace filter. `null`
    // until the run is terminal and its BI rollup is materialized, so the
    // CLI polls until it gets a 200.
    const payload = await getRunDrillDown({}, runId)
    if (!payload) {
      return res.status(404).json({ error: 'Run not found, or not finished yet.' })
    }
    res.json(payload)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to read run results',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
