/**
 * The workspace BI mount — reading a run's results with a workspace token.
 *
 * **What this exists to prove.** A member reads their OWN run and nothing
 * else, and nothing they send can change which workspace that means. Before
 * this mount, a run's quality scores and cost were reachable only through
 * the superadmin BI surface, so a Tester could not see how good their own
 * run's tests were and the model-comparison harness needed a
 * superadmin-minted token just to read a number.
 *
 * **What the isolation rests on, in order.** The middleware resolves and
 * verifies `req.workspaceId`. The resolver hands that to the service and
 * reads nothing from the query string. The service refuses a run whose own
 * `workspaceId` disagrees. Three layers, and the tests below aim at the
 * middle one, because it is the layer this slice adds.
 */
import express from 'express'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Request, Response, NextFunction } from 'express'

/** Which workspace the gate resolves for the next request, who is asking,
 * and whether credits are on. */
const state = {
  workspaceId: 'ws-mine',
  permitted: true,
  user: { id: 'u-1', isSuperadmin: false } as { id: string; isSuperadmin: boolean },
  creditsOn: true,
}

vi.mock('@server/application/entitlement/index.js', () => ({
  entitlement: () => ({ creditsEnforced: () => state.creditsOn }),
}))
/** Every permission the mount asked for, in order. */
const requestedActions: string[] = []

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspaceMember: (req: Request, _res: Response, next: NextFunction) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = state.workspaceId
    next()
  },
  requireWorkspacePermission: (action: string) => {
    requestedActions.push(action)
    return (_req: Request, res: Response, next: NextFunction) => {
      if (!state.permitted) return res.status(403).json({ error: `cannot ${action}` })
      next()
    }
  },
  requireSuperadmin: (_req: Request, _res: Response, next: NextFunction) => next(),
}))

/** Runs the fake metrics repository knows about, by run id. */
const runs: Record<string, { workspaceId: string }> = {
  'run-mine': { workspaceId: 'ws-mine' },
  'run-theirs': { workspaceId: 'ws-theirs' },
}

vi.mock('@server/application/bi/index.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@server/application/bi/index.js')
  return {
    ...actual,
    // Stands in for the real drill-down, keeping the ONE behavior this test
    // depends on: a filtered workspace that disagrees with the run's own is a
    // miss. Mocked because the real one reads three BI collections, and what
    // is under test is which filter the route builds — not the aggregation.
    // Echoes the filter it was handed, so a test can see exactly what scope a
    // mount built. This is the observable the criteria are really about.
    getKpiSummary: vi.fn(async (filter: Record<string, unknown>) => ({ filter })),
    getRunDrillDown: vi.fn(async (filter: { workspaceId?: string }, runId: string) => {
      const run = runs[runId]
      if (!run) return null
      if (filter.workspaceId && run.workspaceId !== filter.workspaceId) return null
      return {
        runMetrics: {
          runId,
          workspaceId: run.workspaceId,
          totalCostCents: 37,
          totalTokens: 900,
          byAgent: { planner: { costCents: 12, iters: 3 }, generator: { costCents: 25, iters: 5 } },
          byModel: { 'ottocloud:anthropic/claude-haiku-4-5': { costCents: 37, inputTokens: 800 } },
          lateCharges: [{ callId: 'c-1', agent: 'planner', modelSpec: 'm', chargeCents: 1.5 }],
        },
        scoreSummary: { tqi: 80, testCount: 2 },
      }
    }),
  }
})

let server: Server
let baseUrl = ''

beforeAll(async () => {
  const { createWorkspaceBiRouter } = await import('@server/routes/bi.js')
  const { requireWorkspaceMember, requireWorkspacePermission } = await import(
    '@server/infrastructure/auth/middleware.js'
  )
  const app = express()
  // Stands in for `requireSession`: who the request is, as the real one
  // leaves it on `req.user` (a coding agent's token has the flag cleared).
  app.use((req, _res, next) => {
    ;(req as unknown as { user: typeof state.user }).user = state.user
    next()
  })
  app.use(
    '/api/workspaces/:workspaceId/bi',
    requireWorkspaceMember,
    requireWorkspacePermission('testRuns.read'),
    createWorkspaceBiRouter(),
  )
  // The admin mount too, so the two criteria about it are checked against a
  // running router rather than by reading the source.
  const { createAdminBiRouter } = await import('@server/routes/bi.js')
  app.use('/api/admin/bi', createAdminBiRouter())
  server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, () => resolve()))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
})

beforeEach(() => {
  state.workspaceId = 'ws-mine'
  state.permitted = true
  state.user = { id: 'u-1', isSuperadmin: false }
  state.creditsOn = true
})

async function get(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`)
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> }
}

describe('GET /api/workspaces/:id/bi/runs/:runId', () => {
  it('is gated on testRuns.read', () => {
    // The stub cannot prove a refusal for a real role, but it can prove the
    // mount asked for this permission and not, say, a billing one.
    expect(requestedActions).toContain('testRuns.read')
  })

  it('returns the caller own run', async () => {
    const res = await get('/api/workspaces/ws-mine/bi/runs/run-mine')

    expect(res.status).toBe(200)
    expect((res.body.runMetrics as { runId: string }).runId).toBe('run-mine')
  })

  it('refuses a caller without the permission', async () => {
    state.permitted = false

    expect((await get('/api/workspaces/ws-mine/bi/runs/run-mine')).status).toBe(403)
  })

  it('404s a run belonging to another workspace', async () => {
    expect((await get('/api/workspaces/ws-mine/bi/runs/run-theirs')).status).toBe(404)
  })

  it('ignores orgId and workspaceId in the query string', async () => {
    // The isolation claim. Naming another workspace, or an org, must change
    // nothing: scope comes from what the middleware resolved and from
    // nowhere else. On the admin mount these same parameters DO widen scope,
    // which is correct there and would be a cross-tenant read here.
    const plain = await get('/api/workspaces/ws-mine/bi/runs/run-mine')
    const withParams = await get(
      '/api/workspaces/ws-mine/bi/runs/run-mine?workspaceId=ws-theirs&orgId=org-theirs',
    )

    expect(withParams.status).toBe(plain.status)
    expect(withParams.body).toEqual(plain.body)
  })

  it('cannot reach another workspace run by naming it in the query string', async () => {
    const res = await get(
      '/api/workspaces/ws-mine/bi/runs/run-theirs?workspaceId=ws-theirs&orgId=org-theirs',
    )

    expect(res.status).toBe(404)
  })

  it('exposes the drill-down and nothing else', async () => {
    // Every other chart route lives on the admin mount only. Which of them
    // become customer-visible is not decided yet, and until it is decided
    // this mount must not answer for them.
    for (const path of ['/charts/quality', '/charts/efficiency', '/charts/activity', '/charts/kpi-summary']) {
      expect((await get(`/api/workspaces/ws-mine/bi${path}`)).status, path).toBe(404)
    }
  })
})

describe('the run cost on the drill-down', () => {
  /** Every key anywhere in a value, so a cent field can't hide in a row. */
  function keysOf(value: unknown): string[] {
    if (Array.isArray(value)) return value.flatMap(keysOf)
    if (!value || typeof value !== 'object') return []
    return Object.entries(value).flatMap(([k, v]) => [k, ...keysOf(v)])
  }

  it('gives a member the cost in AI credits and no cent figure anywhere', async () => {
    const res = await get('/api/workspaces/ws-mine/bi/runs/run-mine')

    expect(res.status).toBe(200)
    expect(res.body.creditsUsed).toBe(37)
    expect(keysOf(res.body).filter(k => /cents/i.test(k))).toEqual([])
    expect(res.body.runMetrics).not.toHaveProperty('lateCharges')
    // Everything else is still there.
    expect(res.body.runMetrics).toMatchObject({ totalTokens: 900, byAgent: { planner: { iters: 3 } } })
    expect(res.body.scoreSummary).toEqual({ tqi: 80, testCount: 2 })
  })

  it('sends no credits to a member where credits are off, and still no cents', async () => {
    state.creditsOn = false
    const res = await get('/api/workspaces/ws-mine/bi/runs/run-mine')

    expect(res.body).not.toHaveProperty('creditsUsed')
    expect(keysOf(res.body).filter(k => /cents/i.test(k))).toEqual([])
  })

  it('gives a global admin the cent figures as before, plus the credits', async () => {
    state.user = { id: 'u-admin', isSuperadmin: true }
    const res = await get('/api/workspaces/ws-mine/bi/runs/run-mine')

    expect(res.body.creditsUsed).toBe(37)
    expect(res.body.runMetrics).toMatchObject({
      totalCostCents: 37,
      byAgent: { planner: { costCents: 12 } },
      lateCharges: [{ chargeCents: 1.5 }],
    })
  })

  it('keeps the cent figures on the admin mount, which the Analytics screen reads', async () => {
    state.user = { id: 'u-admin', isSuperadmin: true }
    const res = await get('/api/admin/bi/runs/run-mine')

    expect(res.body.runMetrics).toMatchObject({ totalCostCents: 37 })
  })
})

describe('parseFilter scope trust', () => {
  /**
   * The guard for the NEXT route, not this one.
   *
   * The drill-down never reaches `parseFilter` — it scopes from the resolver
   * alone — so nothing mounted today exercises this. It is here because the
   * moment a chart route is registered on the workspace mount, a factory
   * that still trusts `?orgId=` would replace the resolved workspace with
   * every workspace in whatever org the caller names. Testing it through
   * `createBiRouter` rather than exporting a private function keeps the seam
   * the real one will use.
   */
  it('is threaded from the factory to every filtered route', async () => {
    // Source-level, because the factory is internal and the flag has no
    // production caller passing false yet. What this pins is that the
    // parameter reaches the parse path rather than sitting unused — the
    // failure mode being a flag that looks like a guard and guards nothing.
    const { readFile } = await import('node:fs/promises')
    const path = await import('node:path')
    const src = await readFile(
      path.resolve(import.meta.dirname, '../bi.ts'),
      'utf8',
    )

    const parseCalls = [...src.matchAll(/parseFilter\(req, resolveWorkspace([^)]*)\)/g)].map(m => m[1])

    expect(parseCalls.length, 'no parseFilter call sites found').toBeGreaterThan(10)
    for (const args of parseCalls) {
      expect(args, 'every parseFilter call must pass the trust flag').toContain('trustScopeParams')
    }
  })

  it('returns early before reading scope params when untrusted', async () => {
    const { readFile } = await import('node:fs/promises')
    const path = await import('node:path')
    const src = await readFile(path.resolve(import.meta.dirname, '../bi.ts'), 'utf8')

    const body = src.slice(src.indexOf('async function parseFilter'))
    const guardAt = body.indexOf('if (!trustScopeParams) return filter')
    const firstOrgIdRead = body.indexOf('req.query.orgId')

    expect(guardAt, 'the guard is missing').toBeGreaterThan(-1)
    expect(guardAt, 'the guard must precede any query-param read').toBeLessThan(firstOrgIdRead)
  })
})

describe('the admin mount is unchanged', () => {
  it('still honors orgId and workspaceId on a route that reads them', async () => {
    // The drill-down never read them on either mount. The routes that DO are
    // the charts, which go through `parseFilter` — so that is where "the
    // admin mount still honors scope params" has to be checked.
    const plain = await get('/api/admin/bi/charts/kpi-summary')
    const scoped = await get('/api/admin/bi/charts/kpi-summary?workspaceId=ws-theirs')

    // The admin resolver returns no workspace, so an unfiltered call builds
    // an empty filter. Naming one must still narrow it — that is the
    // behavior the customer mount deliberately drops, and it has to keep
    // working here or this slice broke the operator surface.
    expect(plain.status).toBe(200)
    expect(plain.body.filter).toEqual({})
    expect(scoped.status).toBe(200)
    expect(scoped.body.filter).toEqual({ workspaceId: 'ws-theirs' })
  })

  it('serves the same drill-down payload as the workspace mount', async () => {
    // `OperatorRunResultView` is a subset of this payload and the harness
    // reads it from whichever mount it can reach. If the two ever diverged,
    // the compile-time coverage assertion in `routes/admin/runs.ts` would
    // still pass while the harness read different numbers depending on its
    // credential.
    const viaWorkspace = await get('/api/workspaces/ws-mine/bi/runs/run-mine')
    const viaAdmin = await get('/api/admin/bi/runs/run-mine')

    expect(viaWorkspace.status).toBe(200)
    expect(viaAdmin.status).toBe(200)
    expect(viaWorkspace.body).toEqual(viaAdmin.body)
  })
})
