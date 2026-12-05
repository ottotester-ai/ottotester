/**
 * Every create and update route that passes a request body to a
 * workspace-scoped repository refuses a body with a Mongo operator (`$set`)
 * or a dotted path (`config.token`), with a 400 and before touching the
 * database. The repositories refuse them too (see
 * db/__tests__/workspaceScopedWrites.integration.test.ts); this covers the
 * routes' own answer.
 *
 * The real routers are mounted with the permission gate passed through
 * and no database connected, so a request that got past the check would
 * fail some other way than this exact 400.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

vi.mock('@server/infrastructure/auth/middleware.js', async (orig) => {
  const real = await orig<Record<string, unknown>>()
  const pass = () => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    next()
  }
  return { ...real, requireWorkspacePermission: pass, requireWorkspaceMember: pass }
})

const routers: Array<[string, string]> = [
  ['variants', '@server/routes/variants.js'],
  ['test-suites', '@server/routes/testSuites.js'],
  ['test-scripts', '@server/routes/testScripts.js'],
  ['run-templates', '@server/routes/runTemplates.js'],
  ['replay-templates', '@server/routes/replayTemplates.js'],
  ['test-runs', '@server/routes/testRuns.js'],
  ['schedules', '@server/routes/scheduledRuns.js'],
]

let server: ReturnType<typeof createServer>
let base = ''

beforeAll(async () => {
  const app: Express = express()
  app.use(express.json())
  for (const [mount, path] of routers) {
    app.use(`/${mount}`, ((await import(path)) as { default: express.Router }).default)
  }
  server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 120_000)

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
})

const send = (method: string, path: string, body: unknown) =>
  fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

const bodies: Array<[string, Record<string, unknown>]> = [
  ['an operator', { $set: { name: 'x', workspaceId: 'ws-other' } }],
  ['a dotted path', { 'config.token': 'x' }],
]

const cases: Array<[string, string, string]> = [
  ['POST', '/variants/', 'variant create'],
  ['PUT', '/variants/v-1', 'variant update'],
  ['POST', '/test-suites/', 'suite create'],
  ['PUT', '/test-suites/s-1', 'suite update'],
  ['PUT', '/test-scripts/sc-1', 'script update'],
  ['POST', '/run-templates/', 'run template create'],
  ['PUT', '/run-templates/t-1', 'run template update'],
  ['POST', '/replay-templates/', 'replay template create'],
  ['PUT', '/replay-templates/t-1', 'replay template update'],
  ['PUT', '/test-runs/r-1', 'run update'],
  ['POST', '/schedules/', 'schedule create'],
  ['PUT', '/schedules/sr-1', 'schedule update'],
]

describe('routes refuse bodies that are not plain fields', () => {
  for (const [method, path, label] of cases) {
    it.each(bodies)(`${label} refuses %s with a 400`, async (_k, body) => {
      const res = await send(method, path, body)
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: "That request can't be saved: send field names only." })
    })
  }
})
