/**
 * /api/eval — endpoints supporting the eval-harness study runner.
 *
 * Today this carries a single endpoint: `POST /preflight`. The route
 * runs `preflightAgents` server-side because the resolver reads
 * `process.env` for the per-agent and `DEFAULT_MODEL` / `OPENAI_MODEL`
 * fallbacks — the server is the only one who knows what
 * `resolveAgentConfig` would produce under its own env. The harness
 * (in `tools/eval-harness/`) calls this before launching each trial to
 * refuse cells where any of the six agents would silently inherit from
 * a shared fallback.
 *
 * Auth: `requireSession`. Works with either a Better Auth session
 * cookie (UI) or a Bearer / x-api-key PAT (the eval-harness path). No
 * org / workspace context needed — preflight is purely about the
 * server's process env + the supplied `agentConfig`, both of which are
 * cross-tenant.
 *
 * Future endpoints (TBD as the study runner lands): possibly
 * `POST /preflight/study` (batch a whole study's worth of cells in one
 * round-trip), or `GET /env-fingerprint` (a stable signature of the
 * model-resolver-relevant env vars so the harness can detect "env
 * changed mid-study"). Both are optional follow-ups; the basic
 * single-cell preflight is sufficient for v1.
 */
import { Router } from 'express'

import { preflightAgents } from '@server/application/agents/preflightAgents.js'
import { requireSession } from '@server/infrastructure/auth/middleware.js'
import type { TestRunRequest } from '@server/types/index.js'

const router = Router()

/**
 * POST /api/eval/preflight
 *
 * Body: `{ agentConfig?: TestRunRequest['agentConfig'] }`.
 * The `agentConfig` may be omitted — in that case every agent walks
 * through the env-only chain, and (assuming a healthy `.env` with at
 * least `SCANNER_MODEL` / `EXTRACTOR_MODEL` set) only those two pass.
 *
 * Response: `{ ok, perAgent, failures }` — see `AgentsPreflightResult`.
 *
 * Status: always 200 on a well-formed request. `ok: false` is the
 * normal way to communicate "this trial would inherit a model and
 * shouldn't run" — it's NOT a server error. The caller decides what
 * to do.
 */
router.post('/preflight', requireSession, (req, res) => {
  // Reject non-object bodies up front. A primitive/array body would
  // otherwise read `.agentConfig` as `undefined` and silently fall
  // through the "omitted agentConfig" path — confusing for callers
  // who passed garbage by accident.
  const rawBody: unknown = req.body ?? {}
  if (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) {
    res.status(400).json({ error: 'request body must be a JSON object' })
    return
  }
  const body = rawBody as { agentConfig?: TestRunRequest['agentConfig'] }
  if (
    body.agentConfig !== undefined &&
    (typeof body.agentConfig !== 'object' || body.agentConfig === null || Array.isArray(body.agentConfig))
  ) {
    res.status(400).json({ error: '`agentConfig` must be an object if provided' })
    return
  }
  const result = preflightAgents(body.agentConfig)
  res.json(result)
})

export default router
