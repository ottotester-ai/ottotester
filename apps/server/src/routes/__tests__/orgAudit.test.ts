/**
 * /api/orgs/:orgId/audit route tests.
 *
 * Mirrors usage.test.ts: `requireOrgPermission` is modeled with a real
 * membership table so the 403 + scoping assertions are meaningful, and the
 * read use-case is mocked (its resolution/redaction is covered by
 * orgAuditReader.test.ts). Pins: the route is membership-gated, delegates
 * with the gate-resolved org id (not the raw param), parses pagination/time
 * params, and 500s cleanly when the reader throws.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const readerState = vi.hoisted(() => ({ readOrgAuditLog: vi.fn() }))
vi.mock('@server/application/audit/orgAuditReader.js', () => ({
  readOrgAuditLog: readerState.readOrgAuditLog,
}))

const usersState = vi.hoisted(() => ({ resolveUserIdsByEmail: vi.fn() }))
vi.mock('@server/infrastructure/users/index.js', () => ({
  resolveUserIdsByEmail: usersState.resolveUserIdsByEmail,
}))

// `requireOrgPermission('audit.read')` modeled with a fixed membership
// table: `org-1` only. The gate resolves :orgId, 403s a non-member, and on
// success populates `req.org` — the contract the route depends on.
const MEMBER_ORGS = new Set(['org-1'])
vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const requireOrgPermission =
    () =>
    (req: express.Request, res: express.Response, next: express.NextFunction) => {
      const raw = req.params.orgId
      const orgId = Array.isArray(raw) ? raw[0] : (raw ?? '')
      ;(req as unknown as { user: { id: string } }).user = { id: 'u-member' }
      if (!MEMBER_ORGS.has(orgId)) {
        return res.status(403).json({ error: 'Forbidden — not a member of this org' })
      }
      ;(req as unknown as { org: { _id: string } }).org = { _id: orgId }
      next()
    }
  return { requireOrgPermission }
})

const orgAuditRouter = (await import('@server/routes/orgAudit.js')).default

let server: ReturnType<typeof createServer>
let baseUrl: string

beforeEach(async () => {
  readerState.readOrgAuditLog.mockReset()
  usersState.resolveUserIdsByEmail.mockReset().mockResolvedValue([])
  const app: Express = express()
  app.use('/api/orgs', orgAuditRouter)
  await new Promise<void>((resolve) => {
    server = createServer(app)
    server.listen(0, () => resolve())
  })
  const { port } = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe('GET /api/orgs/:orgId/audit', () => {
  it('returns the page for a member, scoped to the gate-resolved org', async () => {
    readerState.readOrgAuditLog.mockResolvedValue({ rows: [{ id: 'e1' }], limit: 50, offset: 0 })
    const res = await fetch(`${baseUrl}/api/orgs/org-1/audit`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { rows: unknown[]; limit: number }
    expect(body.rows).toHaveLength(1)
    expect(readerState.readOrgAuditLog).toHaveBeenCalledWith('org-1', expect.any(Object))
  })

  it('parses pagination + time params', async () => {
    readerState.readOrgAuditLog.mockResolvedValue({ rows: [], limit: 10, offset: 20 })
    const res = await fetch(
      `${baseUrl}/api/orgs/org-1/audit?limit=10&offset=20&since=2026-06-01T00:00:00.000Z`,
    )
    expect(res.status).toBe(200)
    const [orgId, opts] = readerState.readOrgAuditLog.mock.calls[0]
    expect(orgId).toBe('org-1')
    expect(opts.limit).toBe(10)
    expect(opts.offset).toBe(20)
    expect(opts.since).toBeInstanceOf(Date)
    expect(opts.until).toBeUndefined()
  })

  it('passes the category filter through to the reader', async () => {
    readerState.readOrgAuditLog.mockResolvedValue({ rows: [], limit: 50, offset: 0 })
    const res = await fetch(`${baseUrl}/api/orgs/org-1/audit?category=members`)
    expect(res.status).toBe(200)
    expect(readerState.readOrgAuditLog.mock.calls[0][1].category).toBe('members')
  })

  it('resolves an actor email to ids and passes them to the reader', async () => {
    usersState.resolveUserIdsByEmail.mockResolvedValue(['u_a'])
    readerState.readOrgAuditLog.mockResolvedValue({ rows: [], limit: 50, offset: 0 })
    const res = await fetch(`${baseUrl}/api/orgs/org-1/audit?actor=alice%40acme.com`)
    expect(res.status).toBe(200)
    expect(usersState.resolveUserIdsByEmail).toHaveBeenCalledWith('alice@acme.com')
    expect(readerState.readOrgAuditLog.mock.calls[0][1].actorUserIds).toEqual(['u_a'])
  })

  it('hands an empty actor-id list to the reader when the email matches no user', async () => {
    usersState.resolveUserIdsByEmail.mockResolvedValue([])
    readerState.readOrgAuditLog.mockResolvedValue({ rows: [], limit: 50, offset: 0 })
    const res = await fetch(`${baseUrl}/api/orgs/org-1/audit?actor=nobody%40x.com`)
    expect(res.status).toBe(200)
    // The reader owns the empty short-circuit + clamping (consistent shape).
    expect(readerState.readOrgAuditLog.mock.calls[0][1].actorUserIds).toEqual([])
  })

  it('403s a non-member and never calls the reader', async () => {
    const res = await fetch(`${baseUrl}/api/orgs/org-other/audit`)
    expect(res.status).toBe(403)
    expect(readerState.readOrgAuditLog).not.toHaveBeenCalled()
  })

  it('500s cleanly when the reader throws', async () => {
    readerState.readOrgAuditLog.mockRejectedValue(new Error('mongo down'))
    const res = await fetch(`${baseUrl}/api/orgs/org-1/audit`)
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/Failed to read the audit log/)
  })
})
