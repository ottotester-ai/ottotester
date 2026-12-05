/**
 * `GET /api/runtime/runs/:runId/data?testCaseId=<id>[&rowIndex=<i>]`
 * — the unified runtime data-read endpoint.
 *
 * Subprocess-facing, called by the `readData('<testCaseId>')` helper
 * emitted into specs (see `SHARED_SET_HELPER_SOURCE` in
 * `application/fixtures/runtime.ts`). Returns the test's resolved row as
 * a flat `{ values: Record<columnName, value> }` — the spec references
 * `data.<column>` for both the values it fills in and those it checks.
 *
 * This file is deliberately clean of every legacy `testData` import: the
 * unified path imports only the application-layer resolver. The legacy
 * `/sharedSets/*` endpoints live in `sharedSets.ts` until Slice 5 retires
 * them. Same `requireRunToken` trust boundary as the sibling runtime
 * routes (subprocess bearer token, runId double-keyed); see
 * `infrastructure/auth/requireRunToken.ts`.
 *
 * `rowIndex` (optional) pins an explicit 0-based row, returned untouched
 * — the "run against all rows" full-coverage loop sets
 * it per iteration. Absent → single-row resolve (single-use claims the
 * next Ready row atomically; reusable returns the first row).
 *
 * `pass` (optional) names a heal check pass, so its "new value each run"
 * values are its own. Absent for the run's first pass.
 *
 * `copy` (optional) names a test's own copy of a prerequisite chain (ADR
 * 0041), the id of the test it is for, so the copy reads its own values.
 * Absent in the shared run.
 *
 * Status codes:
 *   - 200 — `{ values }`, or `{ noTestData: true, values: {} }` for a
 *           fixture / no-data test (NOT an error)
 *   - 400 — bad/missing `testCaseId`, malformed `rowIndex`, `pass` or
 *           `copy`, or a rowIndex out of range
 *   - 401 — token missing/invalid/mismatched (handled by middleware)
 *   - 404 — run, test or own copy not found
 *   - 409 — the Set is empty or has no rows left to use
 *   - 422 — no usable binding / ambiguous binding / Set could not load, or
 *           a value from a prerequisite test the run can't fill in
 *   - 424 — a prerequisite test didn't hand on a value this test needs
 *   - 500 — unexpected error
 *
 * Every non-2xx carries `{ error, message }` (never a bare 404 / HTML
 * stack) so the runtime helper surfaces a plain-language, test-naming
 * failure in the Playwright trace.
 */
import { Router } from 'express'
import { requireRunToken } from '@server/infrastructure/auth/requireRunToken.js'
import {
  resolveRuntimeData,
  type RuntimeDataErrorCode,
} from '@server/application/runs/runtimeDataResolver.js'
import { RUN_OR_COPY_ID, RUN_PASS_NAME } from '@server/application/fixtures/runtime.js'

const router = Router({ mergeParams: true })

/** Map a resolver error code to its HTTP status. Kept beside the route
 * so the wire contract is one glance. */
const STATUS_BY_CODE: Record<RuntimeDataErrorCode, number> = {
  'run-not-found': 404,
  'test-not-found': 404,
  'copy-not-found': 404,
  'no-binding': 422,
  'ambiguous-binding': 422,
  'set-missing': 422,
  'set-empty': 409,
  'no-rows-left': 409,
  'row-out-of-range': 400,
  // Uploaded-file prep failed (missing bytes, checksum mismatch, store
  // error). Server-side fault, not a request error → 500.
  'file-materialization-failed': 500,
  // A prerequisite test ran but didn't hand the value on (ADR 0041). 424,
  // "failed dependency": the used-up-data check reads 409 and 422 as data
  // already used, which this is not.
  'handed-on-value-missing': 424,
  // A value from a prerequisite test the run can't fill in, as for a test
  // with no usable Set.
  'hand-on-not-possible': 422,
}

router.get('/:runId/data', requireRunToken, async (req, res) => {
  // `requireRunToken` validated the run + attached `req.runId`. Narrow
  // the path param the same way the sibling routes do.
  const runId = typeof req.params.runId === 'string' ? req.params.runId : null
  const testCaseId = typeof req.query.testCaseId === 'string' ? req.query.testCaseId : null
  if (!runId) {
    res.status(400).json({ error: 'runId-required', message: 'runId is a required path parameter.' })
    return
  }
  if (!testCaseId) {
    res.status(400).json({
      error: 'testCaseId-required',
      message: 'testCaseId is a required query parameter — the test passes its own id.',
    })
    return
  }

  // Optional explicit row pin (all-rows loop). Validate it parses to a
  // non-negative integer here; the resolver range-checks against the
  // Set. Absent → single-row resolve.
  let rowIndex: number | undefined
  if (req.query.rowIndex !== undefined) {
    const raw = typeof req.query.rowIndex === 'string' ? req.query.rowIndex : ''
    const n = Number(raw)
    if (raw === '' || !Number.isInteger(n) || n < 0) {
      res.status(400).json({
        error: 'rowIndex-invalid',
        message: `rowIndex must be a non-negative integer; got ${JSON.stringify(req.query.rowIndex)}.`,
      })
      return
    }
    rowIndex = n
  }

  // Optional pass name. Absent for a run's first pass; the heal loop's
  // check pass sends its own (`heal-<attempt>`) so its "new value each
  // run" values differ from the first pass's. One short plain value, and
  // the refusal never repeats what was sent: it lands in a test's trace.
  let pass: string | undefined
  if (req.query.pass !== undefined) {
    const raw = req.query.pass
    if (typeof raw !== 'string' || !RUN_PASS_NAME.test(raw)) {
      res.status(400).json({
        error: 'pass-invalid',
        message: 'pass must be 1 to 32 letters, digits or hyphens.',
      })
      return
    }
    pass = raw
  }

  // Optional own copy of a prerequisite chain: the id of the test it is
  // for, longer than a pass name, so it has its own rule. Never repeated.
  let copy: string | undefined
  if (req.query.copy !== undefined) {
    const raw = req.query.copy
    if (typeof raw !== 'string' || !RUN_OR_COPY_ID.test(raw)) {
      res.status(400).json({
        error: 'copy-invalid',
        message: 'copy must be 1 to 64 letters, digits or hyphens.',
      })
      return
    }
    copy = raw
  }

  try {
    const result = await resolveRuntimeData(runId, testCaseId, { rowIndex, ...(pass ? { pass } : {}), ...(copy ? { copy } : {}) })

    if (result.kind === 'ok') {
      // `files` carries materialized file-cell columns — keyed by
      // column name, each a `FileCellRuntime` ({ path, ... }) the spec
      // passes to `setInputFiles`. Omitted when the row has no file cells.
      res.status(200).json(
        result.files ? { values: result.values, files: result.files } : { values: result.values },
      )
      return
    }
    if (result.kind === 'no-test-data') {
      res.status(200).json({ noTestData: true, values: {} })
      return
    }

    // result.kind === 'error'
    res.status(STATUS_BY_CODE[result.code]).json({
      error: result.code,
      message: result.message,
    })
  } catch (err) {
    // Mongo blip / unexpected throw → the documented JSON shape, not an
    // HTML 500 the helper's `res.json()` parse would choke on.
    res.status(500).json({
      error: 'internal',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export const dataRuntimeRouter = router
