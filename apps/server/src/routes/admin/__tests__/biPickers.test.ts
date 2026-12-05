/**
 * `/api/admin/bi-pickers/*` — picker endpoints feeding the Analytics
 * FilterBar cascade. Tests pin:
 *
 *   - Request-shape contract (required params return 400; extra
 *     params don't crash).
 *   - Response-shape contract (each row carries `{id, name, ...}`).
 *   - Workspace narrowing on the `/applications` endpoint (workspaceId
 *     wins over orgId when both are present — narrower scope wins).
 *   - Typeahead substring match + 50-row cap on `/test-cases`.
 *
 * Workspace + Application + Variant + TestCase models are mocked at
 * file scope so the test exercises the route logic without a Mongo
 * connection. Same shape as
 * `routes/__tests__/biAdmin.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  listWorkspacesInOrgs: vi.fn<(orgIds: string[]) => Promise<Array<{ _id: string; name: string; orgId: string }>>>(),
  appFind: vi.fn(),
  variantFind: vi.fn(),
  testCaseFind: vi.fn(),
  getRecentRunsForPicker: vi.fn(),
  getDistinctModelsForPicker: vi.fn(),
}))

vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  listWorkspacesInOrgs: (orgIds: string[]) => hoisted.listWorkspacesInOrgs(orgIds),
}))

vi.mock('@server/db/models/Application.js', () => ({
  Application: {
    find: (filter: unknown) => {
      const chain = {
        _filter: filter,
        select() { return chain },
        sort() { return chain },
        lean<T>() { return hoisted.appFind(filter) as Promise<T> },
      }
      return chain
    },
  },
}))

vi.mock('@server/db/models/Variant.js', () => ({
  Variant: {
    find: (filter: unknown) => {
      const chain = {
        _filter: filter,
        select() { return chain },
        sort() { return chain },
        lean<T>() { return hoisted.variantFind(filter) as Promise<T> },
      }
      return chain
    },
  },
}))

vi.mock('@server/db/models/TestCase.js', () => ({
  TestCase: {
    find: (filter: unknown) => {
      const chain = {
        _filter: filter,
        select() { return chain },
        sort() { return chain },
        limit() { return chain },
        lean<T>() { return hoisted.testCaseFind(filter) as Promise<T> },
      }
      return chain
    },
  },
}))

vi.mock('@server/application/bi/index.js', () => ({
  getRecentRunsForPicker: (filter: unknown) => hoisted.getRecentRunsForPicker(filter),
  getDistinctModelsForPicker: (filter: unknown) => hoisted.getDistinctModelsForPicker(filter),
  // Pure helpers — stub the same URL contract the real ones implement.
  decodeRunType: (v: string) =>
    v === 'discovery' ? { runType: 'discovery', isResume: false }
      : v === 'discovery_resume' ? { runType: 'discovery', isResume: true }
        : v === 'replay' ? { runType: 'replay' } : {},
  RUN_AGENTS: ['planner', 'generator', 'healer', 'extractor', 'auditor'],
}))

let server: ReturnType<typeof createServer> | null = null
let url = ''

async function startServer(): Promise<void> {
  const mod = await import('@server/routes/admin/biPickers.js')
  const app: Express = express()
  app.use('/api/admin/bi-pickers', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  const port = (server!.address() as AddressInfo).port
  url = `http://127.0.0.1:${port}/api/admin/bi-pickers`
}

async function stopServer(): Promise<void> {
  if (!server) return
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
}

beforeEach(async () => {
  hoisted.listWorkspacesInOrgs.mockReset()
  hoisted.appFind.mockReset()
  hoisted.variantFind.mockReset()
  hoisted.testCaseFind.mockReset()
  hoisted.getRecentRunsForPicker.mockReset()
  vi.resetModules()
  await startServer()
})

afterEach(async () => {
  await stopServer()
})

describe('GET /workspaces', () => {
  it('400s when orgId is missing', async () => {
    const res = await fetch(`${url}/workspaces`)
    expect(res.status).toBe(400)
  })

  it('returns workspaces shaped as {id, name, orgId}', async () => {
    hoisted.listWorkspacesInOrgs.mockResolvedValueOnce([
      { _id: 'ws-1', name: 'Production', orgId: 'org-1' },
      { _id: 'ws-2', name: 'Staging', orgId: 'org-1' },
    ])
    const res = await fetch(`${url}/workspaces?orgId=org-1`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([
      // Sorted by name asc.
      { id: 'ws-1', name: 'Production', orgId: 'org-1' },
      { id: 'ws-2', name: 'Staging', orgId: 'org-1' },
    ])
  })
})

describe('GET /applications', () => {
  it('400s when both workspaceId and orgId are missing', async () => {
    const res = await fetch(`${url}/applications`)
    expect(res.status).toBe(400)
  })

  it('uses workspaceId directly when supplied', async () => {
    hoisted.appFind.mockResolvedValueOnce([
      { _id: 'app-1', name: 'Acme', workspaceId: 'ws-1' },
    ])
    const res = await fetch(`${url}/applications?workspaceId=ws-1`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([{ id: 'app-1', name: 'Acme', workspaceId: 'ws-1' }])
    // The Mongo filter was scoped to the explicit workspace id, no
    // org-expansion fired.
    expect(hoisted.listWorkspacesInOrgs).not.toHaveBeenCalled()
  })

  it('expands orgId → workspaces → apps when only orgId is supplied', async () => {
    hoisted.listWorkspacesInOrgs.mockResolvedValueOnce([
      { _id: 'ws-1', name: 'Production', orgId: 'org-1' },
      { _id: 'ws-2', name: 'Staging', orgId: 'org-1' },
    ])
    hoisted.appFind.mockResolvedValueOnce([
      { _id: 'app-1', name: 'Acme', workspaceId: 'ws-1' },
      { _id: 'app-2', name: 'Acme Staging', workspaceId: 'ws-2' },
    ])
    const res = await fetch(`${url}/applications?orgId=org-1`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([
      { id: 'app-1', name: 'Acme', workspaceId: 'ws-1' },
      { id: 'app-2', name: 'Acme Staging', workspaceId: 'ws-2' },
    ])
  })

  it('returns [] (not 500) when the org has zero workspaces', async () => {
    // Org exists but has no workspaces — picker should show empty,
    // not error. The route short-circuits before issuing the
    // Application.find call.
    hoisted.listWorkspacesInOrgs.mockResolvedValueOnce([])
    const res = await fetch(`${url}/applications?orgId=org-empty`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([])
    expect(hoisted.appFind).not.toHaveBeenCalled()
  })
})

describe('GET /variants', () => {
  it('400s when applicationId is missing', async () => {
    const res = await fetch(`${url}/variants`)
    expect(res.status).toBe(400)
  })

  it('falls back to baseUrl for the picker label when name is empty', async () => {
    hoisted.variantFind.mockResolvedValueOnce([
      { _id: 'v-1', name: 'Prod', applicationId: 'app-1', baseUrl: 'https://acme.example' },
      { _id: 'v-2', name: '', applicationId: 'app-1', baseUrl: 'https://staging.example' },
    ])
    const res = await fetch(`${url}/variants?applicationId=app-1`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Array<{ name: string }>
    expect(body[0].name).toBe('Prod')
    // Empty name → use baseUrl as the visible label.
    expect(body[1].name).toBe('https://staging.example')
  })
})

describe('GET /test-cases (typeahead)', () => {
  it('400s when variantId is missing', async () => {
    const res = await fetch(`${url}/test-cases`)
    expect(res.status).toBe(400)
  })

  it('returns the first 50 cases by name when q is empty', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({
      _id: `tc-${i}`,
      name: `Case ${i}`,
      variantId: 'v-1',
    }))
    hoisted.testCaseFind.mockResolvedValueOnce(rows)
    const res = await fetch(`${url}/test-cases?variantId=v-1`)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toHaveLength(50)
  })

  it('passes a case-insensitive substring regex when q is supplied', async () => {
    hoisted.testCaseFind.mockResolvedValueOnce([])
    await fetch(`${url}/test-cases?variantId=v-1&q=Login`)
    const lastCall = hoisted.testCaseFind.mock.calls[0]?.[0] as { name?: { $regex: string; $options: string } }
    expect(lastCall.name?.$regex).toBe('Login')
    expect(lastCall.name?.$options).toBe('i')
  })

  it('escapes regex metacharacters in the q substring (defensive)', async () => {
    hoisted.testCaseFind.mockResolvedValueOnce([])
    // A `.*` should be escaped to `\.\*` so the search literally
    // looks for ".*" — not "match anything".
    await fetch(`${url}/test-cases?variantId=v-1&q=.*`)
    const lastCall = hoisted.testCaseFind.mock.calls[0]?.[0] as { name?: { $regex: string } }
    expect(lastCall.name?.$regex).toBe('\\.\\*')
  })
})

describe('GET /runs (run picker)', () => {
  it('returns recent runs scoped by the active filter, newest-first', async () => {
    hoisted.getRecentRunsForPicker.mockResolvedValueOnce([
      { runId: 'r-1', completedAt: '2026-06-19T14:00:00Z', runType: 'replay', testsPassed: 12, testsFailed: 0, testsSkipped: 0 },
      { runId: 'r-2', completedAt: '2026-06-19T09:00:00Z', runType: 'discovery', testsPassed: 8, testsFailed: 2, testsSkipped: 0 },
    ])
    const res = await fetch(`${url}/runs?orgId=org-1&variantId=v-1&sinceDays=7&limit=5`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Array<{ runId: string }>
    expect(body.map(r => r.runId)).toEqual(['r-1', 'r-2'])

    // Scope params threaded through; sinceDays → a completedAfter Date;
    // limit honored.
    const arg = hoisted.getRecentRunsForPicker.mock.calls[0]?.[0] as {
      orgId?: string; variantId?: string; limit?: number; completedAfter?: Date
    }
    expect(arg.orgId).toBe('org-1')
    expect(arg.variantId).toBe('v-1')
    expect(arg.limit).toBe(5)
    expect(arg.completedAfter).toBeInstanceOf(Date)
  })

  it('defaults sinceDays (30) and limit (25) when omitted', async () => {
    hoisted.getRecentRunsForPicker.mockResolvedValueOnce([])
    const res = await fetch(`${url}/runs`)
    expect(res.status).toBe(200)
    const arg = hoisted.getRecentRunsForPicker.mock.calls[0]?.[0] as { limit?: number; completedAfter?: Date }
    expect(arg.limit).toBe(25)
    // ~30 days ago (tolerance: a few minutes for test execution drift).
    const ageDays = (Date.now() - (arg.completedAfter as Date).getTime()) / 86_400_000
    expect(ageDays).toBeGreaterThan(29.9)
    expect(ageDays).toBeLessThan(30.1)
  })

  it('caps limit at 100', async () => {
    hoisted.getRecentRunsForPicker.mockResolvedValueOnce([])
    await fetch(`${url}/runs?limit=99999`)
    const arg = hoisted.getRecentRunsForPicker.mock.calls[0]?.[0] as { limit?: number }
    expect(arg.limit).toBe(100)
  })

  it('honors a custom from/to range (wins over sinceDays; `to` → end-of-day UTC)', async () => {
    hoisted.getRecentRunsForPicker.mockResolvedValueOnce([])
    // Custom range AND a sinceDays — the custom range must win, matching
    // the chart routes.
    await fetch(`${url}/runs?from=2026-03-01&to=2026-03-31&sinceDays=7`)
    const arg = hoisted.getRecentRunsForPicker.mock.calls[0]?.[0] as {
      completedAfter?: Date; completedBefore?: Date
    }
    expect(arg.completedAfter?.toISOString()).toBe('2026-03-01T00:00:00.000Z')
    // `to` normalized to the inclusive end of that UTC day.
    expect(arg.completedBefore?.toISOString()).toBe('2026-03-31T23:59:59.999Z')
  })

  it('500s (not crash) when the service throws', async () => {
    hoisted.getRecentRunsForPicker.mockRejectedValueOnce(new Error('bi down'))
    const res = await fetch(`${url}/runs?orgId=org-1`)
    expect(res.status).toBe(500)
  })
})

describe('GET /models', () => {
  it('returns the distinct model specs from the service, scoped, sans modelSpec', async () => {
    hoisted.getDistinctModelsForPicker.mockResolvedValueOnce([
      'anthropic:claude-3-5-sonnet', 'gpt-5.4-mini',
    ])
    const res = await fetch(`${url}/models?applicationId=app-1&runType=replay&agent=generator&modelSpec=should-be-ignored`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(['anthropic:claude-3-5-sonnet', 'gpt-5.4-mini'])
    // The picker decodes runType, validates the agent, and NEVER forwards
    // modelSpec (no self-trap) — the modelSpec query param is dropped.
    const arg = hoisted.getDistinctModelsForPicker.mock.calls[0][0]
    expect(arg.applicationId).toBe('app-1')
    expect(arg.runType).toBe('replay')
    expect(arg.agent).toBe('generator')
    expect('modelSpec' in arg).toBe(false)
  })

  it('drops an unknown agent value (validated against the five)', async () => {
    hoisted.getDistinctModelsForPicker.mockClear()
    hoisted.getDistinctModelsForPicker.mockResolvedValueOnce([])
    await fetch(`${url}/models?agent=scanner`)
    expect(hoisted.getDistinctModelsForPicker.mock.calls[0][0].agent).toBeUndefined()
  })

  it('500s (not crash) when the service throws', async () => {
    hoisted.getDistinctModelsForPicker.mockRejectedValueOnce(new Error('bi down'))
    const res = await fetch(`${url}/models`)
    expect(res.status).toBe(500)
  })
})
