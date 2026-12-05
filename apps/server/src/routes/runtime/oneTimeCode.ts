/**
 * `POST /api/runtime/runs/:runId/one-time-code`: a one-time code for one of
 * the run's sign-ins.
 *
 * Subprocess-facing, called by `claimFreshTotp` in the `tests/totp.ts`
 * helper emitted beside the specs (see `TOTP_HELPER_SOURCE` in
 * `application/fixtures/runtime.ts`) each time a sign-in needs a code. The
 * server makes the code (`claimTotpCode`), so that no window is given out
 * twice across runs, and test code can't change the record. It used to be a
 * folder every run shared. Same `requireRunToken` trust boundary as the
 * data, scan and mail routes beside it (subprocess bearer token, runId
 * double-keyed), on the runtime listener.
 *
 * Its own file rather than a handler in `data.ts`: each runtime route
 * serves one job with its own body and error codes.
 *
 * Body: `{ ref }`, the opaque reference the run was given at start for one
 * of its sign-ins (`signInRefFor`). No secret, code or key is ever in the
 * request's address. The server answers only for the sign-ins the run
 * started with, and only while it is pending or running.
 *
 * Status codes:
 *   - 200: `{ code }`, usable now; or `{ retryAfterMs }` when every open
 *     window is taken (or the server has just started): ask again then
 *   - 400: the body is malformed (`bad-request`)
 *   - 401: token missing, invalid or for another run (the middleware)
 *   - 404: the reference isn't one of this run's sign-ins (`unknown-sign-in`)
 *   - 409: the run has finished (`run-finished`)
 *   - 422: the saved secret isn't valid (`bad-secret`)
 *   - 500: unexpected error
 *
 * Every non-2xx carries `{ error, message }`. No message carries the
 * reference, the secret or a code, and no log line does either.
 */
import { Router } from 'express'
import { requireRunToken } from '@server/infrastructure/auth/requireRunToken.js'
import {
  claimTotpCode,
  findSignInRef,
  InvalidTotpSecretError,
  releaseSignInRefs,
} from '@server/application/fixtures/runtime.js'

const router = Router({ mergeParams: true })

router.post('/:runId/one-time-code', requireRunToken, (req, res) => {
  try {
    const runId = req.runId as string
    const raw = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>
    const ref = typeof raw.ref === 'string' ? raw.ref : ''
    if (!/^[0-9a-f]{48}$/.test(ref)) {
      res.status(400).json({ error: 'bad-request', message: 'The request needs the sign-in reference the run was given.' })
      return
    }
    if (!req.runActive) {
      releaseSignInRefs(runId)
      res.status(409).json({ error: 'run-finished', message: 'This run has finished, so it gets no more one-time codes.' })
      return
    }
    const signIn = findSignInRef(runId, ref)
    if (!signIn) {
      res.status(404).json({ error: 'unknown-sign-in', message: "That isn't one of the sign-ins this run started with." })
      return
    }
    res.status(200).json(claimTotpCode(signIn.workspaceId, signIn.secret))
  } catch (err) {
    if (err instanceof InvalidTotpSecretError) {
      res.status(422).json({ error: 'bad-secret', message: err.message })
      return
    }
    console.error('[runtime/one-time-code] claim failed:', err instanceof Error ? err.name : 'error')
    res.status(500).json({ error: 'internal', message: 'The OttoTester server could not make a one-time code.' })
  }
})

export const oneTimeCodeRuntimeRouter = router
