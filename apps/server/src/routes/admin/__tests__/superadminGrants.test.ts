/**
 * /api/admin/superadmin-grants — list, create, revoke.
 *
 * Mirrors the stub pattern from `adminOrgs.test.ts`: the auth
 * middleware is stubbed (no Better Auth needed), the user-lookup repo
 * is stubbed, the grant repo is stubbed (in-memory map), and the
 * audit repo is stubbed so we can assert "record was called BEFORE
 * the handler returned" — the load-bearing audit-before-return
 * contract.
 *
 * Covers:
 *   • Self-revoke is refused with 403 before any state changes.
 *   • Successful create + revoke each produce exactly one audit row.
 *   • Revoke of a non-existent grant returns 404.
 *   • Create with a missing email returns 400.
 *   • Create of an already-granted user returns 409.
 *
 * The "revocation propagates to the middleware" integration is
 * covered separately by the requireSuperadmin tests in
 * `infrastructure/auth/__tests__/superadmin.test.ts`.
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Auth middleware stub ───────────────────────────────────────────────
//
// `actorId` is mutated per-test so we can simulate "the actor IS the
// revoke target" (self-revoke refusal).
const actorId = { value: 'sa-1', email: 'sa@x.io' }

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: actorId.value, email: actorId.email, isSuperadmin: true }
    next()
  },
  requireSuperadmin: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: actorId.value, email: actorId.email, isSuperadmin: true }
    next()
  },
}))

// ── User repo stub ─────────────────────────────────────────────────────

const userState = vi.hoisted(() => ({
  findUserByEmail: vi.fn(),
  findUsersByIds: vi.fn(),
}))

vi.mock('@server/infrastructure/auth/userRepository.js', () => ({
  findUserByEmail: (...args: unknown[]) => userState.findUserByEmail(...args),
  findUsersByIds: (...args: unknown[]) => userState.findUsersByIds(...args),
}))

// ── Grant repo stub ────────────────────────────────────────────────────

interface FakeGrant {
  _id: string
  userId: string
  grantedBy: string
  grantedAt: Date
}

const grantState = vi.hoisted(() => ({
  rows: new Map<string, FakeGrant>(),
}))

class FakeAlreadyExists extends Error {
  readonly userId: string
  constructor(userId: string) { super(`already`); this.userId = userId; this.name = 'SuperadminGrantAlreadyExistsError' }
}
class FakeNotFound extends Error {
  readonly userId: string
  constructor(userId: string) { super(`not found`); this.userId = userId; this.name = 'SuperadminGrantNotFoundError' }
}

vi.mock('@server/domain/superadminGrants/index.js', () => ({
  SYSTEM_BOOTSTRAP_GRANTOR: 'system:bootstrap',
  FIRST_ACCOUNT_GRANTOR: 'system:first-account',
  SuperadminGrantAlreadyExistsError: FakeAlreadyExists,
  SuperadminGrantNotFoundError: FakeNotFound,
  findGrantByUserId: vi.fn(async (userId: string) => grantState.rows.get(userId) ?? null),
  isSuperadminUser: vi.fn(async (userId: string) => grantState.rows.has(userId)),
  listAllGrants: vi.fn(async () => [...grantState.rows.values()].sort((a, b) => a.grantedAt.getTime() - b.grantedAt.getTime())),
  countAllGrants: vi.fn(async () => grantState.rows.size),
  createGrant: vi.fn(async (input: { userId: string; grantedBy: string; _id?: string; grantedAt?: Date }) => {
    if (grantState.rows.has(input.userId)) {
      throw new FakeAlreadyExists(input.userId)
    }
    const row: FakeGrant = {
      _id: input._id ?? `grant-${input.userId}`,
      userId: input.userId,
      grantedBy: input.grantedBy,
      grantedAt: input.grantedAt ?? new Date(),
    }
    grantState.rows.set(input.userId, row)
    return row
  }),
  deleteGrantByUserId: vi.fn(async (userId: string) => {
    const row = grantState.rows.get(userId)
    if (!row) throw new FakeNotFound(userId)
    grantState.rows.delete(userId)
    return row
  }),
}))

// ── User-flag projection stub ──────────────────────────────────────────

const projectionState = vi.hoisted(() => ({
  projectGrantOnUserFlag: vi.fn().mockResolvedValue(undefined),
  clearGrantOnUserFlag: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@server/application/access/index.js', () => ({
  projectGrantOnUserFlag: (...args: unknown[]) => projectionState.projectGrantOnUserFlag(...args),
  clearGrantOnUserFlag: (...args: unknown[]) => projectionState.clearGrantOnUserFlag(...args),
}))

// ── Audit stub ─────────────────────────────────────────────────────────

const auditState = vi.hoisted(() => ({
  records: [] as Array<{ action: string; result: string; meta?: unknown; before?: unknown }>,
  record: vi.fn(),
}))

vi.mock('@server/infrastructure/audit/repo.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/infrastructure/audit/repo.js')
  >('@server/infrastructure/audit/repo.js')
  return {
    ...actual,
    auditRepo: {
      record: auditState.record,
      query: vi.fn(),
      count: vi.fn(),
    },
  }
})

// ── Server setup ──────────────────────────────────────────────────────

async function startServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const superadminGrantsRouter = (await import('../superadminGrants.js')).default
  const app: Express = express()
  app.use(express.json())
  app.use('/api/admin/superadmin-grants', superadminGrantsRouter)
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/api/admin/superadmin-grants`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  }
}

let server: { url: string; close: () => Promise<void> }

beforeEach(async () => {
  actorId.value = 'sa-1'
  actorId.email = 'sa@x.io'
  grantState.rows.clear()
  auditState.records = []
  auditState.record.mockReset()
  auditState.record.mockImplementation(async (event: { action: string; result: string; meta?: unknown; before?: unknown }) => {
    auditState.records.push({ action: event.action, result: event.result, meta: event.meta, before: event.before })
    return { _id: 'audit-1', ...event }
  })
  userState.findUserByEmail.mockReset()
  userState.findUsersByIds.mockReset()
  userState.findUsersByIds.mockResolvedValue(new Map())
  projectionState.projectGrantOnUserFlag.mockClear()
  projectionState.clearGrantOnUserFlag.mockClear()
  server = await startServer()
})

afterEach(async () => {
  await server.close()
})

describe('POST /api/admin/superadmin-grants — create', () => {
  it('400 when email is missing', async () => {
    const r = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(r.status).toBe(400)
    const body = await r.json()
    expect(JSON.stringify(body)).toContain('email is required')
  })

  it('400 when no user with that email exists', async () => {
    userState.findUserByEmail.mockResolvedValueOnce(null)
    const r = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ghost@x.io' }),
    })
    expect(r.status).toBe(400)
    expect(JSON.stringify(await r.json())).toContain('must sign up')
  })

  it('201 + audit recorded when a fresh grant is created', async () => {
    userState.findUserByEmail.mockResolvedValueOnce({ id: 'u-2', email: 'newadmin@x.io' })
    const r = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'newadmin@x.io' }),
    })
    expect(r.status).toBe(201)
    // Audit row written.
    expect(auditState.records).toHaveLength(1)
    expect(auditState.records[0]?.action).toBe('superadmin.grant_created')
    expect(auditState.records[0]?.result).toBe('success')
    // User-flag projection ran.
    expect(projectionState.projectGrantOnUserFlag).toHaveBeenCalledWith('u-2')
  })

  it('409 when the user already holds a grant', async () => {
    userState.findUserByEmail.mockResolvedValue({ id: 'u-2', email: 'newadmin@x.io' })
    grantState.rows.set('u-2', { _id: 'grant-u-2', userId: 'u-2', grantedBy: 'sa-1', grantedAt: new Date() })
    const r = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'newadmin@x.io' }),
    })
    expect(r.status).toBe(409)
    // Failure audit row recorded — auditedAction records both
    // success and failure outcomes.
    expect(auditState.records).toHaveLength(1)
    expect(auditState.records[0]?.result).toBe('failure')
  })
})

describe('DELETE /api/admin/superadmin-grants/:userId — revoke', () => {
  it('403 on self-revoke (refusal happens BEFORE any state change or audit row)', async () => {
    actorId.value = 'u-1'
    grantState.rows.set('u-1', { _id: 'grant-u-1', userId: 'u-1', grantedBy: 'u-1', grantedAt: new Date() })
    const r = await fetch(`${server.url}/u-1`, { method: 'DELETE' })
    expect(r.status).toBe(403)
    // Self-revoke is a precondition violation; no audit row, no
    // projection write, grant still present.
    expect(auditState.records).toHaveLength(0)
    expect(projectionState.clearGrantOnUserFlag).not.toHaveBeenCalled()
    expect(grantState.rows.has('u-1')).toBe(true)
  })

  it('404 when no grant exists for the target user', async () => {
    const r = await fetch(`${server.url}/u-ghost`, { method: 'DELETE' })
    expect(r.status).toBe(404)
    expect(auditState.records).toHaveLength(0)
  })

  it('204 + audit recorded when revoke succeeds (meta carries revokee email for forensics)', async () => {
    grantState.rows.set('u-2', { _id: 'grant-u-2', userId: 'u-2', grantedBy: 'sa-1', grantedAt: new Date('2026-01-15') })
    // Resolve email so the audit meta picks it up — load-bearing for
    // forensic readability after the User row may be deleted.
    userState.findUsersByIds.mockImplementationOnce(async (ids: string[]) => {
      const map = new Map<string, { id: string; email: string }>()
      if (ids.includes('u-2')) map.set('u-2', { id: 'u-2', email: 'gone@x.io' })
      return map
    })
    const r = await fetch(`${server.url}/u-2`, { method: 'DELETE' })
    expect(r.status).toBe(204)
    expect(auditState.records).toHaveLength(1)
    expect(auditState.records[0]?.action).toBe('superadmin.grant_revoked')
    expect(auditState.records[0]?.result).toBe('success')
    // before snapshot carries grantor + grantedAt.
    expect(auditState.records[0]?.before).toMatchObject({
      grantedBy: 'sa-1',
      grantedAt: '2026-01-15T00:00:00.000Z',
    })
    // meta carries the revokee email so the audit row is self-
    // contained even if the User row is later hard-deleted.
    expect(auditState.records[0]?.meta).toMatchObject({ email: 'gone@x.io' })
    expect(projectionState.clearGrantOnUserFlag).toHaveBeenCalledWith('u-2')
    expect(grantState.rows.has('u-2')).toBe(false)
  })
})

describe('GET /api/admin/superadmin-grants — list', () => {
  it('returns grants with email + grantor-email resolved and bootstrap grantor flagged', async () => {
    grantState.rows.set('u-2', { _id: 'g-2', userId: 'u-2', grantedBy: 'sa-1', grantedAt: new Date(2026, 0, 1) })
    grantState.rows.set('u-3', { _id: 'g-3', userId: 'u-3', grantedBy: 'system:bootstrap', grantedAt: new Date(2025, 0, 1) })
    grantState.rows.set('u-4', { _id: 'first-account', userId: 'u-4', grantedBy: 'system:first-account', grantedAt: new Date(2024, 0, 1) })
    userState.findUsersByIds.mockImplementation(async (ids: string[]) => {
      const map = new Map<string, { id: string; email: string }>()
      if (ids.includes('u-2')) map.set('u-2', { id: 'u-2', email: 'u2@x.io' })
      if (ids.includes('u-3')) map.set('u-3', { id: 'u-3', email: 'u3@x.io' })
      if (ids.includes('sa-1')) map.set('sa-1', { id: 'sa-1', email: 'sa@x.io' })
      return map
    })
    const r = await fetch(server.url)
    expect(r.status).toBe(200)
    const body = await r.json() as { grants: Array<{ userId: string; email: string | null; grantedBy: string; grantedByEmail: string | null }> }
    // Sorted by grantedAt asc — u-3 (Jan 2025) before u-2 (Jan 2026).
    expect(body.grants.map((g) => g.userId)).toEqual(['u-4', 'u-3', 'u-2'])
    // Bootstrap grantor's grantedByEmail is null (UI renders "System
    // (env bootstrap)").
    const bootstrap = body.grants.find((g) => g.grantedBy === 'system:bootstrap')!
    expect(bootstrap.grantedByEmail).toBeNull()
    // So is the first account's, and it is never looked up as a user.
    expect(body.grants.find((g) => g.grantedBy === 'system:first-account')!.grantedByEmail).toBeNull()
    for (const call of userState.findUsersByIds.mock.calls) {
      expect(call[0]).not.toContain('system:first-account')
    }
    // Human grantor's email resolves.
    const human = body.grants.find((g) => g.grantedBy === 'sa-1')!
    expect(human.grantedByEmail).toBe('sa@x.io')
  })
})
