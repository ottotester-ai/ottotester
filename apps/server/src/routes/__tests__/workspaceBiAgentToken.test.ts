/**
 * The run analytics route behind the real sign-in step. The route sends a
 * run's cent figures only to a request with global-admin authority, and a
 * coding agent's token never has it: `requireSession` takes the flag off.
 * The route's own tests set `req.user` by hand, so they show the shaping but
 * not that the two stay connected. This drives a global admin's tokens, one
 * coding agent's and one ordinary, through `requireSession` into the route.
 *
 * Better Auth's session lookup and the `apikeys` collection are stand-ins,
 * the same ones `agentTokenSession.test.ts` uses.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import express, { type NextFunction, type Request, type Response } from 'express'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

const TOKEN = 'otto_pat_runCostTokenForTests'
const state = vi.hoisted(() => ({ apiKeyDoc: null as Record<string, unknown> | null }))

vi.mock('@server/infrastructure/auth/betterAuth.js', () => ({
  getAuth: () => ({
    api: {
      getSession: async () => ({
        user: { id: 'user-1', email: 'casey@example.com', isSuperadmin: true },
        session: { token: TOKEN },
      }),
    },
  }),
}))

vi.mock('mongoose', async () => {
  const actual = await vi.importActual<typeof import('mongoose')>('mongoose')
  const collection = () => ({
    findOne: async (filter: { key?: string }) =>
      filter.key === createHash('sha256').update(TOKEN).digest('base64url') ? state.apiKeyDoc : null,
    updateOne: async () => ({ matchedCount: 1 }),
  })
  return { ...actual, default: { ...actual.default, connection: { db: { collection } } } }
})

vi.mock('@server/domain/superadminGrants/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/domain/superadminGrants/index.js')>(
    '@server/domain/superadminGrants/index.js',
  )
  return { ...actual, isSuperadminUser: async () => true }
})

vi.mock('@server/application/entitlement/index.js', () => ({
  entitlement: () => ({ creditsEnforced: () => true }),
}))

vi.mock('@server/application/bi/index.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@server/application/bi/index.js')
  return {
    ...actual,
    getRunDrillDown: vi.fn(async () => ({
      runMetrics: { runId: 'run-1', workspaceId: 'ws-1', totalCostCents: 37, byAgent: { planner: { costCents: 37 } } },
      scoreSummary: { tqi: 80, testCount: 1 },
    })),
  }
})

const agentToken = {
  _id: 'key-agent',
  expiresAt: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000),
  metadata: JSON.stringify({ source: 'coding-agent', agentName: 'Claude Code', workspaceIds: [] }),
}
const ordinaryToken = { _id: 'key-pat', expiresAt: new Date(Date.now() + 60_000), metadata: { workspaceIds: [] } }

let server: Server
let baseUrl = ''

beforeAll(async () => {
  const { requireSession } = await import('@server/infrastructure/auth/middleware.js')
  const { createWorkspaceBiRouter } = await import('@server/routes/bi.js')
  const app = express()
  app.use(
    '/api/workspaces/:workspaceId/bi',
    requireSession,
    // Stands in for the membership check, which reads the database.
    (req: Request, _res: Response, next: NextFunction) => {
      ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
      next()
    },
    createWorkspaceBiRouter(),
  )
  server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, () => resolve()))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
})

beforeEach(() => {
  state.apiKeyDoc = ordinaryToken
})

async function readRun(): Promise<Record<string, unknown>> {
  const res = await fetch(`${baseUrl}/api/workspaces/ws-1/bi/runs/run-1`, { headers: { authorization: `Bearer ${TOKEN}` } })
  expect(res.status).toBe(200)
  return (await res.json()) as Record<string, unknown>
}

describe('a global admin reading a run analytics reply', () => {
  it('gets the cent figures with their own personal access token', async () => {
    const body = await readRun()
    expect(body.runMetrics).toMatchObject({ totalCostCents: 37 })
    expect(body.creditsUsed).toBe(37)
  })

  it('gets only AI credits through a coding agent token, with no cent field anywhere', async () => {
    state.apiKeyDoc = agentToken
    const body = await readRun()
    expect(JSON.stringify(body)).not.toMatch(/Cents/)
    expect(body.creditsUsed).toBe(37)
  })
})
