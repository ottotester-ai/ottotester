/**
 * `POST /api/runtime/runs/:runId/results` and
 * `POST /api/runtime/runs/:runId/results/totals`: where a run's reporter
 * saves each test's result and, at the end of a pass, the run's totals.
 *
 * Subprocess-facing, called by the run's results reporter
 * (`infrastructure/playwright/resultsReporter.ts`) inside the Playwright
 * process. That process also runs test code a model wrote, so it is never
 * given the database's address: it sends each save here instead,
 * with the run's token. Same `requireRunToken` trust boundary as the data,
 * scan and mail routes beside it (subprocess bearer token, runId
 * double-keyed); see `infrastructure/auth/requireRunToken.ts`.
 *
 * The body is the reporter's own upsert: `{ filter, update }` for a
 * result, `{ update }` for the totals. Nothing in it decides which run,
 * workspace or variant is written: all three come from the run the token
 * is for, and the saves in the testExecutions domain module put them in
 * the filter and in `$set`. Only
 * the changes the reporter makes, to fields the models have, are taken
 * (`checkExecutionSave`, `checkRunTotalsSave`); anything else is refused
 * with 400 before the database is touched.
 *
 * Its own file rather than a handler in `data.ts`: that route serves a
 * test's Test Data, a different job with its own body and error codes.
 *
 * Status codes:
 *   - 204: saved
 *   - 400: a change or field the reporter never sends (`not-allowed`)
 *   - 401: token missing, invalid or for another run (the middleware)
 *   - 409: another result of this run has the same file and name
 *          (`duplicate`); the reporter logs it against that test
 *   - 422: a value the model refuses (`invalid`)
 *   - 503: the server can't reach its database (`unreachable`); the
 *          reporter saves nothing more for the run, as it did when it
 *          wrote to the database itself
 *   - 500: unexpected error
 *
 * Every non-2xx carries `{ error, message }`, which the reporter puts in
 * the run's log.
 */
import { Router, type Request, type Response } from 'express'
import { requireRunToken } from '@server/infrastructure/auth/requireRunToken.js'
import {
  saveExecution,
  saveRunTotals,
  checkExecutionSave,
  checkRunTotalsSave,
  ExecutionSaveError,
  type SaveFailureKind,
  type SaveScope,
} from '@server/domain/testExecutions/index.js'

const router = Router({ mergeParams: true })

/** Each failed save's status, beside the route so the wire contract is
 * one glance. */
const STATUS_BY_KIND: Record<SaveFailureKind, number> = {
  'not-allowed': 400,
  duplicate: 409,
  invalid: 422,
  unreachable: 503,
}

/** The run, workspace and variant the token was checked for, or a 401
 * when the middleware didn't set them. */
function tokenScope(req: Request, res: Response): SaveScope | null {
  if (!req.runId || !req.workspaceId || !req.variantId) {
    res.status(401).json({ error: 'unauthorized', message: 'Authentication required' })
    return null
  }
  return { runId: req.runId, workspaceId: req.workspaceId, variantId: req.variantId }
}

/** Answer a failed save in the route's shape. The run is told only a
 * fixed message per kind; what the database said stays in the server's
 * log, since the run's process holds a team's own code. */
function answerFailure(res: Response, runId: string, err: unknown): void {
  if (err instanceof ExecutionSaveError) {
    if (err.detail) console.warn(`[runtime/results] run ${runId}: ${err.kind} save: ${err.detail}`)
    res.status(STATUS_BY_KIND[err.kind]).json({ error: err.kind, message: err.message })
    return
  }
  console.error('[runtime/results] run %s: a save failed:', runId, err)
  res.status(500).json({ error: 'internal', message: "The result couldn't be saved." })
}

router.post('/:runId/results', requireRunToken, async (req, res) => {
  const scope = tokenScope(req, res)
  if (!scope) return
  const checked = checkExecutionSave(req.body)
  if (!checked.ok) {
    res.status(400).json({ error: 'not-allowed', message: checked.reason })
    return
  }
  try {
    await saveExecution(scope, checked.save)
    res.status(204).end()
  } catch (err) {
    answerFailure(res, scope.runId, err)
  }
})

router.post('/:runId/results/totals', requireRunToken, async (req, res) => {
  const scope = tokenScope(req, res)
  if (!scope) return
  const checked = checkRunTotalsSave(req.body)
  if (!checked.ok) {
    res.status(400).json({ error: 'not-allowed', message: checked.reason })
    return
  }
  try {
    await saveRunTotals(scope, checked.save)
    res.status(204).end()
  } catch (err) {
    answerFailure(res, scope.runId, err)
  }
})

export const resultsRuntimeRouter = router
