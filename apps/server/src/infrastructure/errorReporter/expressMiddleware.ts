/**
 * Express error middleware that routes through the adapter.
 *
 * Mount LAST after all routes. Captures any error that reaches
 * Express's default error handler — covers route handlers that throw
 * without catching, and `next(err)` from deeper middleware — and
 * forwards it through `getErrorReporter().captureException` so the
 * master toggle (`ERROR_REPORTER_ENABLED`) governs transmission.
 *
 * No `@sentry/*` import here — that lives behind the adapter's
 * Sentry-backed branch. This keeps the express plumbing free of a
 * direct SDK dep so the swappability acceptance grep stays clean.
 *
 * Behavior matrix:
 *   adapter disabled  → captureException is a console.warn; next(err)
 *   adapter enabled   → captureException ships; next(err)
 *
 * Always calls `next(err)` so the default Express error handler still
 * runs (or any subsequent middleware the operator mounted).
 */
import type { ErrorRequestHandler } from 'express'

import { getErrorReporter } from './index.js'

export function expressErrorHandler(): ErrorRequestHandler {
  return (err, req, res, next) => {
    getErrorReporter().captureException(err, {
      tags: { component: 'route:express' },
      extra: {
        url: req.originalUrl ?? req.url,
        method: req.method,
      },
    })
    next(err)
  }
}
