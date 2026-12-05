/**
 * respondLaunchError — maps the typed errors `launchRun` can throw to
 * their HTTP responses. Shared by `POST /api/runs` (in-app) and
 * `POST /api/admin/runs` (operator) so both launchers respond identically
 * to the same failure. Returns true if it handled the error (and wrote a
 * response); false if the caller should fall through to a generic 500.
 *
 * Route-layer (it touches `res`); the error TYPES live in the
 * application layer. Keeping the HTTP mapping here, not in `launchRun`,
 * preserves the layer boundary — `launchRun` knows nothing about HTTP.
 */
import type { Response } from 'express'
import { TriggerInputError } from '@server/application/runs/buildRunRequest.js'
import { AgentPromptRequiredError } from '@server/application/pipeline/orchestrator.js'
// From `refusal.js` rather than the port's index on purpose: this file
// only needs the shape to render, and the index pulls in the
// implementation, which drags billing's Mongoose models into any test
// that touches this route.
import { PlanError } from '@server/application/entitlement/refusal.js'

export function respondLaunchError(err: unknown, res: Response): boolean {
  // Bad / missing template — the input was wrong.
  if (err instanceof TriggerInputError) {
    res.status(err.httpStatus).json({ ...(err.detail ?? {}), error: err.message })
    return true
  }
  // Admission gate — plan over-limit (402) or per-org concurrency (429).
  // Nothing was started, so the caller can surface an actionable message.
  if (err instanceof PlanError) {
    if (err.status === 429) {
      const retryAfter = err.detail?.retryAfterSeconds as number | undefined
      if (typeof retryAfter === 'number') res.setHeader('Retry-After', String(retryAfter))
    }
    res.status(err.status).json({
      error: err.message,
      code: err.code,
      upgradeHint: err.upgradeHint,
      ...(err.detail ?? {}),
    })
    return true
  }
  // Prompt-less generation run — mapped to 400, not 500. Shape matches
  // the early inline handler `POST /api/runs` clients see today
  // (`{ error: <code>, message: <message> }`), so the extraction is
  // behavior-preserving (no test pins it; the two pre-extraction catch
  // sites disagreed, and this is the one that fired in practice).
  if (err instanceof AgentPromptRequiredError) {
    res.status(err.status).json({ error: err.code, message: err.message })
    return true
  }
  return false
}
