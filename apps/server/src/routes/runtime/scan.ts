/**
 * `POST /api/runtime/runs/:runId/scan`: the virus check for a file a test
 * downloaded.
 *
 * Subprocess-facing, called by the `tests/downloads.ts` helper emitted
 * beside the specs (see `DOWNLOAD_HELPER_SOURCE` in
 * `application/fixtures/runtime.ts`): for every file a test downloads,
 * and before `readZip` / `readPdfText` open one. The test process can't
 * reach the scanner, which runs beside the server, so it sends the file's
 * raw bytes here. Same `requireRunToken` trust boundary as the data route
 * beside it (subprocess bearer token, runId double-keyed); see
 * `infrastructure/auth/requireRunToken.ts`. The token is checked before
 * the body is read, so a caller without one can't make the server buffer
 * anything.
 *
 * Uses the scanner that checks uploaded test-data files
 * (`getVirusScanner`, for the run's org), with its rule: an unavailable
 * scanner never lets a file through.
 *
 * Its own file rather than a second handler in `data.ts`: that route
 * serves a test's Test Data, a different job with its own body and error
 * codes.
 *
 * Status codes:
 *   - 200: `{ verdict: 'clean' }`, or `{ verdict: 'infected', signatures }`
 *   - 401: token missing, invalid or for another run (the middleware)
 *   - 404: the run's workspace has no organization
 *   - 413: the file is larger than `MAX_DOWNLOAD_CHECK_MB`
 *   - 415: the body wasn't sent as raw bytes (`application/octet-stream`)
 *   - 503: the scanner is unavailable
 *   - 500: unexpected error
 *
 * Every non-2xx carries `{ error, message }`, so the helper can say what
 * went wrong in the test's trace.
 */
import express, { Router, type NextFunction, type Request, type Response } from 'express'
import { requireRunToken } from '@server/infrastructure/auth/requireRunToken.js'
import { getVirusScanner } from '@server/infrastructure/virusScanning/index.js'
import { getOrgIdForWorkspace } from '@server/domain/workspaces/workspaceRepository.js'
import { downloadCheckLimitBytes } from '@server/application/fixtures/runtime.js'

const router = Router({ mergeParams: true })

/** Whether a request is for this route, as the server's own JSON parser
 * asks before it runs. That parser would read a JSON body here and leave
 * the route nothing to check, so it skips this path, as it skips the
 * GitHub webhook's. The route also refuses any body it can't read as raw
 * bytes, in case a parser ever runs first anyway. */
export function isScanRequestPath(requestPath: string): boolean {
  return /^\/api\/runtime\/runs\/[^/]+\/scan\/*$/.test(requestPath)
}

/** Whether a request carries a body at all, by its headers. */
function hasBody(req: Request): boolean {
  return req.headers['transfer-encoding'] !== undefined ||
    (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')
}

/** Read the request body as raw bytes, up to the download check's limit.
 * Read per request, so the limit follows `MAX_DOWNLOAD_CHECK_MB`. A body
 * over the limit is refused with 413 in the route's own shape. Only a
 * body sent as raw bytes is read; anything else is refused below. */
function readFileBody(req: Request, res: Response, next: NextFunction): void {
  const limit = downloadCheckLimitBytes()
  express.raw({ type: 'application/octet-stream', limit })(req, res, (err?: unknown) => {
    if (err === undefined || err === null) {
      next()
      return
    }
    const status = (err as { status?: unknown }).status
    if (status === 413) {
      const mb = Math.round((limit / (1024 * 1024)) * 100) / 100
      res.status(413).json({
        error: 'too-large',
        message: `The file is larger than ${mb} MB, the most the virus check takes (MAX_DOWNLOAD_CHECK_MB).`,
      })
      return
    }
    res.status(400).json({ error: 'body-unreadable', message: 'The file could not be read from the request.' })
  })
}

router.post('/:runId/scan', requireRunToken, readFileBody, async (req, res) => {
  try {
    // A body that wasn't read as raw bytes (sent as JSON, a form, or with
    // no type) is never taken for an empty, clean file.
    if (!Buffer.isBuffer(req.body) && hasBody(req)) {
      res.status(415).json({
        error: 'not-raw-bytes',
        message: 'Send the file as raw bytes, with Content-Type application/octet-stream.',
      })
      return
    }
    const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
    // An empty file holds nothing to check.
    if (bytes.length === 0) {
      res.status(200).json({ verdict: 'clean' })
      return
    }
    const orgId = req.workspaceId ? await getOrgIdForWorkspace(req.workspaceId) : null
    if (!orgId) {
      res.status(404).json({
        error: 'org-not-found',
        message: "This run's workspace has no organization, so its files can't be checked for viruses.",
      })
      return
    }
    const result = await getVirusScanner({ orgId }).scan(bytes)
    if (result.kind === 'clean') {
      res.status(200).json({ verdict: 'clean' })
      return
    }
    if (result.kind === 'infected') {
      res.status(200).json({ verdict: 'infected', signatures: result.signatures })
      return
    }
    res.status(503).json({
      error: 'scanner-unavailable',
      message: `The virus scanner is not available: ${result.reason}`,
    })
  } catch (err) {
    res.status(500).json({
      error: 'internal',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export const scanRuntimeRouter = router
