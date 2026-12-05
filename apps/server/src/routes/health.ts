/**
 * The public health check, `GET /api/health`.
 *
 * Always answers 200 while the server serves. Everything that probes it
 * reads only the status code: the install scripts (`curl -f`,
 * `Invoke-WebRequest`), the installer's readiness wait (anything under 500
 * is up), the launch smoke test, and the hosted load balancer. A non-2xx
 * would take an install offline over a setting, so a problem shows in the
 * body instead: an incomplete remote account setup turns `status` to
 * "degraded" and lists each setting by name, never its value.
 *
 * Its own small router, rather than inline in `index.ts`, so a test can
 * hold it to that 200 without booting the server.
 */
import { Router } from 'express'
import { accountHealth } from '@server/infrastructure/accounts/index.js'

export const healthRouter = Router()

healthRouter.get('/', (_req, res) => {
  const account = accountHealth()
  res.status(200).json(account
    ? { status: account.status, timestamp: new Date().toISOString(), problems: account.problems }
    : { status: 'ok', timestamp: new Date().toISOString() })
})
