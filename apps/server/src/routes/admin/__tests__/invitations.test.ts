/**
 * /api/admin/invitations — cross-org invitations directory tests.
 *
 * Mirrors the stub pattern from `adminOrgs.test.ts`: the auth
 * middleware is stubbed (no Better Auth needed), the userRepository
 * batch lookup is stubbed, mongoose's `connection.db` is stubbed with
 * an in-memory implementation of the `invitations` + `organizations`
 * collections, and the audit repo is stubbed so we can assert "record
 * was called BEFORE the handler returned" — the load-bearing audit-
 * before-return contract this surface adds the explicit `list_viewed`
 * action for.
 *
 * Covers:
 *   • Cross-org aggregation: invitations from two different orgs both
 *     appear in the unfiltered list.
 *   • Status filter: pending / accepted / expired each return correct
 *     subset (expired is synthetic — a pending row past expiresAt).
 *   • orgId filter narrows to one tenant.
 *   • Invitee email substring filter (server-side regex on email).
 *   • Inviter email substring filter (in-memory after user batch
 *     lookup) — INDEPENDENT of invitee filter.
 *   • Audit-on-read writes exactly one row before the response, with
 *     filter primitives + result count in meta + after.
 *   • Invalid status returns 400 without firing an audit row.
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Auth middleware stub ───────────────────────────────────────────────

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'sa-1', email: 'sa@x.io', isSuperadmin: true }
    next()
  },
  requireSuperadmin: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'sa-1', email: 'sa@x.io', isSuperadmin: true }
    next()
  },
}))

// ── User repo stub ─────────────────────────────────────────────────────

const userState = vi.hoisted(() => ({
  findUsersByIds: vi.fn(),
}))

vi.mock('@server/infrastructure/auth/userRepository.js', () => ({
  findUsersByIds: (...args: unknown[]) => userState.findUsersByIds(...args),
}))

// ── Org repo helpers (pure pass-through) ───────────────────────────────

vi.mock('@server/domain/orgs/orgRepository.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/domain/orgs/orgRepository.js')
  >('@server/domain/orgs/orgRepository.js')
  return {
    asId: actual.asId,
    idToString: actual.idToString,
  }
})

// ── Mongoose collection stub ───────────────────────────────────────────

interface FakeInvitation {
  _id: string
  email: string
  organizationId: string
  inviterId: string
  status: 'pending' | 'accepted' | 'rejected' | 'canceled'
  expiresAt: Date
  createdAt: Date
}

interface FakeOrg {
  _id: string
  name: string
}

const mongoState = vi.hoisted(() => ({
  invitationRows: [] as Array<{
    _id: string
    email: string
    organizationId: string
    inviterId: string
    status: 'pending' | 'accepted' | 'rejected' | 'canceled'
    expiresAt: Date
    createdAt: Date
  }>,
  orgRows: [] as Array<{ _id: string; name: string }>,
  /** Captured filter from the most recent invitations `.find(...)` so
   * tests can assert the route actually delegated narrowing to Mongo
   * (rather than fetching everything and filtering in memory). */
  lastInvitationFilter: null as Record<string, unknown> | null,
}))

/** Apply a (deliberately tiny) subset of Mongo operators against the
 * in-memory invitation rows. Just enough to drive the route's filter
 * cases without dragging mongodb-memory-server into the test loop. */
function applyFilter(
  rows: FakeInvitation[],
  filter: Record<string, unknown>,
): FakeInvitation[] {
  return rows.filter((r) => {
    for (const [k, vRaw] of Object.entries(filter)) {
      if (k === '$or') {
        const branches = vRaw as Array<Record<string, unknown>>
        const any = branches.some((b) => applyFilter([r], b).length === 1)
        if (!any) return false
        continue
      }
      const v = vRaw as unknown
      const rowVal = (r as unknown as Record<string, unknown>)[k]
      if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
        for (const [op, opVal] of Object.entries(v as Record<string, unknown>)) {
          if (op === '$options') {
            // Sibling of $regex — consumed in the $regex branch.
            continue
          }
          if (op === '$gt') {
            if (!(rowVal instanceof Date) || rowVal.getTime() <= (opVal as Date).getTime())
              return false
          } else if (op === '$lte') {
            if (!(rowVal instanceof Date) || rowVal.getTime() > (opVal as Date).getTime())
              return false
          } else if (op === '$exists') {
            if ((rowVal !== undefined && rowVal !== null) !== (opVal as boolean))
              return false
          } else if (op === '$regex') {
            const re = new RegExp(opVal as string, (v as { $options?: string }).$options ?? '')
            if (typeof rowVal !== 'string' || !re.test(rowVal)) return false
          } else {
            // Unhandled operator — fail loudly so a test that wires a
            // new filter case doesn't silently pass.
            throw new Error(`unhandled filter operator in stub: ${op}`)
          }
        }
      } else {
        if (String(rowVal) !== String(v)) return false
      }
    }
    return true
  })
}

function buildCursor<T>(rows: T[]) {
  return {
    sort: (_spec: Record<string, number>) => buildCursor(rows),
    project: () => buildCursor(rows),
    toArray: async () => rows,
  }
}

vi.mock('mongoose', async () => {
  const actual = await vi.importActual<typeof import('mongoose')>('mongoose')
  return {
    ...actual,
    default: {
      ...actual.default,
      connection: {
        db: {
          collection: (name: string) => {
            if (name === 'invitations') {
              return {
                find: (filter: Record<string, unknown>) => {
                  mongoState.lastInvitationFilter = filter
                  const matched = applyFilter(
                    mongoState.invitationRows as FakeInvitation[],
                    filter,
                  )
                  return buildCursor(matched)
                },
              }
            }
            if (name === 'organizations') {
              return {
                find: (filter: { _id?: { $in?: unknown[] } }) => {
                  const ids = new Set(
                    (filter._id?.$in ?? []).map((x) => String(x)),
                  )
                  const matched = (mongoState.orgRows as FakeOrg[]).filter((o) =>
                    ids.has(String(o._id)),
                  )
                  return buildCursor(matched)
                },
              }
            }
            throw new Error(`unexpected collection ${name}`)
          },
        },
      },
    },
  }
})

// ── Audit stub ─────────────────────────────────────────────────────────

const auditState = vi.hoisted(() => ({
  records: [] as Array<{
    action: string
    result: string
    targetId?: string
    targetType?: string
    meta?: Record<string, unknown>
    after?: Record<string, unknown>
  }>,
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
  const invitationsRouter = (await import('../invitations.js')).default
  const app: Express = express()
  app.use(express.json())
  app.use('/api/admin/invitations', invitationsRouter)
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/api/admin/invitations`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  }
}

let server: { url: string; close: () => Promise<void> }

const NOW = new Date('2026-05-30T12:00:00.000Z')
const ONE_DAY_MS = 24 * 60 * 60 * 1000

beforeEach(async () => {
  // Freeze system time to NOW so the route's `new Date()` reads the
  // same instant the seeded rows were positioned around. Without this
  // the "pending live" rows would silently flip to "expired" as wall-
  // clock time crept past their `+5d` expiry.
  vi.useFakeTimers({
    now: NOW,
    // Don't stub timer fns the test code needs (setTimeout, etc.) —
    // only Date / hrtime / clock-related ones. We only need a frozen
    // `Date.now()` for the route's expiry math.
    toFake: ['Date'],
  })
  mongoState.invitationRows = []
  mongoState.orgRows = []
  mongoState.lastInvitationFilter = null
  auditState.records = []
  auditState.record.mockReset()
  auditState.record.mockImplementation(
    async (event: {
      action: string
      result: string
      targetId?: string
      targetType?: string
      meta?: Record<string, unknown>
      after?: Record<string, unknown>
    }) => {
      auditState.records.push({
        action: event.action,
        result: event.result,
        targetId: event.targetId,
        targetType: event.targetType,
        meta: event.meta,
        after: event.after,
      })
      return { _id: 'audit-1', ...event }
    },
  )
  userState.findUsersByIds.mockReset()
  userState.findUsersByIds.mockResolvedValue(new Map())
  server = await startServer()
})

afterEach(async () => {
  await server.close()
  // Restore real timers BEFORE clearing mocks — leaking fake time
  // into the next test file's setup is the failure mode this
  // guards against.
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// Seeds two orgs with three invitations each, mixed statuses + expiry.
function seedTwoOrgs(): void {
  mongoState.orgRows = [
    { _id: 'org-a', name: 'Acme' },
    { _id: 'org-b', name: 'Beta' },
  ]
  mongoState.invitationRows = [
    // org-a — pending live (expires +5d)
    {
      _id: 'inv-a1',
      email: 'invitee+a1@acme.example',
      organizationId: 'org-a',
      inviterId: 'u-inviter-1',
      status: 'pending',
      expiresAt: new Date(NOW.getTime() + 5 * ONE_DAY_MS),
      createdAt: new Date(NOW.getTime() - 1 * ONE_DAY_MS),
    },
    // org-a — accepted
    {
      _id: 'inv-a2',
      email: 'invitee+a2@acme.example',
      organizationId: 'org-a',
      inviterId: 'u-inviter-2',
      status: 'accepted',
      expiresAt: new Date(NOW.getTime() + 10 * ONE_DAY_MS),
      createdAt: new Date(NOW.getTime() - 2 * ONE_DAY_MS),
    },
    // org-a — pending but expired (synthetic 'expired')
    {
      _id: 'inv-a3',
      email: 'invitee+a3@evil.example',
      organizationId: 'org-a',
      inviterId: 'u-inviter-1',
      status: 'pending',
      expiresAt: new Date(NOW.getTime() - 1 * ONE_DAY_MS),
      createdAt: new Date(NOW.getTime() - 5 * ONE_DAY_MS),
    },
    // org-b — pending live
    {
      _id: 'inv-b1',
      email: 'invitee+b1@beta.example',
      organizationId: 'org-b',
      inviterId: 'u-inviter-3',
      status: 'pending',
      expiresAt: new Date(NOW.getTime() + 3 * ONE_DAY_MS),
      createdAt: new Date(NOW.getTime() - 1 * ONE_DAY_MS),
    },
    // org-b — accepted (by an inviter shared with org-a)
    {
      _id: 'inv-b2',
      email: 'invitee+b2@evil.example',
      organizationId: 'org-b',
      inviterId: 'u-inviter-1',
      status: 'accepted',
      expiresAt: new Date(NOW.getTime() + 8 * ONE_DAY_MS),
      createdAt: new Date(NOW.getTime() - 3 * ONE_DAY_MS),
    },
    // org-b — canceled
    {
      _id: 'inv-b3',
      email: 'invitee+b3@beta.example',
      organizationId: 'org-b',
      inviterId: 'u-inviter-3',
      status: 'canceled',
      expiresAt: new Date(NOW.getTime() + 12 * ONE_DAY_MS),
      createdAt: new Date(NOW.getTime() - 4 * ONE_DAY_MS),
    },
  ]
  userState.findUsersByIds.mockImplementation(async (ids: readonly string[]) => {
    const map = new Map<string, { id: string; email: string }>()
    const inviterEmails: Record<string, string> = {
      'u-inviter-1': 'alice@acme.example',
      'u-inviter-2': 'bob@acme.example',
      'u-inviter-3': 'carol@beta.example',
    }
    for (const id of ids) {
      if (inviterEmails[id]) map.set(id, { id, email: inviterEmails[id] })
    }
    return map
  })
}

describe('GET /api/admin/invitations — cross-org aggregation', () => {
  it('returns invitations from every org with inviter email + org name resolved', async () => {
    seedTwoOrgs()
    const r = await fetch(server.url)
    expect(r.status).toBe(200)
    const body = (await r.json()) as {
      invitations: Array<{
        id: string
        inviteeEmail: string
        inviterUserId: string | null
        inviterEmail: string | null
        organizationId: string
        organizationName: string | null
        status: string
      }>
      total: number
    }
    expect(body.total).toBe(6)
    // Both orgs appear.
    const orgIds = new Set(body.invitations.map((i) => i.organizationId))
    expect(orgIds).toEqual(new Set(['org-a', 'org-b']))
    // Org name + inviter email joined in.
    const a1 = body.invitations.find((i) => i.id === 'inv-a1')!
    expect(a1.organizationName).toBe('Acme')
    expect(a1.inviterEmail).toBe('alice@acme.example')
    // Synthetic 'expired' status surfaces.
    expect(body.invitations.find((i) => i.id === 'inv-a3')?.status).toBe('expired')
    // Native statuses preserved.
    expect(body.invitations.find((i) => i.id === 'inv-a2')?.status).toBe('accepted')
    expect(body.invitations.find((i) => i.id === 'inv-b3')?.status).toBe('canceled')
  })
})

describe('Status filter', () => {
  it('status=pending excludes accepted/canceled AND expired pending rows', async () => {
    seedTwoOrgs()
    const r = await fetch(`${server.url}?status=pending`)
    expect(r.status).toBe(200)
    const body = (await r.json()) as {
      invitations: Array<{ id: string; status: string }>
    }
    const ids = body.invitations.map((i) => i.id).sort()
    expect(ids).toEqual(['inv-a1', 'inv-b1'])
    for (const inv of body.invitations) expect(inv.status).toBe('pending')
  })

  it('status=accepted returns only the accepted rows', async () => {
    seedTwoOrgs()
    const r = await fetch(`${server.url}?status=accepted`)
    expect(r.status).toBe(200)
    const body = (await r.json()) as { invitations: Array<{ id: string }> }
    expect(body.invitations.map((i) => i.id).sort()).toEqual(['inv-a2', 'inv-b2'])
  })

  it('status=expired returns pending rows past expiresAt', async () => {
    seedTwoOrgs()
    const r = await fetch(`${server.url}?status=expired`)
    expect(r.status).toBe(200)
    const body = (await r.json()) as { invitations: Array<{ id: string; status: string }> }
    expect(body.invitations.map((i) => i.id)).toEqual(['inv-a3'])
    expect(body.invitations[0]!.status).toBe('expired')
  })

  it('invalid status returns 400 (no audit row written)', async () => {
    const r = await fetch(`${server.url}?status=banana`)
    expect(r.status).toBe(400)
    expect(auditState.records).toHaveLength(0)
  })
})

describe('Org filter', () => {
  it('orgId narrows to one tenant', async () => {
    seedTwoOrgs()
    const r = await fetch(`${server.url}?orgId=org-b`)
    expect(r.status).toBe(200)
    const body = (await r.json()) as { invitations: Array<{ id: string; organizationId: string }> }
    expect(body.invitations.map((i) => i.id).sort()).toEqual(['inv-b1', 'inv-b2', 'inv-b3'])
    for (const inv of body.invitations) expect(inv.organizationId).toBe('org-b')
  })
})

describe('Free-text email search', () => {
  it('inviteeSearch is a case-insensitive substring match on invitee email', async () => {
    seedTwoOrgs()
    const r = await fetch(`${server.url}?inviteeSearch=EVIL`)
    expect(r.status).toBe(200)
    const body = (await r.json()) as { invitations: Array<{ id: string; inviteeEmail: string }> }
    expect(body.invitations.map((i) => i.id).sort()).toEqual(['inv-a3', 'inv-b2'])
  })

  it('inviterSearch is independent of inviteeSearch', async () => {
    seedTwoOrgs()
    // alice = u-inviter-1, who sent inv-a1, inv-a3 (org-a) and inv-b2 (org-b).
    const r = await fetch(`${server.url}?inviterSearch=alice`)
    expect(r.status).toBe(200)
    const body = (await r.json()) as { invitations: Array<{ id: string; inviterEmail: string | null }> }
    expect(body.invitations.map((i) => i.id).sort()).toEqual(['inv-a1', 'inv-a3', 'inv-b2'])
    // None of those should be filtered out by an invitee match (the
    // independence assertion).
    for (const inv of body.invitations) {
      expect(inv.inviterEmail).toBe('alice@acme.example')
    }
  })

  it('combining inviteeSearch and inviterSearch ANDs the two filters', async () => {
    seedTwoOrgs()
    // alice + evil → inv-a3 + inv-b2 (both have alice as inviter AND
    // evil in the invitee email).
    const r = await fetch(`${server.url}?inviterSearch=alice&inviteeSearch=evil`)
    expect(r.status).toBe(200)
    const body = (await r.json()) as { invitations: Array<{ id: string }> }
    expect(body.invitations.map((i) => i.id).sort()).toEqual(['inv-a3', 'inv-b2'])
  })
})

describe('Audit-on-read', () => {
  it('writes exactly one audit row before returning, with filter primitives in meta + resultCount in after', async () => {
    seedTwoOrgs()
    const r = await fetch(
      `${server.url}?status=pending&orgId=org-a&inviteeSearch=&inviterSearch=alice`,
    )
    expect(r.status).toBe(200)
    expect(auditState.records).toHaveLength(1)
    const row = auditState.records[0]!
    expect(row.action).toBe('invitation.list_viewed')
    expect(row.targetType).toBe('route')
    expect(row.result).toBe('success')
    // meta carries the filter primitives so a forensic reader can
    // reconstruct what the operator queried.
    expect(row.meta).toMatchObject({
      status: 'pending',
      orgId: 'org-a',
      inviterSearch: 'alice',
    })
    // after carries the post-filter result count.
    expect(row.after).toMatchObject({ resultCount: 1 })
    // The response actually returned that row.
    const body = (await r.json()) as { total: number; invitations: Array<{ id: string }> }
    expect(body.total).toBe(1)
    expect(body.invitations[0]?.id).toBe('inv-a1')
  })

  it('records a failure audit row when the wrapped fetch throws', async () => {
    // Force the inviter batch lookup to throw — the wrapped fn raises
    // and auditedAction records a failure row + rethrows.
    seedTwoOrgs()
    userState.findUsersByIds.mockRejectedValueOnce(new Error('boom'))
    const r = await fetch(server.url)
    expect(r.status).toBe(500)
    expect(auditState.records).toHaveLength(1)
    expect(auditState.records[0]?.result).toBe('failure')
    expect(auditState.records[0]?.action).toBe('invitation.list_viewed')
  })
})
