/**
 * Saving a Create Tests template's picked Test Data Sets.
 *
 * The dialog sends every picked id on each save, a picked Set deleted since
 * included: the template keeps it, shown as Deleted, until the tester
 * removes it. So an edit checks only the ids it newly picks against the
 * template's variant; one already saved never stops an unrelated edit. A new
 * template checks every id.
 *
 * The real router and the real reference check are mounted; the template
 * repository and the Set lookup are replaced, so the test sees which ids are
 * checked and whether the save goes through.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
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

const repo = vi.hoisted(() => ({
  create: vi.fn(),
  findOneByIdInWorkspace: vi.fn(),
  updateOneByIdInWorkspace: vi.fn(),
}))
vi.mock('@server/domain/runTemplates/runTemplateRepository.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  create: (input: unknown) => repo.create(input),
  findOneByIdInWorkspace: (...a: unknown[]) => repo.findOneByIdInWorkspace(...a),
  updateOneByIdInWorkspace: (...a: unknown[]) => repo.updateOneByIdInWorkspace(...a),
}))

/** The variant's Sets: `set-a` and `set-b`. Anything else is gone or
 * another variant's. */
const findIdsInVariant = vi.hoisted(() => vi.fn(async (_ws: string, variantId: string, ids: string[]) =>
  variantId === 'v-staging' ? ids.filter((id) => id === 'set-a' || id === 'set-b') : []))
vi.mock('@server/domain/testDataSets/index.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  findIdsInVariant: (...a: [string, string, string[]]) => findIdsInVariant(...a),
}))

// A new template also names its variant and app; both are this workspace's.
vi.mock('@server/domain/applications/applicationRepository.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  findOneByIdInWorkspace: async (id: string) => ({ _id: id }),
}))
vi.mock('@server/domain/variants/variantRepository.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  existsByIdInWorkspace: async () => true,
}))

let server: ReturnType<typeof createServer>
let base = ''

beforeAll(async () => {
  const app: Express = express()
  app.use(express.json())
  app.use('/run-templates', ((await import('@server/routes/runTemplates.js')) as { default: express.Router }).default)
  server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 120_000)

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
})

beforeEach(() => {
  findIdsInVariant.mockClear()
  repo.create.mockReset().mockImplementation(async (input: Record<string, unknown>) => ({ _id: 't-new', ...input }))
  repo.findOneByIdInWorkspace.mockReset().mockResolvedValue({
    _id: 't-1', kind: 'generation', variantId: 'v-staging', testDataSetIds: ['set-gone'],
  })
  repo.updateOneByIdInWorkspace.mockReset().mockImplementation(async (_id: string, _ws: string, patch: Record<string, unknown>) => ({ _id: 't-1', ...patch }))
})

const send = (method: 'POST' | 'PUT', path: string, body: Record<string, unknown>) =>
  fetch(`${base}/run-templates/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

describe('PUT /run-templates/:id — picked Test Data Sets', () => {
  it('saves an unrelated edit while a picked Set deleted since is still on the template', async () => {
    const res = await send('PUT', 't-1', { name: 'Renamed', testDataSetIds: ['set-gone'] })
    expect(res.status).toBe(200)
    expect(repo.updateOneByIdInWorkspace).toHaveBeenCalled()
    expect(findIdsInVariant).not.toHaveBeenCalled()
  })

  it('checks only the newly picked ids, against the saved template\'s variant', async () => {
    const res = await send('PUT', 't-1', { testDataSetIds: ['set-gone', 'set-a'] })
    expect(res.status).toBe(200)
    expect(findIdsInVariant).toHaveBeenCalledWith('ws-1', 'v-staging', ['set-a'])
  })

  it('refuses a newly picked Set that isn\'t the variant\'s, and saves nothing', async () => {
    const res = await send('PUT', 't-1', { testDataSetIds: ['set-gone', 'set-other-variant'] })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: "A picked Test Data Set isn't one of this variant's Sets." })
    expect(repo.updateOneByIdInWorkspace).not.toHaveBeenCalled()
  })
})

describe('POST /run-templates — picked Test Data Sets', () => {
  it('checks every picked id on a new template', async () => {
    const res = await send('POST', '', { kind: 'generation', name: 'New', variantId: 'v-staging', applicationId: 'app-1', testDataSetIds: ['set-a', 'set-gone'] })
    expect(res.status).toBe(404)
    expect(repo.create).not.toHaveBeenCalled()
  })
})
