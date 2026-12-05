/**
 * The address a team's test code calls back on: the run-key routes only
 * (`/api/runtime/runs/*`: Test Data, the download check, the test mailbox,
 * one-time codes
 * and the results), on a port of their own that listens on loopback only.
 *
 * With the fence on (`infrastructure/playwright/testUser.ts`), test code
 * is refused every port the server listens on except this one. The same
 * server app answers here, so nothing about the routes is copied, and a
 * guard turns away any other path that arrives on this port. A firewall
 * can't tell one route from another on a shared port, which is why the
 * run-key routes get a port to themselves.
 *
 * In `infrastructure/web/` beside the server's other listening concerns
 * (`webPages.ts`, `frontendUrl.ts`).
 */
import type { Request, Response, NextFunction } from 'express'
import { createServer, type RequestListener } from 'node:http'
import { recordRuntimeListener, testIsolationEnabled, testRuntimePort } from '../playwright/testUser.js'

/** The run-key port's one reader lives with the fence (`testUser.ts`). */
export { testRuntimePort }

/** The path every run-key route sits under. */
export const RUNTIME_ROUTES_PREFIX = '/api/runtime/runs/'

/** Turn away anything but a run-key route that arrives on the runtime
 * port. Requests on every other port pass straight through. */
export function onlyRuntimeRoutesOnRuntimePort(port: number = testRuntimePort()) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.socket.localPort === port && !req.path.startsWith(RUNTIME_ROUTES_PREFIX)) {
      res.status(404).json({ error: 'Not found' })
      return
    }
    next()
  }
}

/** Start the loopback listener, when the fence is on, and wait until it
 * listens. A port already taken is logged and recorded: the fence then
 * refuses every launch, saying why, and never leaves that port open to
 * whatever holds it (`testUser.ts`). */
export function listenForTestRuntime(app: RequestListener, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!testIsolationEnabled(env)) return Promise.resolve()
  const port = testRuntimePort(env)
  return new Promise((resolve) => {
    createServer(app)
      .on('error', (err) => {
        console.error(`[testRuntimePort] couldn't listen on 127.0.0.1:${port}, so no test will run until it can:`, err)
        recordRuntimeListener('failed')
        resolve()
      })
      .listen(port, '127.0.0.1', () => {
        recordRuntimeListener('listening')
        resolve()
      })
  })
}

/**
 * The address test code is told to call back on (`OTTOTESTER_BACKEND_URL`).
 * An address set by the administrator wins. With the fence on it is the
 * runtime port; off, the server's own port, as before.
 */
export function testBackendUrl(env: NodeJS.ProcessEnv = process.env): string {
  const set = env.OTTOTESTER_BACKEND_URL?.trim()
  if (set) return set
  if (testIsolationEnabled(env)) return `http://127.0.0.1:${testRuntimePort(env)}`
  return `http://localhost:${env.PORT ?? '3000'}`
}
