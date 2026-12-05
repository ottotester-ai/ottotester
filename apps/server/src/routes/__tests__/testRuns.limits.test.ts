/**
 * `GET /test-runs/limits` — the ceilings a run is subject to.
 *
 * Two things are pinned, and the second is the one that fails quietly.
 *
 * **The number comes from the environment.** It was a literal in the
 * planner and a second literal in the browser bundle, so changing it
 * meant editing both and shipping a build. Editing one was worse than
 * editing neither.
 *
 * **The route sits above `/:id`.** Express matches in order, so below it
 * this path reads as a run whose id is "limits" and answers 404. Moving
 * it still compiles and still type-checks — nothing but a request tells
 * you, which is exactly why this test exists.
 *
 * The repository is mocked: this is about which handler answers and
 * what it reads, and a real collection would add a database dependency
 * without testing anything more.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({ findOneByIdInWorkspace: vi.fn(), getRunningTestsInWorkspaces: vi.fn() }))

// `/active` reads the in-memory running runs. Only what it asks for matters
// here; the workspace isolation is checked against the real membership gate
// in testRunsActive.integration.test.ts.
vi.mock('@server/application/pipeline/orchestrator.js', () => ({
  getRunningTestsInWorkspaces: (...args: unknown[]) => hoisted.getRunningTestsInWorkspaces(...args),
}))

vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findOneByIdInWorkspace: (...args: unknown[]) => hoisted.findOneByIdInWorkspace(...args),
  findAll: vi.fn().mockResolvedValue({ runs: [], total: 0 }),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  updateTags: vi.fn(),
}))
vi.mock('@server/domain/testRuns/runLogRepository.js', () => ({
  testRunLogRepo: { list: vi.fn().mockResolvedValue([]) },
}))
vi.mock('@server/application/runs/customerRunView.js', () => ({
  toCustomerRun: (r: unknown) => r,
}))
vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const passthrough = () => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    next()
  }
  return { requirePermission: passthrough, requireWorkspacePermission: passthrough }
})

let server: ReturnType<typeof createServer> | null = null
let url = ''

async function startServer(): Promise<void> {
  const mod = await import('@server/routes/testRuns.js')
  const app: Express = express()
  app.use(express.json())
  // The real app mounts this router behind `requireWorkspaceMember`,
  // which is what puts `workspaceId` on the request. Standing in for it
  // here keeps the by-id route reading the same scope it does live.
  app.use((req, _res, next) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    next()
  })
  app.use('/api/test-runs', mod.default)
  server = createServer(app)
  await new Promise<void>(resolve => server!.listen(0, resolve))
  url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/test-runs`
}

// One server for the file. The resolver reads the environment on every
// request, so a per-test reset is unnecessary — and re-importing the
// route per test would recompile the Mongoose models it pulls in.
beforeAll(startServer)

beforeEach(() => {
  hoisted.findOneByIdInWorkspace.mockReset()
  delete process.env.MAX_TEST_CASES_HARD_CAP
})

afterEach(() => {
  delete process.env.MAX_TEST_CASES_HARD_CAP
})

afterAll(async () => {
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()))
  server = null
})

describe('the limit it reports', () => {
  it('falls back to 5 when the setting is absent', async () => {
    const res = await fetch(`${url}/limits`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ maxTestCasesPerRun: 5 })
  })

  it('reports what the environment says', async () => {
    process.env.MAX_TEST_CASES_HARD_CAP = '12'
    expect(await (await fetch(`${url}/limits`)).json()).toEqual({ maxTestCasesPerRun: 12 })
  })

  it('falls back rather than reporting a value that would plan nothing', async () => {
    // 0 would clamp every run to zero tests and read as a hang.
    // "10foo" and "1.5" are the ones a loose parser gets wrong: it takes
    // 10 and 1 and runs a ceiling nobody chose.
    for (const bad of ['0', '-3', 'lots', '', '10foo', '1.5', ' ', '5.0']) {
      process.env.MAX_TEST_CASES_HARD_CAP = bad
      expect(await (await fetch(`${url}/limits`)).json()).toEqual({ maxTestCasesPerRun: 5 })
    }
  })

  it('is read per request, so a change needs no restart', async () => {
    expect(await (await fetch(`${url}/limits`)).json()).toEqual({ maxTestCasesPerRun: 5 })
    process.env.MAX_TEST_CASES_HARD_CAP = '9'
    expect(await (await fetch(`${url}/limits`)).json()).toEqual({ maxTestCasesPerRun: 9 })
  })
})

describe('route order', () => {
  it('answers /limits itself rather than treating it as a run id', async () => {
    // The whole trap. Registered below `/:id`, this returns whatever the
    // run lookup does for a run called "limits" — a 404 — and nothing at
    // build time would have told anyone.
    hoisted.findOneByIdInWorkspace.mockResolvedValue(null)

    const res = await fetch(`${url}/limits`)

    expect(res.status).toBe(200)
    expect(await res.json()).toHaveProperty('maxTestCasesPerRun')
    expect(hoisted.findOneByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('answers /active itself, for the request\'s workspace only', async () => {
    // Below `/:id`, this would look up a run called "active" and 404, and
    // the Runs page would quietly stop reattaching to runs still going.
    hoisted.findOneByIdInWorkspace.mockResolvedValue(null)
    hoisted.getRunningTestsInWorkspaces.mockReturnValue(['run-7'])

    const res = await fetch(`${url}/active`)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ runs: ['run-7'] })
    expect(hoisted.getRunningTestsInWorkspaces).toHaveBeenCalledWith(new Set(['ws-1']))
    expect(hoisted.findOneByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('still resolves a real run id through /:id', async () => {
    hoisted.findOneByIdInWorkspace.mockResolvedValue({ _id: 'run-1', status: 'completed' })
    const res = await fetch(`${url}/run-1`)
    expect(res.status).toBe(200)
    expect(hoisted.findOneByIdInWorkspace).toHaveBeenCalledWith('run-1', 'ws-1')
  })
})
