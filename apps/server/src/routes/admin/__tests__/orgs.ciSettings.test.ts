/**
 * /api/admin/orgs/:orgId/ci-settings + /retention-impact route
 * integration. Mocks the four module-boundary dependencies (settings
 * repo, workspaces repo, applications repo, mongoose). Auth is
 * stubbed to a passthrough so the test focuses on the new handler
 * logic.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  findByOrgId: vi.fn<(...a: unknown[]) => unknown>(),
  upsertCi: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  upsertInternal: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  previewSweep: vi.fn<(...a: unknown[]) => Promise<number>>().mockResolvedValue(0),
  auditRecord: vi.fn<(...a: unknown[]) => Promise<void>>().mockResolvedValue(undefined),
  getRetention: vi.fn<() => number>().mockReturnValue(7),
}))

vi.mock('@server/domain/orgs/settings/orgSettingsRepository.js', () => ({
  findByOrgId: (...a: unknown[]) => hoisted.findByOrgId(...a),
  upsertCiSettingsByOrgId: (...a: unknown[]) => hoisted.upsertCi(...a),
  upsertInternalByOrgId: (...a: unknown[]) => hoisted.upsertInternal(...a),
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  listWorkspacesInOrgs: vi.fn(),
}))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  previewSweepCount: (...a: unknown[]) => hoisted.previewSweep(...a),
}))
vi.mock('@server/infrastructure/audit/index.js', () => ({
  auditRepo: { record: (...a: unknown[]) => hoisted.auditRecord(...a) },
  AUDIT_ACTIONS: { org: { updated: 'org.updated' } },
  AUDIT_TARGET_TYPES: { org: 'org' },
}))
vi.mock('@server/infrastructure/git/stateLayout.js', () => ({
  getWorktreeRetentionDays: () => hoisted.getRetention(),
}))
vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const passthrough = () => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    ;(req as unknown as { user: { id: string; email: string; name: string } }).user = {
      id: 'admin-1', email: 'admin@example.com', name: 'Admin',
    }
    next()
  }
  return {
    requireSession: passthrough(),
    requireSuperadmin: passthrough(),
  }
})

// Pull in just enough of orgs.ts's other deps so the import doesn't
// explode. We don't exercise the org-create flow here.
vi.mock('@server/infrastructure/auth/betterAuth.js', () => ({
  getAuth: () => ({ api: { createOrganization: vi.fn() } }),
}))
vi.mock('@server/infrastructure/auth/userRepository.js', () => ({
  findUserByEmail: vi.fn(),
  findUsersByIds: vi.fn().mockResolvedValue([]),
}))
vi.mock('@server/domain/orgs/orgRepository.js', () => ({
  asId: (id: string) => id,
  idToString: (id: unknown) => String(id),
}))
vi.mock('@server/db/models/Org.js', () => ({}))
vi.mock('better-auth/node', () => ({
  fromNodeHeaders: () => new Headers(),
}))

let server: ReturnType<typeof createServer> | null = null
let url = ''

async function startServer(): Promise<void> {
  const mod = await import('@server/routes/admin/orgs.js')
  const app: Express = express()
  app.use(express.json())
  app.use('/api/admin/orgs', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  const port = (server!.address() as AddressInfo).port
  url = `http://127.0.0.1:${port}/api/admin/orgs`
}

async function stopServer(): Promise<void> {
  if (!server) return
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
}

beforeEach(async () => {
  hoisted.findByOrgId.mockReset()
  hoisted.upsertCi.mockReset()
  hoisted.upsertInternal.mockReset()
  hoisted.previewSweep.mockReset().mockResolvedValue(0)
  hoisted.auditRecord.mockReset().mockResolvedValue(undefined)
  hoisted.getRetention.mockReset().mockReturnValue(7)
  vi.resetModules()
  await startServer()
})

afterEach(async () => {
  await stopServer()
})

describe('GET /api/admin/orgs/:orgId/ci-settings', () => {
  it('returns null fields and envDefaults when no settings doc exists', async () => {
    hoisted.findByOrgId.mockResolvedValueOnce(null)
    const res = await fetch(`${url}/org-1/ci-settings`)
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(body).toMatchObject({
      orgId: 'org-1',
      maxConcurrentRuns: null,
      artifactRetentionDays: null,
      envDefaults: { artifactRetentionDays: 7 },
    })
  })

  it('returns persisted values when settings exist', async () => {
    hoisted.findByOrgId.mockResolvedValueOnce({
      orgId: 'org-1', maxConcurrentRuns: 5, artifactRetentionDays: 30,
    })
    const res = await fetch(`${url}/org-1/ci-settings`)
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(body.maxConcurrentRuns).toBe(5)
    expect(body.artifactRetentionDays).toBe(30)
  })
})

describe('PATCH /api/admin/orgs/:orgId/ci-settings', () => {
  it('updates both fields, audits, and returns the new state', async () => {
    hoisted.findByOrgId.mockResolvedValueOnce({
      orgId: 'org-1', maxConcurrentRuns: 3, artifactRetentionDays: 14,
    })
    hoisted.upsertCi.mockResolvedValueOnce({
      orgId: 'org-1', maxConcurrentRuns: 5, artifactRetentionDays: 30,
    })
    const res = await fetch(`${url}/org-1/ci-settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxConcurrentRuns: 5, artifactRetentionDays: 30 }),
    })
    expect(res.status).toBe(200)
    expect(hoisted.upsertCi).toHaveBeenCalledWith('org-1', {
      maxConcurrentRuns: 5,
      artifactRetentionDays: 30,
    })
    // Audit fires with before + after
    expect(hoisted.auditRecord).toHaveBeenCalledTimes(1)
    const auditArg = hoisted.auditRecord.mock.calls[0][0] as Record<string, unknown>
    expect(auditArg).toMatchObject({
      action: 'org.updated',
      targetType: 'org',
      targetId: 'org-1',
    })
  })

  it('clears a field when value is null', async () => {
    hoisted.findByOrgId.mockResolvedValueOnce({ orgId: 'org-1', maxConcurrentRuns: 5 })
    hoisted.upsertCi.mockResolvedValueOnce({ orgId: 'org-1' })
    const res = await fetch(`${url}/org-1/ci-settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxConcurrentRuns: null }),
    })
    expect(res.status).toBe(200)
    expect(hoisted.upsertCi).toHaveBeenCalledWith('org-1', { maxConcurrentRuns: null })
  })

  it('rejects non-integer maxConcurrentRuns', async () => {
    const res = await fetch(`${url}/org-1/ci-settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxConcurrentRuns: 2.5 }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.upsertCi).not.toHaveBeenCalled()
  })

  it('rejects negative retention', async () => {
    const res = await fetch(`${url}/org-1/ci-settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ artifactRetentionDays: -1 }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.upsertCi).not.toHaveBeenCalled()
  })

  it('rejects empty body', async () => {
    const res = await fetch(`${url}/org-1/ci-settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(400)
  })
})

describe('PATCH /api/admin/orgs/:orgId/internal', () => {
  it('marks an org internal, audits, and returns the new state', async () => {
    hoisted.findByOrgId.mockResolvedValueOnce({ orgId: 'org-1' }) // not internal before
    hoisted.upsertInternal.mockResolvedValueOnce({ orgId: 'org-1', internal: true })
    const res = await fetch(`${url}/org-1/internal`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ internal: true }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ orgId: 'org-1', internal: true })
    expect(hoisted.upsertInternal).toHaveBeenCalledWith('org-1', true)
  })

  it('clears the internal flag', async () => {
    hoisted.findByOrgId.mockResolvedValueOnce({ orgId: 'org-1', internal: true })
    hoisted.upsertInternal.mockResolvedValueOnce({ orgId: 'org-1' })
    const res = await fetch(`${url}/org-1/internal`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ internal: false }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ orgId: 'org-1', internal: false })
    expect(hoisted.upsertInternal).toHaveBeenCalledWith('org-1', false)
  })

  it('rejects a non-boolean internal (400), no write', async () => {
    const res = await fetch(`${url}/org-1/internal`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ internal: 'yes' }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.upsertInternal).not.toHaveBeenCalled()
  })

  it('the classification audit carries only the boolean + org id (no owner/session)', async () => {
    hoisted.findByOrgId.mockResolvedValueOnce({ orgId: 'org-1' })
    hoisted.upsertInternal.mockResolvedValueOnce({ orgId: 'org-1', internal: true })
    await fetch(`${url}/org-1/internal`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ internal: true }),
    })
    expect(hoisted.auditRecord).toHaveBeenCalledTimes(1)
    const audit = hoisted.auditRecord.mock.calls[0][0] as Record<string, unknown>
    expect(audit).toMatchObject({
      action: 'org.updated',
      targetType: 'org',
      targetId: 'org-1',
      meta: { field: 'internal' },
      before: { internal: false },
      after: { internal: true },
    })
    // Bounded payload: before/after are the boolean alone — no owner email,
    // no session, no page dump.
    expect(audit.before).toEqual({ internal: false })
    expect(audit.after).toEqual({ internal: true })
  })
})

describe('GET /api/admin/orgs/:orgId/retention-impact', () => {
  it('delegates to previewSweepCount and returns the count', async () => {
    hoisted.previewSweep.mockResolvedValueOnce(12)
    const res = await fetch(`${url}/org-1/retention-impact?days=7`)
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(body).toMatchObject({ orgId: 'org-1', days: 7, affected: 12 })
    expect(hoisted.previewSweep).toHaveBeenCalledWith('org-1', 7)
  })

  it('returns 0 affected when previewSweepCount returns 0', async () => {
    hoisted.previewSweep.mockResolvedValueOnce(0)
    const res = await fetch(`${url}/org-1/retention-impact?days=7`)
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(body).toMatchObject({ affected: 0 })
  })

  it('rejects non-integer days', async () => {
    const res = await fetch(`${url}/org-1/retention-impact?days=abc`)
    expect(res.status).toBe(400)
    expect(hoisted.previewSweep).not.toHaveBeenCalled()
  })

  it('rejects negative days', async () => {
    const res = await fetch(`${url}/org-1/retention-impact?days=-3`)
    expect(res.status).toBe(400)
    expect(hoisted.previewSweep).not.toHaveBeenCalled()
  })
})
